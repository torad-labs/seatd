import { messageOf } from "@seatd/protocol/thrown-error";
import { realPathOf } from "../adapters/host-files/real-path.adapter.ts";
import { stripChildCredentials } from "../child-credentials.policy.ts";
import { hostSignals } from "../composition/platform.ts";
import { agyAnswerOf, type ClaudeCall, claudeCallOf, takesPlainContext } from "./acp-claude-hook.policy.ts";
import { claudeConfigDirOf } from "./acp-files.adapter.ts";
import type { HookCommand, HookRunOutcome } from "./acp-hook.types.ts";
import { captureOf } from "./acp-hook-capture.adapter.ts";
import { hookDecisionOf } from "./acp-hook-output.policy.ts";
import { readHookSettings } from "./acp-hook-settings.adapter.ts";
import { commandsFor } from "./acp-hook-settings.policy.ts";
import { parseJsonRecordLine, stringField } from "./acp-json.policy.ts";

/*
 * `seatd-pipe --claude-hook`: AGY runs it for each of its hooks in a Desktop chat, and it runs the person's Claude Code
 * hooks for that one hook, then ends. The settings are read again each time, and nothing is kept from one hook to the
 * next (`acp-claude-hook.policy.ts` says which Claude event each of AGY's hooks is).
 *
 * A hook command is shell source from the person's own settings, so it runs through `sh -c` in the chat's folder, as
 * Claude Code runs it, with the event's JSON on stdin and `CLAUDE_PROJECT_DIR` set; its environment is AGY's, less
 * the credentials no child of seatd's is given. The hooks of one event run side by side. One still running at its
 * timeout is killed with its process group; once it exits, a child it left holding its output is given a moment, and
 * no more. An `async` hook is started and left to run: it decides nothing.
 */

const SHELL = "/bin/sh";
/** Once the hook exited, how long a pipe a child of it still holds may take to hand over what the hook wrote. */
const EXIT_DRAIN_GRACE_MS = 100;
/** What this ends with when it has no answer for AGY, which then passes it over. */
const UNANSWERED = 3;
/** Where Claude Code tells a hook the project is. */
const PROJECT_DIR_VARIABLE = "CLAUDE_PROJECT_DIR";
const NOTHING: string = JSON.stringify({});

/** No answer: for `PreToolUse` none at all, so AGY's own asking stands; for any other hook, an empty one. */
function unansweredOf(isToolCall: boolean): string | undefined {
  if (isToolCall) {
    return undefined;
  }
  return NOTHING;
}

interface ClaudeHookOptions {
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Claude Code's managed settings folders; its own when left out. */
  readonly managedFolders?: readonly string[] | undefined;
  log(line: string): void;
}

function killGroup(child: Bun.Subprocess): void {
  const isReaped = child.exitCode !== null || child.signalCode !== null;
  const delivery = hostSignals().signalGroup(
    { pgid: child.pid, leader: { kind: "child", isReaped } },
    "SIGKILL",
  );
  if (delivery === "refused" || delivery === "unknown") {
    process.stderr.write(`seatd-pipe: could not stop hook process group ${child.pid}: ${delivery}\n`);
  }
}

function startAsync(hook: HookCommand, call: ClaudeCall, env: Record<string, string>): void {
  const child = Bun.spawn({
    cmd: [SHELL, "-c", hook.command],
    cwd: call.cwd,
    env,
    stdin: new Blob([JSON.stringify(call.input)]),
    stdout: "ignore",
    stderr: "ignore",
    detached: true,
  });
  child.unref();
}

async function runCommand(
  hook: HookCommand,
  call: ClaudeCall,
  env: Record<string, string>,
): Promise<HookRunOutcome> {
  let child: Bun.Subprocess<Blob, "pipe", "pipe">;
  try {
    child = Bun.spawn({
      cmd: [SHELL, "-c", hook.command],
      cwd: call.cwd,
      env,
      stdin: new Blob([JSON.stringify(call.input)]),
      stdout: "pipe",
      stderr: "pipe",
      detached: true,
    });
  } catch (error: unknown) {
    return { exitCode: undefined, stdout: "", stderr: messageOf(error), isTimedOut: false };
  }
  const stdout = captureOf(child.stdout);
  const stderr = captureOf(child.stderr);
  const deadline = Promise.withResolvers<"timeout">();
  const timer = setTimeout(() => deadline.resolve("timeout"), hook.timeoutMs);
  const done = Promise.all([child.exited, stdout.ended, stderr.ended]).then(() => "ended" as const);
  const afterExit = child.exited.then(async () => {
    await Bun.sleep(EXIT_DRAIN_GRACE_MS);
    return "ended" as const;
  });
  const how = await Promise.race([done, afterExit, deadline.promise]);
  clearTimeout(timer);
  const isTimedOut = how === "timeout" && child.exitCode === null;
  if (isTimedOut) {
    killGroup(child);
  }
  stdout.stop();
  stderr.stop();
  return { exitCode: child.exitCode ?? undefined, stdout: stdout.text(), stderr: stderr.text(), isTimedOut };
}

/**
 * What AGY is answered for the hook whose payload is `stdin`: the answer's JSON, or `undefined` when there is none,
 * which for `PreToolUse` leaves the call to AGY's own asking.
 */
async function answerClaudeHook(stdin: string, options: ClaudeHookOptions): Promise<string | undefined> {
  const payload = parseJsonRecordLine(stdin);
  const isToolCall = stringField(payload, "hookEventName") === "PreToolUse";
  const call = payload && claudeCallOf(payload);
  if (call === undefined) {
    return unansweredOf(isToolCall);
  }
  const { env } = options;
  const table = await readHookSettings({
    cwd: call.cwd,
    managedFolders: options.managedFolders,
    configDir: claudeConfigDirOf(env),
    homeDir: env.HOME,
    resolve: realPathOf,
    log: options.log,
  });
  const hooks = commandsFor(table, { event: call.event, subject: call.subject });
  const childEnv: Record<string, string> = {
    ...stripChildCredentials(env),
    ...Object.fromEntries([[PROJECT_DIR_VARIABLE, call.cwd]]),
  };
  for (const hook of hooks.filter((each) => each.isAsync)) {
    startAsync(hook, call, childEnv);
  }
  const outcomes = await Promise.all(
    hooks.filter((each) => !each.isAsync).map((hook) => runCommand(hook, call, childEnv)),
  );
  const decisions = outcomes.map((outcome) => hookDecisionOf(outcome, takesPlainContext(call.event)));
  const answer = agyAnswerOf(call.event, decisions);
  if (answer === undefined) {
    return unansweredOf(isToolCall);
  }
  return JSON.stringify(answer);
}

/** Runs `seatd-pipe --claude-hook` for one of AGY's hooks: its payload on stdin, the answer on stdout. */
async function runClaudeHook(): Promise<0 | typeof UNANSWERED> {
  const log = (line: string): void => {
    process.stderr.write(`${line}\n`);
  };
  let answer: string | undefined;
  try {
    answer = await answerClaudeHook(await Bun.stdin.text(), { env: Bun.env, log });
  } catch (error: unknown) {
    log(`seatd-pipe: the Claude hooks could not be run: ${messageOf(error)}`);
    return UNANSWERED;
  }
  if (answer === undefined) {
    return UNANSWERED;
  }
  await Bun.stdout.write(answer);
  return 0;
}

export { runClaudeHook };
