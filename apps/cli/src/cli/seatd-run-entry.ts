import { exitCodeOfRun } from "./last-resort.adapter.ts";
import { runSeatd } from "./seatd-run.service.ts";

export async function runSeatdEntry(args: readonly string[]): Promise<never> {
  process.exit(await exitCodeOfRun(runSeatd, args));
}
