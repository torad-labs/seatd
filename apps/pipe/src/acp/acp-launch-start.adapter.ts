import type { ProcessFacts } from "@seatd/host/process-facts.port";
import { messageOf } from "@seatd/protocol/thrown-error";
import { recordLaunchArrivalSync } from "../adapters/host-files/launch-witness-files.adapter.ts";
import { hostProcesses, hostStartForm } from "../composition/platform.ts";
import { type ArrivalForm, arrivalLineOf } from "./acp-launch-identity.policy.ts";

/*
 * What a launch shim asks of this program before it becomes the command's shell (`launchShimOf`,
 * `acp-launch-witness.policy.ts`): to record its arrival. The shim passes its own pid, the folder of its witness and
 * the token of its invocation, as `seatd-pipe --acp-launch-start <pid> <folder> <token>`. The start of that pid's
 * life is read here, through the host's own process reads, in the form the host itself writes one: a shell script
 * cannot read it where there is no `/proc` (macOS). The pid is answered for only while it is an ancestor of this
 * very process: the shim that asked is then alive and waiting, so the start read is that shim's, and no other life
 * of the pid's. `exec` keeps both, so the arrival names the command's shell and never this helper.
 *
 * The arrival is written here and not by the shim, because a shell cannot look at what it has opened: it is appended
 * as a private record is (`private-record.adapter.ts`), to the record the hook made for that invocation and to
 * nothing else. Refused, nothing is recorded, and the command runs all the same.
 */

/** How far up its parents the helper looks for the shim: a shell may put a subshell or two between them. */
const ANCESTORS_READ = 6;

/** Whether `pid` is this process's parent, or a parent of its parents, as far as is looked. */
function isAncestor(
  facts: ProcessFacts,
  ancestry: { readonly pid: number; readonly parent: number },
): boolean {
  let at = ancestry.parent;
  for (let depth = 0; depth < ANCESTORS_READ; depth += 1) {
    if (at === ancestry.pid) {
      return true;
    }
    const read = facts.identity(at);
    if (read.kind !== "known" || read.value.parent <= 1) {
      return false;
    }
    at = read.value.parent;
  }
  return false;
}

/** A shim as it asks: the pid it says is its own, this process's parent, and the form this host writes starts in. */
interface AskingShim {
  readonly pid: number;
  readonly parent: number;
  readonly form: ArrivalForm | undefined;
}

/**
 * The arrival of the shim `pid`, as one line of its launch's record: its pid and the start of that pid's life in the
 * host's own form. Nothing when the host has no own form, the pid is not one of this process's ancestors, or its start
 * moved between two reads around that check.
 */
function launchArrivalOf(facts: ProcessFacts, asked: AskingShim): string | undefined {
  const { pid, form } = asked;
  if (form === undefined || !Number.isSafeInteger(pid) || pid <= 1) {
    return undefined;
  }
  const before = facts.identity(pid);
  if (before.kind !== "known" || !isAncestor(facts, asked)) {
    return undefined;
  }
  const after = facts.identity(pid);
  if (after.kind !== "known" || after.value.start !== before.value.start) {
    return undefined;
  }
  return arrivalLineOf({ pid, form, start: before.value.start });
}

/**
 * Whether the arrival of the shim that asks was recorded for `token` in the witness folder `dir`. Whatever went
 * wrong, nothing was recorded, and the program must live to say so (`runAcpLaunchStart`).
 */
function isArrivalRecorded(
  asked: AskingShim,
  record: { readonly dir: string | undefined; readonly token: string | undefined },
): boolean {
  try {
    const facts = hostProcesses();
    if (facts === undefined || record.dir === undefined || record.token === undefined) {
      return false;
    }
    const arrival = launchArrivalOf(facts, asked);
    return (
      arrival !== undefined && recordLaunchArrivalSync(record.dir, record.token, arrival).kind === "written"
    );
  } catch (error: unknown) {
    process.stderr.write(`seatd-pipe: the arrival was not recorded (${messageOf(error)})\n`);
    return false;
  }
}

/**
 * `seatd-pipe --acp-launch-start <pid> <folder> <token>`: records the arrival, says `recorded` and exits 0, or
 * records nothing, says `refused` and exits 1. The words are for the shims of builds 0.3.0 to 0.5.1, which run this
 * program when it replaces theirs: one that hears neither word writes a line of its own to the record, beside this
 * program's or where it refused to write one.
 */
function runAcpLaunchStart(argv: readonly string[]): 0 | 1 {
  const [pid, dir, token] = argv;
  const asked: AskingShim = { pid: Number(pid), parent: process.ppid, form: hostStartForm() };
  if (isArrivalRecorded(asked, { dir, token })) {
    process.stdout.write("recorded\n");
    return 0;
  }
  process.stdout.write("refused\n");
  return 1;
}

export { launchArrivalOf, runAcpLaunchStart };
