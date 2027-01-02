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
import { parseJsonRecordLine } from "./acp-json.policy.ts";
import type { JsonRecord } from "./acp-json.types.ts";

/*
 * The person's Claude Code hooks for one of AGY's hooks in a Desktop chat. seatd's own hook runs them for a call and
 * for a model call before it answers (`acp-launch-witness.adapter.ts`); `seatd-pipe --claude-hook` runs them for the
 * hooks seatd has none of, `SessionStart` and `PostToolUse`. The settings are read again each time, and nothing is kept
 * from one hook to the next (`acp-claude-hook.policy.ts` says which Claude event each of AGY's hooks is).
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
/** Where Claude Code tells a hook the project is. */
const PROJECT_DIR_VARIABLE = "CLAUDE_PROJECT_DIR";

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
 * What the Claude hooks answer AGY for the hook whose payload is `payload`; `undefined` when they said nothing AGY acts
 * on, which for a call leaves it to Desktop's review.
 */
async function claudeAnswerOf(
  payload: JsonRecord,
  options: ClaudeHookOptions,
): Promise<JsonRecord | undefined> {
  const call = claudeCallOf(payload);
  if (call === undefined) {
    return undefined;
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
  return agyAnswerOf(call.event, decisions);
}

function logLine(line: string): void {
  process.stderr.write(`${line}\n`);
}

/**
 * The Claude hooks' answer for seatd's own hook, in AGY's environment: `undefined` when they said nothing, or could not
 * be run, so seatd's answer goes on without them, as Claude Code goes on without a hook that failed.
 */
async function claudeAnswerInHookOf(payload: JsonRecord): Promise<JsonRecord | undefined> {
  try {
    return await claudeAnswerOf(payload, { env: Bun.env, log: logLine });
  } catch (error: unknown) {
    logLine(`seatd-pipe: the Claude hooks could not be run: ${messageOf(error)}`);
    return undefined;
  }
}

/** Runs `seatd-pipe --claude-hook` for one of AGY's hooks: its payload on stdin, the answer on stdout. */
async function runClaudeHook(): Promise<0 | 1> {
  const payload = parseJsonRecordLine(await Bun.stdin.text());
  if (payload === undefined) {
    logLine("seatd-pipe: the Claude hooks were given no hook to run");
    return 1;
  }
  const answer = await claudeAnswerInHookOf(payload);
  await Bun.stdout.write(JSON.stringify(answer ?? {}));
  return 0;
}

export { claudeAnswerInHookOf, runClaudeHook };
