import { parseJsonRecordLine } from "../acp/acp-json.policy.ts";
import { readTextSync } from "../adapters/host-files/check-files.adapter.ts";
import { replacePrivateFileSync } from "../adapters/host-files/replace-file.adapter.ts";
import type { AgentCheck } from "./check-data.types.ts";
import type { StopSignals } from "./check-end.adapter.ts";
import { checkOwner, type LockHolder, takeLock } from "./check-lock.adapter.ts";
import type { BuildMark, CheckTrigger, FileMark } from "./check-record.types.ts";

/** A waiting caller joins only the exact writer it saw. Never reuse a historical report for a new command. */
interface SharedCheck {
  readonly owner: string;
  readonly harness: string;
  readonly identity: string;
}

const LOCK_RETRY_MS = 250;
/** A signal belongs to one caller, never to the other callers waiting for a report. */
const INTERRUPTED_EXIT = 130;

function sameCheckKey(input: {
  check: AgentCheck;
  agentFile: FileMark;
  build: BuildMark;
  trigger: CheckTrigger;
}): string {
  return new Bun.CryptoHasher("sha256").update(JSON.stringify(input)).digest("hex");
}

async function waitForCheck(
  root: string,
  input: { harness: string; me: LockHolder; signals: StopSignals; owner: string | undefined },
): Promise<{ owner: string | undefined } | undefined> {
  await Bun.sleep(LOCK_RETRY_MS);
  if (input.signals.isStopped()) {
    return;
  }
  // If the first writer was interrupted, one waiter can run the check for the
  // remaining callers. Only follow a replacement lock actually seen while waiting.
  const owner = checkOwner(root, input.harness) ?? input.owner;
  if (takeLock(root, input) === undefined) {
    return { owner };
  }
  return await waitForCheck(root, { ...input, owner });
}

function reportPath(root: string, harness: string): string {
  return `${root}/agent-checks/${harness}.shared.json`;
}

function publishReport(
  root: string,
  input: SharedCheck & { exit: number; json: string; text: string },
): void {
  replacePrivateFileSync(reportPath(root, input.harness), JSON.stringify(input));
}

function joinFinished(
  root: string,
  input: SharedCheck & { isJson: boolean },
): { report: string; exit: number } | undefined {
  const latest = parseJsonRecordLine(readTextSync(reportPath(root, input.harness)) ?? "");
  if (
    latest?.owner !== input.owner ||
    latest.identity !== input.identity ||
    latest.harness !== input.harness ||
    latest.exit === INTERRUPTED_EXIT ||
    typeof latest.exit !== "number"
  ) {
    return undefined;
  }
  let report = latest.text;
  if (input.isJson) {
    report = latest.json;
  }
  if (typeof report !== "string") {
    return undefined;
  }
  return { report, exit: latest.exit };
}

export { INTERRUPTED_EXIT, joinFinished, publishReport, sameCheckKey, waitForCheck };
