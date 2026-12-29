import { createContainmentMembershipMemory } from "@seatd/host/containment-membership.memory";
import type { StatusResult } from "@seatd/protocol/verb-results-status";
import { createBunTerminalAdapter } from "#adapters/bun-terminal/seat-launcher.adapter.ts";
import { hostFacts } from "#adapters/transcripts/_process-scope-fixtures.ts";
import { createProcessObserver } from "#adapters/transcripts/process-observation.adapter.ts";
import type { ProcessSpec, SeatLauncher, SeatProcess } from "#features/seats/seat-launcher.port.ts";
import { EVERY_CAP_HELD } from "#features/seats/seat-scopes.memory.ts";
import type { ScopeStopOutcome } from "#features/seats/seat-scopes.port.ts";
import { parseScopeName, type ScopeName } from "#kernel/scope-name.ts";
import { type BootedDaemon, type BootOptions, unwrap } from "./_harness.ts";

/** How long a seat's activity has to settle, and how long each look at it waits for the next. */
const DEADLINE_MS = 5000;
const POLL_MS = 10;

/**
 * Only scope membership is scripted; pid, start, threads and syscalls remain the kernel's, read through the host's
 * facts. The daemon asks this observer itself, as it does any observer a test gives in place of the host's. The seats
 * run on real PTYs, and a stop of a seat's scope ends the seat, as a host's stop does: a daemon ends a scoped seat
 * only through its scope, so a seat that never exits of itself, a shell reading its terminal, would otherwise outlive
 * the daemon that started it and stay a child of the test run.
 */
export function activityScope(): {
  readonly options: BootOptions;
  configure(...pids: readonly number[]): void;
} {
  const parsed = parseScopeName("seatd-spawn-activity-realprocess.scope");
  if (!parsed.ok) {
    throw new Error("Invalid test scope.");
  }
  const scope = parsed.value;
  const membership = createContainmentMembershipMemory();
  const started = new Map<number, SeatProcess>();
  return {
    options: {
      processObserver: createProcessObserver({ facts: hostFacts(), membership }),
      launcher: (): SeatLauncher => {
        const terminals = createBunTerminalAdapter();
        return {
          spawn: async (spec: ProcessSpec): ReturnType<SeatLauncher["spawn"]> => {
            const spawned = await terminals.spawn(spec);
            if (spawned.ok) {
              started.set(spawned.value.pid, spawned.value);
            }
            return spawned;
          },
        };
      },
      scopes: {
        capabilities: EVERY_CAP_HELD,
        variables: [],
        prepare: () => ({ scope, argvPrefix: [], env: {} }),
        reclaimCommandOf: () => "",
        // The daemon names the seat's leader while it may still run; every seat here shares the one scope name.
        stop: (_scope: ScopeName, leader?: number): Promise<ScopeStopOutcome> => {
          if (leader !== undefined) {
            started.get(leader)?.signal("SIGKILL");
            started.delete(leader);
          }
          return Promise.resolve("stopped");
        },
        listSurvivors: () => Promise.resolve({ kind: "known", scopes: [] }),
      },
    },
    configure: (...pids: readonly number[]): void => membership.place(scope, pids),
  };
}

export function blockedActivityServer(): {
  readonly url: string;
  readonly requested: Promise<void>;
  close(): void;
} {
  const requested = Promise.withResolvers<void>();
  const response = Promise.withResolvers<Response>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (): Promise<Response> => {
      requested.resolve();
      return response.promise;
    },
  });
  return {
    url: server.url.href,
    requested: requested.promise,
    close: (): void => {
      response.resolve(new Response("done"));
      server.stop(true);
    },
  };
}

/** The seat's first status that `accepts` takes, read until one comes. */
export async function statusWhen(
  daemon: BootedDaemon,
  seat: string,
  options: { accepts(status: StatusResult): boolean },
): Promise<StatusResult> {
  const deadline = Date.now() + DEADLINE_MS;
  let latest: StatusResult | undefined;
  while (Date.now() < deadline) {
    latest = unwrap(await daemon.host.status(seat));
    if (options.accepts(latest)) {
      return latest;
    }
    await Bun.sleep(POLL_MS);
  }
  throw new Error(`activity never settled: ${JSON.stringify(latest?.activity)}`);
}
