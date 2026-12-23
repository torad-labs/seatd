import { asObject, type JsonObject, listOf, parsed, textOf } from "./_acp-fake-agy-json.ts";
import type { World } from "./_acp-fake-agy-wire.adapter.ts";

/*
 * The hooks of the stand-in `agy` (`_acp-fake-agy.adapter.ts`): those of the `.agents/hooks.json` in each folder it was
 * given, each run through a shell with the event on its stdin, and obeyed. One that fails is passed over, as `agy`
 * does.
 */

type HookEvent = "PreToolUse" | "PreInvocation" | "Stop";

function commandOf(hook: JsonObject | undefined): readonly string[] {
  const command = textOf(hook, "command");
  if (command === undefined) {
    return [];
  }
  return [command];
}

/** The commands of one entry of an event: a hook, or the hooks of a matcher that takes the tool. */
function commandsOf(entry: JsonObject | undefined, tool: string | undefined): readonly string[] {
  const matcher = textOf(entry, "matcher");
  if (matcher === undefined) {
    return commandOf(entry);
  }
  if (matcher !== "*" && !new RegExp(matcher, "u").test(tool ?? "")) {
    return [];
  }
  return listOf(entry, "hooks").flatMap((hook) => commandOf(asObject(hook)));
}

async function commandsFor(
  world: World,
  event: HookEvent,
  tool: string | undefined,
): Promise<readonly string[]> {
  const commands: string[] = [];
  for (const dir of world.addDirs) {
    const file = Bun.file(`${dir}/.agents/hooks.json`);
    if (await file.exists()) {
      const groups = Object.values(parsed(await file.text()) ?? {});
      commands.push(
        ...groups
          .flatMap((group) => listOf(asObject(group), event))
          .flatMap((entry) => commandsOf(asObject(entry), tool)),
      );
    }
  }
  return commands;
}

async function answerOf(command: string, input: string): Promise<JsonObject | undefined> {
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

/**
 * Runs the hooks of the event for the conversation, a subagent's or its own; the first refusal, or what the last
 * said.
 */
async function askHooks(
  world: World,
  event: HookEvent,
  about: JsonObject & { readonly conversationId: string },
): Promise<JsonObject> {
  const input = JSON.stringify({
    hookEventName: event,
    cwd: world.cwd,
    rootConversationId: world.conversation,
    ...about,
  });
  let said: JsonObject = {};
  for (const command of await commandsFor(world, event, textOf(asObject(about.toolCall), "name"))) {
    said = (await answerOf(command, input)) ?? said;
    if (said.decision === "deny") {
      return said;
    }
  }
  return said;
}

export { askHooks };
