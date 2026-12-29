import type { EpisodeId } from "#kernel/episode-id.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { SeatCore } from "./seat-core.service.ts";
import { dispatch } from "./seat-dispatch.service.ts";
import { recordLeader } from "./seat-leader-life.service.ts";
import { createKilledLaunches } from "./seat-pipe-killed.service.ts";
import type { PipeAdoption, PipeAdoptRefusal, PipeRefresh } from "./seat-pipe-launch.port.ts";
import { createPipeLaunches, type PipeLaunches } from "./seat-pipes.service.ts";
import { logRefusal } from "./seat-refusal-log.service.ts";
import { sessionOfEpisode } from "./seat-session.service.ts";
import { shownArgvOf } from "./seat-shown-argv.policy.ts";

/*
 * Wires `PipeLaunches` onto `SeatCore` (`seat.service.ts`), including token rebinding once a surviving pipe seat's
 * launcher reconnects after a daemon crash.
 */

function restorePipeRuntimeToken(
  core: SeatCore,
  restored: {
    readonly seat: SeatName;
    readonly token: string;
    readonly refresh?: PipeRefresh | undefined;
  },
): void {
  const { seat, token, refresh } = restored;
  const runtime = core.runtimes.get(seat);
  if (runtime === undefined) {
    return;
  }
  const record = core.deps.registry.get(seat);
  if (runtime.token !== token) {
    runtime.token = token;
    const isActiveState = record?.state.kind === "live" || record?.state.kind === "spawning";
    if (isActiveState && !record.isKillRequested) {
      core.deps.credentials.restore(seat, token);
    }
  }
  if (refresh?.workDir !== undefined) {
    runtime.workDir = refresh.workDir;
  }
  if (refresh?.request !== undefined) {
    runtime.request = refresh.request;
    if (runtime.launched !== undefined && record !== undefined) {
      runtime.launched = {
        ...runtime.launched,
        shownArgv: shownArgvOf([record.executable, ...refresh.request.extraArgs], refresh.request.session),
      };
    }
  }
  if (runtime.external !== undefined) {
    runtime.external = {
      ...runtime.external,
      token,
      ...(refresh?.hostSession !== undefined && { hostSession: refresh.hostSession }),
    };
  }
}

function pipeLaunchesOf(core: SeatCore): PipeLaunches {
  const { deps } = core;
  return createPipeLaunches({
    pipeGeneration: deps.pipeGeneration,
    // Input belongs to the process's session, not to the daemon that most recently adopted it.
    sessionOf: (seat: SeatName): EpisodeId | undefined => {
      const episode = deps.registry.get(seat)?.episode;
      if (episode === undefined) {
        return undefined;
      }
      return sessionOfEpisode(core, episode);
    },
    storedStartOf: ({ seat, pid, scope }: PipeAdoption): string | undefined => {
      const latest = deps.episodes.latestOf(seat);
      if (latest?.pid !== pid || latest.scope !== scope) {
        return undefined;
      }
      return latest.leaderStart;
    },
    isDraining: (): boolean => core.isDraining,
    quiesced: core.quiesced.signal,
    clock: deps.clock,
    logger: deps.logger,
    membership: deps.membership,
    pids: deps.pids,
    credentials: deps.credentials,
    killed: createKilledLaunches(core, deps.tokenDigestOf),
    tokenDigestOf: deps.tokenDigestOf,
    usageOf: deps.pipeUsageOf,
    modelSwitchOf: deps.pipeModelSwitchOf,
    modelSwitchesOf: deps.pipeModelSwitchesOf,
    onTokenRestored: (
      seat: SeatName,
      restored: { readonly token: string; readonly refresh?: PipeRefresh | undefined },
    ): void => restorePipeRuntimeToken(core, { seat, ...restored }),
    onAdoptRefused: (refusal: PipeAdoptRefusal): void => {
      logRefusal(core, refusal);
    },
    onProcessReplaced: (seat: SeatName, pid: number): void => {
      const runtime = core.runtimes.get(seat);
      if (runtime !== undefined) {
        const generation = { core, seat, runtime };
        recordLeader(generation, pid);
        // The replacement is confirmed only now; events stamps pipe output with the live pid, as for a spawn.
        core.deps.notices.replaced(seat, { pid });
        dispatch(generation, { kind: "leaderReplaced", pid });
      }
    },
  });
}

export { pipeLaunchesOf };
