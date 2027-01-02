import { listenForHooks } from "../adapters/host-files/agy-hook-socket.adapter.ts";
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
 * One of `agy`'s hooks in a chat, run as `agy` runs it (`acp-claude-hook.adapter.integration.test.ts`): the command the
 * chat's hook file names for that hook, seatd's own group's if it has one, else the group for the person's Claude Code
 * hooks, started through a shell with the hook's payload on stdin. A session that answers `reply` stands in for the
 * chat, and what it was asked is kept.
 */

const GROUPS = ["seatd-pipe", "claude-settings"];

interface HookRun {
  /** What `agy` is answered; `undefined` when the hook failed, which `agy` passes over. */
  readonly answer: JsonRecord | undefined;
  /** What the session was asked, in order. */
  readonly asked: readonly JsonRecord[];
}

function commandIn(group: JsonRecord | undefined, event: string): string | undefined {
  const [entry] = arrayField(group, event).filter(isJsonRecord);
  const [hook] = arrayField(entry, "hooks").filter(isJsonRecord);
  return stringField(hook ?? entry, "command");
}

async function commandFor(witness: LaunchWitness, event: string): Promise<string> {
  const file = parseJsonRecordLine(await Bun.file(`${witness.dir}/.agents/hooks.json`).text());
  const command = GROUPS.map((group) => commandIn(recordField(file, group), event)).find(
    (each) => each !== undefined,
  );
  if (command === undefined) {
    throw new Error(`the hook file names no command for ${event}`);
  }
  return command;
}

/** `agy`'s hook of `payload` run in `env`, in a chat whose session answers `reply`. */
async function hookRunOf(
  witness: LaunchWitness,
  payload: JsonRecord,
  env: Readonly<Record<string, string | undefined>>,
  reply: JsonRecord,
): Promise<HookRun> {
  const asked: JsonRecord[] = [];
  const session = listenForHooks(witness.dir, (hook) => {
    asked.push(hook.payload);
    hook.answer(reply);
  });
  try {
    const command = await commandFor(witness, stringField(payload, "hookEventName") ?? "");
    const hook = Bun.spawn(["sh", "-c", command], {
      stdin: new Blob([JSON.stringify(payload)]),
      env,
      stdout: "pipe",
      stderr: "ignore",
    });
    const endHook = ownChild(hook);
    try {
      const text = await new Response(hook.stdout).text();
      if ((await hook.exited) !== 0) {
        return { answer: undefined, asked };
      }
      const answer = parseJsonRecordLine(text);
      if (answer === undefined) {
        throw new Error(`agy was answered what it cannot read: ${text}`);
      }
      return { answer, asked };
    } finally {
      endHook();
    }
  } finally {
    session.close();
  }
}

export type { HookRun };
export { hookRunOf };
