import { runBin } from "../cli/last-resort.adapter.ts";
import { runSeat } from "./seat-run.service.ts";

export function runSeatEntry(args: readonly string[]): Promise<never> {
  return runBin(runSeat, args);
}
