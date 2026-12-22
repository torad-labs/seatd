import { results } from "../acp/_acp-interaction-scene.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { JsonRecord } from "../acp/acp.types.ts";
import { linesOf } from "./_desktop-comparison.ts";
import type { DesktopRoute } from "./_desktop-routes.ts";

/* What the scenarios run on both routes to Desktop have in common: its messages, and the waits between them. */

const FIRST = "5eed0000-0000-4000-8000-0000000000a1";
const SECOND = "5eed0000-0000-4000-8000-0000000000b2";
const MODEL = "claude-antigravity--gem-4-neon";
/** How much context the model has is told with how much of it is used, and `agy` said neither. */
const NO_WINDOW = `-modelUsage.${MODEL}.contextWindow`;
/** The bridge leaves a result's text out, which Claude Code says there. */
const SAYS_REPLY = "~result";

function message(uuid: string, content: string): JsonRecord {
  return { type: "user", uuid, message: { role: "user", content } };
}

async function ended(route: DesktopRoute): Promise<void> {
  await waitUntil(() => results(route.scene).length === 1, "the turn ended");
  await waitUntil(() => linesOf(route).some((line) => line === "state idle"), "Desktop was told so");
  await route.settled();
}

async function started(route: DesktopRoute, text: string): Promise<void> {
  await route.say(message(FIRST, text));
  await waitUntil(() => route.scene.prompts.length === 1, "agy has the message");
  await route.settled();
}

export { ended, FIRST, MODEL, message, NO_WINDOW, SAYS_REPLY, SECOND, started };
