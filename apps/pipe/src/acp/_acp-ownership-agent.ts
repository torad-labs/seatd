import { updateOf } from "./_acp-fake-connection.ts";
import { type End, ownChild } from "./_acp-owned-processes.ts";
import type { AgyNews } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";
import { type LauncherIdentity, launcherFlagsOf } from "./acp-launcher-identity.policy.ts";
import { readLauncherIdentity } from "./acp-process-witnesses.adapter.ts";

/*
 * The edges of the ownership oracle's stage (`_acp-ownership-stage.ts`) that are processes of the test's own: the
 * commands, the launcher, and the arguments a launcher gives a translator it starts.
 */

/** A command that runs until it is signalled: the signal that ended it is the kernel's own record of it. */
const SERVE = "echo ready; exec sleep 600";

/**
 * A command that takes the stop signal, notes each one it takes in `counted` and runs on until it is killed: what
 * it was sent is its own count, and only the system can say that it has ended.
 *
 * The hold is a short foreground sleep, as every other counting fixture here uses: macOS `/bin/sh` is bash 3.2, which
 * can lose or defer a signal that reaches it as it begins to wait, so a shell parked in `wait` may note a TERM a whole
 * sleep late or never note it at all. Nothing in this file needs a shell that waits, so it does not have one. These
 * tests carry no platform guard and do run under bash 3.2.
 */
function countingCommand(counted: string): string {
  return `trap 'printf x >> "${counted}"' TERM; echo ready; while :; do sleep 0.05; done`;
}

/** How a translator is started: what its launcher tells it of itself and of the sessions before it. */
type StartKind =
  /** A session of its own, with nothing said of any before it. */
  | "begin"
  /** The earlier session, resumed. */
  | "resume"
  /** A session of its own that its launcher says succeeds the earlier one, as at a clear. */
  | "succeed"
  /** The same, with a resume named by a flag given bare at the end: no usable word. */
  | "succeedBareResume"
  /** The same, with a resume named by a flag given empty. */
  | "succeedEmptyResume";

/** What `agy` says when it draws a call: the command it is about to run. */
function drawnCall(callId: string): AgyNews {
  return updateOf({
    sessionUpdate: "tool_call",
    toolCallId: callId,
    name: "run_command",
    title: SERVE,
    kind: "execute",
    rawInput: wireObject([["CommandLine", SERVE]]),
  });
}

/** A launcher that is a real process: its pid, and the start the host keeps for it. */
function realLauncher(ends: End[]): LauncherIdentity {
  const child = Bun.spawn(["sleep", "600"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  ends.push(ownChild(child));
  const read = readLauncherIdentity(child.pid);
  if (read.kind !== "known") {
    throw new Error("the host did not answer for a process the test started");
  }
  return { pid: child.pid, start: read.value.start };
}

function argvOf(
  launcher: LauncherIdentity,
  start: { readonly kind: StartKind; readonly session: string; readonly earlier: string },
): readonly string[] {
  const program = ["--stands-in-for", "claude"];
  if (start.kind === "resume") {
    return [...launcherFlagsOf({ launcher }), ...program, "--resume", start.earlier];
  }
  if (start.kind === "begin") {
    return [...launcherFlagsOf({ launcher }), ...program, "--session-id", start.session];
  }
  const succeeding = [
    ...launcherFlagsOf({ launcher, succeeds: start.earlier }),
    ...program,
    "--session-id",
    start.session,
  ];
  if (start.kind === "succeedBareResume") {
    return [...succeeding, "--resume"];
  }
  if (start.kind === "succeedEmptyResume") {
    return [...succeeding, "--resume="];
  }
  return succeeding;
}

export type { StartKind };
export { argvOf, countingCommand, drawnCall, realLauncher, SERVE };
