import type { ProcessFacts } from "@seatd/host/process-facts.port";
import { hostProcesses, hostStartForm } from "../composition/platform.ts";
import type { ArrivalForm } from "./acp-launch-identity.policy.ts";

/*
 * Answers a launch shim that asks for its own start (`launchShimOf`, `acp-launch-witness.policy.ts`): this program
 * started as `seatd-pipe --acp-launch-start <pid>`, by the shim, before the shim becomes the command's shell. A shell
 * script cannot read the start the host keeps for it where there is no `/proc` (macOS); this program can, through the
 * host's own process reads. The pid is answered for only while it is an ancestor of this very process: the shim that
 * asked is then alive and waiting, so the start read is that shim's, and no other life of the pid's.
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

/**
 * `<form> <start>` for the shim `pid`, as the shim writes it into its arrival; nothing when the host has no own form,
 * the pid is not one of this process's ancestors, or its start moved between two reads around that check.
 */
function launchStartOf(
  facts: ProcessFacts,
  asked: { readonly pid: number; readonly parent: number; readonly form: ArrivalForm | undefined },
): string | undefined {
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
  return `${form} ${before.value.start}`;
}

/** `seatd-pipe --acp-launch-start <pid>`: prints the answer and exits 0, or prints nothing and exits 1. */
function runAcpLaunchStart(argv: readonly string[]): 0 | 1 {
  const facts = hostProcesses();
  if (facts === undefined) {
    return 1;
  }
  const answer = launchStartOf(facts, {
    pid: Number(argv[0]),
    parent: process.ppid,
    form: hostStartForm(),
  });
  if (answer === undefined) {
    return 1;
  }
  process.stdout.write(`${answer}\n`);
  return 0;
}

export { launchStartOf, runAcpLaunchStart };
