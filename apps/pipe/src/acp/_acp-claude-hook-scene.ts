import { ownChild } from "./_acp-owned-processes.ts";
import type { JsonRecord } from "./acp.types.ts";
import {
  arrayField,
  isJsonRecord,
  parseJsonRecordLine,
  recordField,
  stringField,
} from "./acp-json.policy.ts";
import type { LaunchWitness } from "./acp-launch-witness.adapter.ts";

/*
 * The person's Claude Code hooks as `agy` runs them in a chat (`acp-claude-hook.adapter.integration.test.ts`): the
 * group the chat's hook file names for them, started through a shell with one of `agy`'s hooks on stdin.
 */

const CLAUDE_GROUP = "claude-settings";

/** The command line the hook file's group for the person's Claude Code hooks tells `agy` to run. */
async function claudeHookCommandOf(witness: LaunchWitness): Promise<string> {
  const file = parseJsonRecordLine(await Bun.file(`${witness.dir}/.agents/hooks.json`).text());
  const [hook] = arrayField(recordField(file, CLAUDE_GROUP), "SessionStart").filter(isJsonRecord);
  const command = stringField(hook, "command");
  if (command === undefined || command.length === 0) {
    throw new Error("the hook file names no command for the Claude Code hooks");
  }
  return command;
}

/**
 * What the person's Claude Code hooks answer `agy` for one of its hooks, run as `agy` runs them, in `env`;
 * `undefined` when they give no answer, which `agy` passes over.
 */
async function claudeHookAnswer(
  witness: LaunchWitness,
  payload: JsonRecord,
  env: Readonly<Record<string, string | undefined>>,
): Promise<JsonRecord | undefined> {
  const hook = Bun.spawn(["sh", "-c", await claudeHookCommandOf(witness)], {
    stdin: new Blob([JSON.stringify(payload)]),
    env,
    stdout: "pipe",
    stderr: "ignore",
  });
  const endHook = ownChild(hook);
  try {
    const text = await new Response(hook.stdout).text();
    if ((await hook.exited) !== 0) {
      return undefined;
    }
    const answer = parseJsonRecordLine(text);
    if (answer === undefined) {
      throw new Error(`the Claude Code hooks answered what agy cannot read: ${text}`);
    }
    return answer;
  } finally {
    endHook();
  }
}

export { claudeHookAnswer };
