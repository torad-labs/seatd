import { expect, test } from "bun:test";
import { arrayField, isJsonRecord, recordField, stringField } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { fixture } from "../../adapters/host-files/_native-fixture.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { type OwnershipScene, scene } from "./_ownership-scene.adapter.ts";
import { receiveHook } from "./agy-terminal-hook.adapter.ts";

const { join, mkdirSync, writeFileSync }: typeof fixture = fixture;
const MANY = 9000;

/** A chat whose record AGY keeps, and that Desktop tells `instructions`. */
function chat(s: OwnershipScene): {
  tell(instructions: string): void;
  record(...rows: readonly JsonRecord[]): void;
  /** AGY is about to ask its model: what it is given to read first, which it then keeps. */
  asks(): string[];
} {
  const conversationId = crypto.randomUUID();
  const logs = join(s.dir, "brain", conversationId, ".system_generated/logs");
  mkdirSync(logs, { recursive: true });
  const rows: string[] = [];
  const record = (...added: readonly JsonRecord[]): void => {
    for (const row of added) {
      rows.push(JSON.stringify({ [wireNames.stepIndex]: rows.length, status: "DONE", ...row }));
    }
    writeFileSync(join(logs, "transcript_full.jsonl"), `${rows.join("\n")}\n`);
  };
  return {
    record,
    tell: (instructions: string): void =>
      s.wall.routes.configure({ instructions, reviews: [], prompts: [], omitted: [] }),
    asks: (): string[] => {
      const answers: JsonRecord[] = [];
      receiveHook(s.wall, {
        payload: { conversationId, hookEventName: "PreInvocation" },
        gone: new Promise<void>(() => undefined),
        answer: (value: JsonRecord): void => {
          answers.push(value);
        },
      });
      const told = answers
        .flatMap((answer) => arrayField(answer, "injectSteps"))
        .filter(isJsonRecord)
        .map((step) => stringField(recordField(step, "systemMessage"), "systemMessage") ?? "");
      record(...told.map((content) => ({ type: "SYSTEM_MESSAGE", source: "SYSTEM", content })));
      return told;
    },
  };
}
const asked: JsonRecord = {
  type: "USER_INPUT",
  source: "USER_EXPLICIT",
  content: "<USER_REQUEST>\nhello\n</USER_REQUEST>",
};

test("a chat is told what Desktop says once, again after AGY shortened it, and only what changed otherwise", async () => {
  const s = scene();
  try {
    const { asks, record, tell } = chat(s);
    const manners = "## Manners\nAlways say please.\n";
    tell(`${manners}## Place\nYou are in Lisbon.`);
    record(asked);
    const whole = asks().join("\n");
    expect(whole).toContain("Always say please.");
    expect(whole).toContain("You are in Lisbon.");
    expect(asks()).toEqual([]);

    record({ type: "CHECKPOINT", source: "SYSTEM", content: whole }, asked);
    expect(asks().join("\n")).toBe(whole);

    tell(`${manners}## Place\nYou are in Porto.`);
    const changed = asks().join("\n");
    expect(changed).toContain("You are in Porto.");
    expect(changed).not.toContain("Always say please.");
    expect(asks()).toEqual([]);
  } finally {
    await s.close();
  }
});

test("instructions longer than one message of AGY's arrive whole, in more than one", async () => {
  const s = scene();
  try {
    const { asks, record, tell } = chat(s);
    const rules = Array.from({ length: MANY }, (_unused, index) => `Rule ${index}.`);
    tell(rules.join("\n"));
    record(asked);
    const told = asks();
    expect(told.length).toBeGreaterThan(1);
    const text = told.join("\n");
    expect(rules.filter((rule) => !text.includes(rule))).toEqual([]);
  } finally {
    await s.close();
  }
});
