import { runBin } from "../cli/last-resort.adapter.ts";
import { runSend } from "./send.service.ts";

export function runSendEntry(args: readonly string[]): Promise<never> {
  return runBin(runSend, args);
}
