/**
 * The seats `upgrade-rollback-check.ts` launches and what it checks of them after each step: every seat keeps its
 * process, and its file reads every line written to it so far, each once and in order.
 */

import type { SeatdClient } from "../packages/client/src/seatd-client.ts";
import { SPAWN_DETACHED_CAPABILITY } from "../packages/protocol/src/spawn-options.ts";
import { readSpawnResult } from "../packages/protocol/src/verb-results-spawn.ts";

const WAIT_MS = 20_000;
const POLL_MS = 50;
const NEWLINE = "\n";

/** The folder a run keeps its seats' files under, and how many seats it launches. */
interface SeatsHome {
  readonly home: string;
  readonly seats: number;
}

function seatAt(index: number): string {
  return `upgrade-${index}`;
}

function linesFile(run: SeatsHome, seat: string): string {
  return `${run.home}/work/${seat}.lines`;
}

/** The seat's file reads the lines written to it so far, each once and in order; nothing more, nothing replayed. */
async function fileHolds(
  run: SeatsHome,
  options: { readonly seat: string; readonly expected: readonly string[] },
): Promise<void> {
  const { seat, expected } = options;
  await until(
    async () => {
      const lines = (await textOf(linesFile(run, seat))).split(NEWLINE).filter((line) => line.length > 0);
      if (lines.length > expected.length || lines.some((line, index) => line !== expected[index])) {
        throw new Error(`${seat}'s file reads [${lines.join(", ")}], not [${expected.join(", ")}]`);
      }
      return lines.length === expected.length || undefined;
    },
    `${seat}'s file to read [${expected.join(", ")}]`,
  );
}

/** Polls `read` until it answers, or throws once the wait runs out. */
export async function until<T>(read: () => Promise<T | undefined>, what: string): Promise<T> {
  const deadline = Date.now() + WAIT_MS;
  const attempt = async (): Promise<T> => {
    const value = await read();
    if (value !== undefined) {
      return value;
    }
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${what}`);
    }
    await Bun.sleep(POLL_MS);
    return await attempt();
  };
  return await attempt();
}

/** A file's text, or nothing while it has not been written yet. */
export async function textOf(path: string): Promise<string> {
  const file = Bun.file(path);
  if (!(await file.exists())) {
    return "";
  }
  return await file.text();
}

export async function launch(run: SeatsHome, host: SeatdClient): Promise<Map<string, number>> {
  const program = 'stty -echo; while IFS= read -r line; do printf "%s\\n" "$line" >> "$1"; done';
  // Through v0.2.0, closing a non-detached spawner recorded a fault even though
  // the holder kept its PTY. Exercise the CLI's persistent launch, not that case.
  if (!host.hello.capabilities.includes(SPAWN_DETACHED_CAPABILITY)) {
    throw new Error("release daemon does not support detached seats");
  }
  const seats = Array.from({ length: run.seats }, (_, index) => seatAt(index));
  const pids = await Promise.all(
    seats.map(async (seat) => {
      const spawned = await host.call("spawn", {
        read: readSpawnResult,
        args: {
          detached: true,
          seat,
          provider: "/bin/sh",
          extraArgs: ["-c", program, "sh", linesFile(run, seat)],
          workDir: `${run.home}/work`,
        },
      });
      if (!spawned.ok) {
        throw new Error(`Could not launch ${seat}: ${JSON.stringify(spawned.error)}`);
      }
      const status = await host.status(seat);
      const pid = status.ok && status.value.process.pid;
      if (typeof pid !== "number") {
        throw new Error(`${seat} has no process: ${JSON.stringify(status)}`);
      }
      return [seat, pid] as const;
    }),
  );
  return new Map(pids);
}

/** The seats' processes, and the lines written to each so far, in order: what its file must read, and only that. */
export interface Fleet {
  readonly pids: ReadonlyMap<string, number>;
  readonly written: Map<string, string[]>;
}

/** A burst handed to every PTY just before disconnect. Check these writes only on the next daemon. */
export async function loadBeforeHandover(
  host: SeatdClient,
  options: { fleet: Fleet; marker: string },
): Promise<void> {
  const { fleet, marker } = options;
  const linesPerSeat = 32;
  await Promise.all(
    [...fleet.pids.keys()].map(async (seat) => {
      const lines = Array.from({ length: linesPerSeat }, (_, index) => `${marker}-load-${seat}-${index}`);
      const answer = await host.write({ seat, bytes: lines.join(NEWLINE) + NEWLINE });
      if (!answer.ok) {
        throw new Error(`${seat} refused the handover load: ${answer.error.reason}`);
      }
      fleet.written.set(seat, [...(fleet.written.get(seat) ?? []), ...lines]);
    }),
  );
}

/** Every seat answers with the process it had, and its file reads every line written to it so far, once each. */
export async function seatsHold(
  run: SeatsHome,
  host: SeatdClient,
  options: { fleet: Fleet; marker: string },
): Promise<string> {
  const { fleet, marker } = options;
  const startedAt = performance.now();
  await Promise.all(
    [...fleet.pids].map(([seat, pid]) =>
      until(async () => {
        const status = await host.status(seat);
        return (
          (status.ok && status.value.process.pid === pid && !status.value.process.hasExited) || undefined
        );
      }, `${seat} with pid ${pid}`),
    ),
  );
  const backMs = Math.round(performance.now() - startedAt);
  await Promise.all(
    [...fleet.pids.keys()].map(async (seat) => {
      const line = `${marker}-${seat}`;
      const expected = [...(fleet.written.get(seat) ?? []), line];
      fleet.written.set(seat, expected);
      const written = await host.write({ seat, bytes: `${line}${NEWLINE}` });
      if (!written.ok) {
        throw new Error(`${seat} refused ${line}: ${JSON.stringify(written.error)}`);
      }
      await fileHolds(run, { seat, expected });
    }),
  );
  return `${fleet.pids.size} seats back in ${backMs} ms, same processes; every file holds its lines once, in order`;
}
