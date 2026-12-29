import { parseJsonRecordLine } from "../acp/acp-json.policy.ts";
import { readTextSync } from "../adapters/host-files/check-files.adapter.ts";
import { replacePrivateFileSync } from "../adapters/host-files/replace-file.adapter.ts";
import type { AgentCheck } from "./check-data.types.ts";
import type { StopSignals } from "./check-end.adapter.ts";
import { checkOwner, type LockHolder, takeLock } from "./check-lock.adapter.ts";
import type { BuildMark, CheckTrigger, FileMark } from "./check-record.types.ts";

/** A waiting caller joins only a writer it saw. Never reuse a historical report for a new command. */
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
  only: readonly string[] | undefined;
}): string {
  return new Bun.CryptoHasher("sha256").update(JSON.stringify(input)).digest("hex");
}

interface CheckClaim {
  readonly harness: string;
  readonly me: LockHolder;
  readonly observed: Set<string>;
}

// A replacement holder may run a new check or just read the previous writer's
// report. Remember both tokens, including a dead holder before takeover.
function observeOwner(root: string, input: CheckClaim): void {
  const owner = checkOwner(root, input.harness);
  if (owner !== undefined) {
    input.observed.add(owner);
  }
}

function takeObservedLock(root: string, input: CheckClaim): string | undefined {
  observeOwner(root, input);
  const busy = takeLock(root, input);
  if (busy !== undefined) {
    observeOwner(root, input);
  }
  return busy;
}

async function waitForCheck(root: string, input: CheckClaim & { signals: StopSignals }): Promise<boolean> {
  await Bun.sleep(LOCK_RETRY_MS);
  if (input.signals.isStopped()) {
    return false;
  }
  if (takeObservedLock(root, input) === undefined) {
    return true;
  }
  return await waitForCheck(root, input);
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
  input: { harness: string; identity: string; observed: ReadonlySet<string>; isJson: boolean },
): { report: string; exit: number } | undefined {
  const latest = parseJsonRecordLine(readTextSync(reportPath(root, input.harness)) ?? "");
  if (
    typeof latest?.owner !== "string" ||
    !input.observed.has(latest.owner) ||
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

export { INTERRUPTED_EXIT, joinFinished, publishReport, sameCheckKey, takeObservedLock, waitForCheck };
