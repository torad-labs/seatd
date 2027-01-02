import { recordField, stringField } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { fixture } from "../../adapters/host-files/_native-fixture.ts";
import type { Dispatch } from "../../stream/operation.types.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { user } from "../../translators/_desktop-cases.ts";
import { encodeDesktop } from "../../translators/desktop-wire.policy.ts";
import { liveEditor, type OwnershipScene, row, scene } from "./_ownership-scene.adapter.ts";

/* A chat in which AGY has written down calls of the model's and may ask about them, and the cards Desktop was shown. */

const { writeFileSync }: typeof fixture = fixture;
const command = (shell: string): JsonRecord => ({ [wireNames.commandLine]: shell });
const line = (fields: JsonRecord): string => `${JSON.stringify(fields)}\n`;
/** The model asks for calls, at `step`. */
const asksFor = (step: number, calls: readonly { name: string; args: JsonRecord }[]): string =>
  line({
    type: "PLANNER_RESPONSE",
    source: "MODEL",
    status: "DONE",
    content: "",
    [wireNames.stepIndex]: step,
    [wireNames.toolCalls]: [...calls],
  });
const runs = (...lines: string[]): { name: "run_command"; args: JsonRecord }[] =>
  lines.map((one) => ({ name: "run_command", args: command(one) }));
const doneAt = (step: number): string =>
  line({ type: "GENERIC", source: "MODEL", status: "DONE", content: "ok", [wireNames.stepIndex]: step });

/** AGY answers a message of Desktop's, whose calls it has just written down. */
function answering(calls: readonly { name: string; args: JsonRecord }[]): {
  s: OwnershipScene;
  file: string;
  id: string;
  record: string;
} {
  const s = scene();
  const { file, live } = liveEditor(s);
  live([]);
  const message = user(crypto.randomUUID(), "work");
  s.bound.read(encodeDesktop(message));
  const record = row("work", 0) + asksFor(1, calls);
  writeFileSync(file, record);
  live([]);
  s.writes.length = 0;
  return { s, file, id: message.id, record };
}
const cards = (s: OwnershipScene): JsonRecord[] =>
  s.frames.filter((frame) => recordField(frame, "request")?.subtype === "can_use_tool");
const newest = (s: OwnershipScene): string => stringField(cards(s).at(-1), "request_id") ?? "";
const answer = (s: OwnershipScene, response: JsonRecord): Dispatch | Promise<Dispatch> =>
  s.reply(newest(s), response);

export { answer, answering, asksFor, cards, command, doneAt, line, newest, runs };
