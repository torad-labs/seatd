import { agyLogIn, messagesGivenIn } from "./_acp-fake-agy-control.adapter.ts";
import { control, type Session } from "./_acp-stop-scene.ts";
import type { JsonRecord } from "./acp.types.ts";
import { recordField, stringField } from "./acp-json.policy.ts";

/*
 * What a product test asks of a session whose model was picked while `agy` has work running
 * (`acp-stop-product-connection.integration.test.ts`, `acp-change-choice-product.integration.test.ts`): what waits,
 * what any `agy` was given, and what the request for the change was answered with.
 */

/** Another Gemini model than the session starts on, by Desktop's id and by the name `agy` lists it under. */
const OTHER_MODEL = "claude-antigravity--gem-4-argon";
const OTHER_SHOWN = "gemini-4-argon";

/** The setting names that wait for `agy`'s work to end, as Desktop is told them. */
async function pendingOf(session: Session): Promise<unknown> {
  const settings = await control(session, { subtype: "get_settings" });
  return recordField(recordField(settings, "response"), "response")?.pending;
}

/** The texts of the messages any `agy` of the session was given. */
async function givenTexts(session: Session): Promise<readonly string[]> {
  return (await messagesGivenIn(session.world.root)).map(({ text }) => text);
}

/** What the `agy` started last was started with. */
async function lastStartedWith(session: Session): Promise<string> {
  const started = (await agyLogIn(session.world.root)).findLast((entry) => entry.event === "started");
  return JSON.stringify(started?.args ?? []);
}

/** Why a request was refused, as Desktop is told; nothing when it was not. */
function refusalOf(reply: JsonRecord): string | undefined {
  return stringField(recordField(reply, "response"), "error");
}

/** Whether Desktop was shown the message `uuid` as the person's own: its echo. */
function isShownAsSaid(session: Session, uuid: string): boolean {
  return session.world.frames.some((frame) => frame.type === "user" && frame.uuid === uuid);
}

export { givenTexts, isShownAsSaid, lastStartedWith, OTHER_MODEL, OTHER_SHOWN, pendingOf, refusalOf };
