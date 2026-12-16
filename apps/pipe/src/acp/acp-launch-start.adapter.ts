import type { ProcessFacts } from "@seatd/host/process-facts.port";
import { recordLaunchArrivalSync } from "../adapters/host-files/launch-witness-files.adapter.ts";
import { hostProcesses, hostStartForm } from "../composition/platform.ts";
import { describeError } from "./acp-error.policy.ts";
import { ARRIVAL_ANSWERS, type ArrivalForm, arrivalLineOf } from "./acp-launch-identity.policy.ts";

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
 * nothing else. Refused, nothing is recorded, and the command runs all the same. Either way it says which, in one
 * word: a shim that hears neither word was not answered by this program (`launchShimOf`).
 *
 * Asked with a pid alone, by the shim of a witness an earlier build made, it prints `<form> <start>` for that shim to
 * write, as before.
 */

/** How far up its parents the helper looks for the shim: a subshell or two stand between them. */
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
 * The start of the shim `pid` in the host's own form; nothing when the host has no own form, the pid is not one of
 * this process's ancestors, or its start moved between two reads around that check.
 */
function ownStartOf(
  facts: ProcessFacts,
  asked: AskingShim,
): { readonly form: "ticks" | "micros"; readonly start: string } | undefined {
  const { pid, form } = asked;
  if (form === undefined || form === "ctime" || !Number.isSafeInteger(pid) || pid <= 1) {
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
  return { form, start: before.value.start };
}

/** `<form> <start>` for the shim `pid`, as the shim of an earlier build writes it into its arrival. */
function launchStartOf(facts: ProcessFacts, asked: AskingShim): string | undefined {
  const own = ownStartOf(facts, asked);
  if (own === undefined) {
    return undefined;
  }
  return `${own.form} ${own.start}`;
}

/** The arrival of the shim `pid`: its pid and the start of that pid's life, as one line of its launch's record. */
function launchArrivalOf(facts: ProcessFacts, asked: AskingShim): string | undefined {
  const own = ownStartOf(facts, asked);
  if (own === undefined) {
    return undefined;
  }
  return arrivalLineOf({ pid: asked.pid, form: own.form, start: own.start });
}

/**
 * Whether the arrival of the shim that asks was recorded for `token` in the witness folder `dir`. Whatever went
 * wrong, this program was the one asked and recorded nothing: it must say so, or the shim would write a record this
 * program refused to.
 */
function isArrivalRecorded(
  asked: AskingShim,
  record: { readonly dir: string; readonly token: string | undefined },
): boolean {
  try {
    const facts = hostProcesses();
    if (facts === undefined || record.token === undefined) {
      return false;
    }
    const arrival = launchArrivalOf(facts, asked);
    return (
      arrival !== undefined && recordLaunchArrivalSync(record.dir, record.token, arrival).kind === "written"
    );
  } catch (error: unknown) {
    process.stderr.write(`seatd-pipe: the arrival was not recorded (${describeError(error)})\n`);
    return false;
  }
}

/**
 * `seatd-pipe --acp-launch-start <pid> <folder> <token>`: records the arrival, says `recorded` and exits 0, or
 * records nothing, says `refused` and exits 1. With `<pid>` alone: prints the start and exits 0, or prints nothing
 * and exits 1.
 */
function runAcpLaunchStart(argv: readonly string[]): 0 | 1 {
  const [pid, dir, token] = argv;
  const asked: AskingShim = { pid: Number(pid), parent: process.ppid, form: hostStartForm() };
  if (dir !== undefined) {
    if (isArrivalRecorded(asked, { dir, token })) {
      process.stdout.write(`${ARRIVAL_ANSWERS.recorded}\n`);
      return 0;
    }
    process.stdout.write(`${ARRIVAL_ANSWERS.refused}\n`);
    return 1;
  }
  const facts = hostProcesses();
  if (facts === undefined) {
    return 1;
  }
  const answer = launchStartOf(facts, asked);
  if (answer === undefined) {
    return 1;
  }
  process.stdout.write(`${answer}\n`);
  return 0;
}

export { launchArrivalOf, launchStartOf, runAcpLaunchStart };
