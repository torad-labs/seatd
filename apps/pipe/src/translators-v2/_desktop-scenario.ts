import { controlLine } from "../acp/_acp-fake.ts";
import { barrier, CANCELLED, results, say } from "../acp/_acp-interaction-scene.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { JsonRecord } from "../acp/acp.types.ts";
import { linesOf } from "./_desktop-comparison.ts";
import type { DesktopRoute } from "./_desktop-routes.ts";

/* What the scenarios run on both routes to Desktop have in common: its messages, and the waits between them. */

const FIRST = "5eed0000-0000-4000-8000-0000000000a1";
const SECOND = "5eed0000-0000-4000-8000-0000000000b2";
const MODEL = "claude-antigravity--gem-4-neon";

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

async function stopRunningTurn(route: DesktopRoute, id: string): Promise<void> {
  const [agy] = route.scene.agys;
  say(agy, "Working");
  await barrier(agy);
  await route.settled();
  const before = agy?.calls.length;
  await route.say(controlLine(id, { subtype: "interrupt" }));
  await waitUntil(
    () => agy?.calls.slice(before).some((call) => call.method === "session/cancel") === true,
    "this turn's stop reached agy",
  );
  const previous = results(route.scene).length;
  route.scene.prompts.at(-1)?.resolve(CANCELLED);
  await waitUntil(() => results(route.scene).length > previous, "this turn ended");
  await route.settled();
}

export { ended, FIRST, MODEL, message, SECOND, started, stopRunningTurn };
