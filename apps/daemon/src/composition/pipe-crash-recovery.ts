import type { StoredDeclaration } from "#features/declarations/declaration.types.ts";
import type { StoredEpisode } from "#features/seats/episode.repository.ts";
import type { SeatService } from "#features/seats/seat.service.ts";
import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";
import type { LauncherBinding } from "#kernel/launcher.repository.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import type { RootBase } from "./daemon-base.ts";

/*
 * Startup re-adoption for non-managed pipe seats whose child processes outlived a crashed or killed daemon. Runs
 * right after `recoverOpenEpisodes` and `runs.start`, before `recoveryDone` writes `host.token`, so surviving pipe
 * seats are already live in `list`, `status`, and `stop` from the first connection.
 */

interface PipeCrashRecoveryDeps {
  readonly seats: SeatService;
  readonly base: RootBase;
  readonly defaultWorkDir: AbsolutePath;
  readonly bootId: string | undefined;
}

function isSameBoot(binding: LauncherBinding, bootId: string | undefined): boolean {
  const recordedBoot = binding.lineage?.boot;
  return (
    recordedBoot === undefined || recordedBoot === null || bootId === undefined || recordedBoot === bootId
  );
}

function declarationOf(deps: PipeCrashRecoveryDeps, seat: SeatName): StoredDeclaration | undefined {
  const declared = deps.base.storage.declarations.get(seat);
  if (declared?.ok === true) {
    return declared.value;
  }
  return undefined;
}

function workDirOf(
  deps: PipeCrashRecoveryDeps,
  options: { readonly rawWorkDir: string | undefined; readonly declaration: StoredDeclaration | undefined },
): AbsolutePath {
  if (options.rawWorkDir !== undefined) {
    const parsed = parseAbsolutePath(options.rawWorkDir);
    if (parsed.ok) {
      return parsed.value;
    }
  }
  if (options.declaration !== undefined) {
    const parsedDeclared = parseAbsolutePath(options.declaration.workDir);
    if (parsedDeclared.ok) {
      return parsedDeclared.value;
    }
  }
  return deps.defaultWorkDir;
}

function leaderStartOf(episode: StoredEpisode, binding: LauncherBinding): string | undefined {
  if (episode.leaderStart !== undefined) {
    return episode.leaderStart;
  }
  if (binding.childPid === episode.pid && binding.childStart !== null) {
    return binding.childStart;
  }
  return undefined;
}

function truncatedCandidateOf(
  deps: PipeCrashRecoveryDeps,
  binding: LauncherBinding,
): { readonly seat: SeatName; readonly episode: StoredEpisode; readonly provider: AbsolutePath } | undefined {
  if (
    binding.managedSource !== undefined ||
    binding.tokenDigest.length === 0 ||
    !isSameBoot(binding, deps.bootId)
  ) {
    return undefined;
  }
  const seat = parseSeatName(binding.seat);
  if (!seat.ok || deps.seats.isAlive(seat.value)) {
    return undefined;
  }
  const latest = deps.base.storage.episodes.latestOf(seat.value);
  if (
    latest === undefined ||
    latest.terminal?.reason !== "faultTruncated" ||
    latest.terminal.exit !== undefined ||
    (binding.scope ?? undefined) !== latest.scope
  ) {
    return undefined;
  }
  const provider = parseAbsolutePath(latest.provider);
  if (!provider.ok) {
    return undefined;
  }
  return { seat: seat.value, episode: latest, provider: provider.value };
}

async function recoverOnePipe(deps: PipeCrashRecoveryDeps, binding: LauncherBinding): Promise<void> {
  const candidate = truncatedCandidateOf(deps, binding);
  if (candidate === undefined) {
    return;
  }
  const { seat, episode, provider } = candidate;
  const recovered = await deps.seats.pipes.recover({
    seat,
    pid: episode.pid,
    leaderStart: leaderStartOf(episode, binding),
    scope: episode.scope,
    tokenDigest: binding.tokenDigest,
    replacement: binding.generation,
  });
  if (!recovered.ok) {
    return;
  }
  const declaration = declarationOf(deps, seat);
  await deps.seats.spawn(
    {
      seat,
      provider,
      workDir: workDirOf(deps, { rawWorkDir: binding.workDir, declaration }),
      episodeLabel: episode.label,
      extraArgs: declaration?.extraArgs ?? [],
      env: declaration?.env ?? {},
      model: declaration?.model,
      group: declaration?.group,
      work: declaration?.work,
      session: declaration?.harnessSessionId,
      labels: episode.labels,
      requester: { kind: "host" },
      kind: episode.kind,
      isEphemeral: episode.isEphemeral,
      tags: episode.tags,
    },
    {
      external: {
        ...recovered.value.external,
        ...(binding.hostSession !== undefined && { hostSession: binding.hostSession }),
      },
    },
  );
}

async function recoverFrom(
  deps: PipeCrashRecoveryDeps,
  bindings: readonly LauncherBinding[],
  index: number,
): Promise<void> {
  const current = bindings[index];
  if (current === undefined) {
    return;
  }
  await recoverOnePipe(deps, current);
  await recoverFrom(deps, bindings, index + 1);
}

function recoverSurvivingPipes(deps: PipeCrashRecoveryDeps): Promise<void> {
  return recoverFrom(deps, deps.base.storage.launchers.list(), 0);
}

function recoverPipesFor(
  deps: Omit<PipeCrashRecoveryDeps, "bootId">,
): (options: { readonly bootId: string | undefined }) => Promise<void> {
  return ({ bootId }: { readonly bootId: string | undefined }): Promise<void> =>
    recoverSurvivingPipes({ ...deps, bootId });
}

export { recoverPipesFor, recoverSurvivingPipes };
