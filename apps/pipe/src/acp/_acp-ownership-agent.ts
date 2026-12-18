import { updateEnvelope } from "./_acp-fake.ts";
import { type End, ownChild } from "./_acp-owned-processes.ts";
import { CONVERSATION, OPEN_CALL } from "./_acp-reconnect-scene.ts";
import type { JsonRecord } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";
import { type LauncherIdentity, launcherFlagsOf } from "./acp-launcher-identity.policy.ts";
import { readLauncherIdentity } from "./acp-process-witnesses.adapter.ts";

/*
 * The edges of the ownership oracle's stage (`_acp-ownership-stage.ts`) that are processes of the test's own: the
 * scripted `agy`, the launcher, and the arguments a launcher gives a translator it starts.
 *
 * Every `agy` is a shell script. It leaves each prompt open on a `run_command` call, dies when told to, and says
 * what the stage wrote for it, one numbered file for each thing said, so nothing said twice in a row is read as one.
 * It ends the turn it holds open when Desktop's interrupt reaches it as a cancel, or when the stage says the turn ends
 * by itself.
 */

const CRASH_METHOD = "fixture/crash";

const SAY_METHOD = "fixture/say";
/**
 * A request `agy` makes of the translator after each thing it was told to say, which the translator refuses as a
 * method it does not know. The translator takes `agy`'s lines in order, so its refusal says it has taken in what
 * came before: the scripted agent notes each refusal in a file, and the stage waits for the file.
 */
const ACK_METHOD = "fixture/heard";
const ACK_ID = "heard-";
/** The stage's word that `agy` ends the turn it holds open by itself, over whatever call is still open. */
const TURN_OVER_METHOD = "fixture/turn-over";

/** A command that runs until it is signalled: the signal that ended it is the kernel's own record of it. */
const SERVE = "echo ready; exec sleep 600";

/**
 * A command that takes the stop signal, notes each one it takes in `counted` and runs on until it is killed: what
 * it was sent is its own count, and only the system can say that it has ended.
 *
 * Each turn of the hold is a second, which is the same hold the signal tests use and is kept so for one reason only:
 * nothing here depends on its length. macOS `/bin/sh` is bash 3.2, which does not look for a pending trap on entering
 * `wait`, so elsewhere the sleep's length is the longest a delivered signal can go unnoted. That does not arise here:
 * a stop signals the whole group (`ProcessSignals.signalGroup`, `_acp-ownership-waits.ts`), so the backgrounded sleep
 * `wait` is blocked on is signalled too, dies, and `wait` returns with the trap running at once. These tests carry no
 * platform guard and do run under bash 3.2 — it is group delivery that closes the window, not absence of exposure.
 */
function countingCommand(counted: string): string {
  return `trap 'printf x >> "${counted}"' TERM; echo ready; while :; do sleep 1 & wait $!; done`;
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
function drawnCall(callId: string): JsonRecord {
  return updateEnvelope({
    sessionUpdate: "tool_call",
    toolCallId: callId,
    name: "run_command",
    title: SERVE,
    kind: "execute",
    rawInput: wireObject([["CommandLine", SERVE]]),
  });
}

function agentScript(root: string): string {
  const open = JSON.stringify(drawnCall(OPEN_CALL));
  return [
    "#!/bin/sh",
    // Each agent says which process it is, once, so that the system can be asked whether that process still lives.
    `printf '%s\\n' "$$" >> "${root}/agents"`,
    "prompt=",
    "while IFS= read -r line; do",
    `  case "$line" in *'"${CRASH_METHOD}"'*) kill -KILL $$ ;; esac`,
    // The translator's answer to a request that came after what the agent was told to say: it has taken that in.
    `  case "$line" in *'"id":"${ACK_ID}'*)`,
    `    heard=$(printf '%s' "$line" | sed -n 's/.*"id":"${ACK_ID}\\([0-9]*\\)".*/\\1/p')`,
    `    : > "${root}/ack.$heard"; continue ;;`,
    "  esac",
    `  case "$line" in *'"${SAY_METHOD}"'*)`,
    `    said=$(printf '%s' "$line" | sed -n 's/.*"say":\\([0-9]*\\).*/\\1/p')`,
    `    cat "${root}/say.$said"; continue ;;`,
    "  esac",
    // The open turn ends over its call: as cancelled when Desktop's interrupt arrives, or by itself when told to.
    "  reason=",
    `  case "$line" in *'"session/cancel"'*) reason=cancelled ;; *'"${TURN_OVER_METHOD}"'*) reason=end_turn ;; esac`,
    '  if [ -n "$reason" ]; then',
    `    [ -z "$prompt" ] || printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"%s"}}\\n' "$prompt" "$reason"`,
    "    prompt=; continue",
    "  fi",
    `  id=$(printf '%s' "$line" | sed -n 's/^{"jsonrpc":"2.0","id":\\([0-9]*\\),.*/\\1/p')`,
    '  [ -n "$id" ] || continue',
    `  if printf '%s' "$line" | grep -q '"session/prompt"'; then`,
    // Each prompt taken is noted before its call is drawn, so the stage can tell that this one has arrived.
    `    printf p >> "${root}/prompts"`,
    `    prompt=$id; printf '%s\\n' '${open}'; continue`,
    "  fi",
    `  printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"sessionId":"${CONVERSATION}","stopReason":"end_turn"}}\\n' "$id"`,
    "done",
    "",
  ].join("\n");
}

async function writeAgent(root: string): Promise<void> {
  await Bun.$`mkdir ${root}/project`.quiet();
  await Bun.write(`${root}/agent`, agentScript(root));
  await Bun.$`chmod 700 ${root}/agent`.quiet();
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
export {
  ACK_ID,
  ACK_METHOD,
  argvOf,
  CRASH_METHOD,
  countingCommand,
  drawnCall,
  realLauncher,
  SAY_METHOD,
  SERVE,
  TURN_OVER_METHOD,
  writeAgent,
};
