import type { TestRootOptions } from "#composition/test-root.ts";
import type { ProcessSpawnFailure, ProcessSpec, SeatProcess } from "#features/seats/seat-launcher.port.ts";
import { ok, type Result } from "#kernel/result.ts";

/** The seat name the daemon put in a start's environment, or a placeholder where it put none. */
export function seatNameOf(env: Readonly<Record<string, string | undefined>>): string {
  return env.TORAD_SEAT ?? "unnamed";
}

/** A launcher of fake seats whose pids count up from `firstPid`, each seat's controls filed under its name. */
export function namedSeatLauncher<Controls>(
  seats: Map<string, Controls>,
  options: {
    readonly firstPid: number;
    create(pid: number): { readonly controls: Controls; readonly seatProcess: SeatProcess };
  },
): NonNullable<TestRootOptions["launcher"]> {
  let nextPid = options.firstPid;
  return () => ({
    spawn: (spec: ProcessSpec): Promise<Result<SeatProcess, ProcessSpawnFailure>> => {
      const { controls, seatProcess } = options.create(nextPid);
      nextPid += 1;
      seats.set(seatNameOf(spec.env), controls);
      return Promise.resolve(ok(seatProcess));
    },
  });
}
