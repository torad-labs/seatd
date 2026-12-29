import type { IsolatedLaunch, IsolationQuery } from "@seatd/protocol/isolation.types";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import type { VerbReply } from "@seatd/protocol/verb-reply.types";
import { parseAbsolutePath } from "#kernel/absolute-path.ts";
import { launchedEpisodeField } from "#kernel/seat-id.ts";
import { parseSeatName } from "#kernel/seat-name.ts";
import { handlerOf, type VerbContext, type VerbHandler } from "#kernel/verb-handler.ts";
import type { SeatService } from "./seat.service.ts";
import type { SeatIsolation } from "./seat-isolation.port.ts";
import { initialGridOf, spawnFailureOf } from "./seat-refusals.handler.ts";

interface Ports {
  readonly seats: Pick<SeatService, "isolation" | "spawn">;
}
function denied(reason: string): VerbReply {
  return { kind: "refused", failure: { code: "BACKEND_DENIED", reason } };
}
async function spawn(context: VerbContext<Ports>, args: IsolatedLaunch): Promise<VerbReply> {
  const { seats } = context.features;
  const { isolation } = seats;
  const seat = parseSeatName(args.seat);
  const [provider] = args.argv;
  if (isolation === undefined || !seat.ok || provider === undefined) {
    return denied("isolation unavailable");
  }
  const size = initialGridOf(args.initialGrid);
  if (!size.ok) {
    return { kind: "refused", failure: size.error };
  }
  let log: ReturnType<typeof parseAbsolutePath> | undefined;
  if (args.outputLog !== undefined) {
    log = parseAbsolutePath(args.outputLog);
  }
  if (log !== undefined && !log.ok) {
    return denied("invalid output log");
  }
  let planned: ReturnType<SeatIsolation["plan"]>;
  try {
    planned = isolation.plan(seat.value, args);
  } catch (error) {
    if (error instanceof Error && error.message === "forbidden_environment") {
      return denied("forbidden isolated environment key");
    }
    if (error instanceof Error && error.message === "invalid_seat_path") {
      return denied(
        `${SEATD_VARIABLE.seatPath.current} must hold only absolute folders: correct it and restart the daemon`,
      );
    }
    return denied("isolated seat unavailable: check declarations, mode and operator profile");
  }
  const { identity, cwd, env } = planned;
  const labels: { episodeLabel?: string } = {};
  if (args.label !== undefined) {
    labels.episodeLabel = args.label;
  }
  return await runLaunch(isolation, {
    seats,
    request: {
      isolation: identity,
      seat: seat.value,
      provider,
      workDir: cwd,
      env,
      extraArgs: args.argv.slice(1),
      model: undefined,
      episodeLabel: args.label,
      labels,
      requester: context.principal,
      shouldRemainOnExit: args.shouldRemainOnExit,
      size: size.value,
      outputLog: log?.value,
    },
    resourceId: identity.resourceId,
  });
}
async function runLaunch(
  isolation: SeatIsolation,
  launch: { seats: Ports["seats"]; request: Parameters<SeatService["spawn"]>[0]; resourceId: string },
): Promise<VerbReply> {
  const { seats, request, resourceId } = launch;
  try {
    const result = await seats.spawn(request);
    if (!result.ok) {
      await isolation.fail(resourceId);
      if (result.error.kind === "launchFailed") {
        return denied(`isolated launch failed (${resourceId}); inspect isolate status`);
      }
      return { kind: "refused", failure: spawnFailureOf(result.error) };
    }
    return {
      kind: "reply",
      result: {
        seat: request.seat,
        pid: result.value.pid,
        ...launchedEpisodeField(result.value.episode),
        resourceId,
        isolation: { ...isolation.summary(resourceId) },
      },
    };
  } catch (error) {
    await isolation.fail(resourceId);
    if (error instanceof Error) {
      return denied(`isolated launch failed (${resourceId})`);
    }
    throw error;
  }
}
async function resources(
  context: VerbContext<Ports>,
  args: IsolationQuery,
  options: { readonly shouldReconcile: boolean },
): Promise<VerbReply> {
  const service = context.features.seats.isolation;
  if (service === undefined) {
    return denied("isolation unavailable");
  }
  let rows: Awaited<ReturnType<SeatIsolation["status"]>>;
  if (options.shouldReconcile) {
    rows = await service.reconcile(args);
  } else {
    rows = await service.status(args);
  }
  return { kind: "reply", result: { resources: rows.map((row) => ({ ...row })) } };
}
interface IsolationVerbs {
  readonly spawnIsolated: VerbHandler<IsolatedLaunch, VerbReply>;
  readonly isolationStatus: VerbHandler<IsolationQuery, VerbReply>;
  readonly isolationReconcile: VerbHandler<IsolationQuery, VerbReply>;
}
export function isolationVerbs(features: Ports): IsolationVerbs {
  return {
    spawnIsolated: handlerOf(features, { run: spawn, isSeatLaunch: true }),
    isolationStatus: handlerOf(features, {
      run: (context: VerbContext<Ports>, args: IsolationQuery): Promise<VerbReply> =>
        resources(context, args, { shouldReconcile: false }),
    }),
    isolationReconcile: handlerOf(features, {
      run: (context: VerbContext<Ports>, args: IsolationQuery): Promise<VerbReply> =>
        resources(context, args, { shouldReconcile: true }),
    }),
  };
}
