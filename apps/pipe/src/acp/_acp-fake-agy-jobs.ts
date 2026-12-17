import { asObject, type JsonObject, listOf, objectOf, parsed, textOf } from "./_acp-fake-agy-json.ts";
import { complain, type StartedJob, type World } from "./_acp-fake-agy-wire.adapter.ts";

/*
 * The commands of the stand-in `agy` (`_acp-fake-agy.adapter.ts`). Before a command it runs the PreToolUse hooks of
 * the folders it was given, each through a shell, as `agy` does; it starts the command line the hooks answered with
 * through the shell its PATH finds, leading a group of its own, in the conversation's name; and it reaps it. Like
 * `agy`, it has no cancel for a command it started: nothing here signals one.
 */

const CONVERSATION_VARIABLE = "ANTIGRAVITY_CONVERSATION_ID";
const HOOK_FAILED = "hook failed";

/** One announced call to start: unmarked runs the command line as it was before the hooks, as a backend that ignores them would. */
interface LaunchCue {
  readonly callId: string;
  readonly isUnmarked: boolean;
  readonly shell: string | undefined;
}

interface HookAnswer {
  readonly decision: string;
  readonly reason?: string;
  readonly commandLine?: string;
}

/** The commands of one PreToolUse entry, when its matcher takes the tool. */
function commandsOfEntry(entry: JsonObject | undefined, toolName: string): readonly string[] {
  if (!new RegExp(textOf(entry, "matcher") ?? "", "u").test(toolName)) {
    return [];
  }
  return listOf(entry, "hooks").flatMap((hook) => textOf(asObject(hook), "command") ?? []);
}

function hookCommandsOf(config: JsonObject | undefined, toolName: string): readonly string[] {
  return Object.values(config ?? {})
    .flatMap((group) => listOf(asObject(group), "PreToolUse"))
    .flatMap((entry) => commandsOfEntry(asObject(entry), toolName));
}

async function runHook(command: string, input: string): Promise<JsonObject | undefined> {
  const hook = Bun.spawn(["sh", "-c", command], {
    stdin: new Blob([input]),
    stdout: "pipe",
    stderr: "inherit",
  });
  const [answer, code] = await Promise.all([new Response(hook.stdout).text(), hook.exited]);
  if (code !== 0) {
    return undefined;
  }
  return parsed(answer);
}

async function hooksFor(world: World, toolName: string): Promise<readonly string[]> {
  const commands: string[] = [];
  for (const dir of world.addDirs) {
    const file = Bun.file(`${dir}/.agents/hooks.json`);
    if (await file.exists()) {
      commands.push(...hookCommandsOf(parsed(await file.text()), toolName));
    }
  }
  return commands;
}

/** Runs the folders' PreToolUse hooks for one call, as `agy` does before it runs a tool, and keeps what to run. */
async function announce(world: World, call: JsonObject): Promise<HookAnswer> {
  const toolCall = objectOf(call, "toolCall");
  const original = textOf(objectOf(toolCall, "args"), "CommandLine") ?? "";
  const conversationId = textOf(call, "conversationId") ?? world.sessionId ?? "";
  const input = JSON.stringify({ ...call, conversationId });
  let bound = original;
  for (const command of await hooksFor(world, textOf(toolCall, "name") ?? "")) {
    const answer = await runHook(command, input);
    if (answer === undefined) {
      return { decision: "error", reason: HOOK_FAILED };
    }
    if (answer.decision !== "allow") {
      return { decision: textOf(answer, "decision") ?? "deny", reason: textOf(answer, "reason") ?? "" };
    }
    bound = textOf(objectOf(answer, "overwrite"), "CommandLine") ?? bound;
  }
  world.announced.set(textOf(toolCall, "id") ?? "", { original, bound, conversationId });
  return { decision: "allow", commandLine: bound };
}

/** Starts an announced call's command as `agy` does and reaps it; it is never signalled from here. */
function startJob(world: World, cue: LaunchCue): JsonObject {
  const call = world.announced.get(cue.callId);
  const shellPath = Bun.which(cue.shell ?? "bash");
  if (call === undefined || shellPath === null) {
    return { error: `nothing to launch for ${cue.callId}` };
  }
  let commandLine = call.bound;
  if (cue.isUnmarked) {
    commandLine = call.original;
  }
  const child = Bun.spawn({
    cmd: [shellPath, "-c", commandLine],
    env: { ...Bun.env, [CONVERSATION_VARIABLE]: call.conversationId },
    detached: true,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  const job: StartedJob = { callId: cue.callId, pid: child.pid, commandLine, exit: undefined };
  world.jobs.push(job);
  child.exited.then(
    (code: number): void => {
      let signal: string | null = null;
      if (child.signalCode !== null) {
        signal = String(child.signalCode);
      }
      job.exit = { code, signal };
    },
    (error: unknown): void => complain(`lost a command: ${String(error)}`),
  );
  return { pid: child.pid };
}

export { announce, startJob };
