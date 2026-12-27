import { expect, test } from "bun:test";
import type { Fields } from "@seatd/protocol/pipe-interfaces.types";
import { adapterContract, holdTogether } from "../pipe-adapter.contract.ts";
import { framed } from "../pipe-lines.policy.ts";
import { session, told } from "./_agy-session.ts";
import { agyAdapter } from "./agy-adapter.service.ts";

/* What the adapter makes of the bridge's record, and what of an action it lets through to the bridge. */

const WINDOW = 1000;
const BILLED = 40;
const TOOL_INPUT: Fields = { command: "ls" };
const PROMPT: Fields = { prompt: "card-1", native: "7", turn: "t1" };

function opened(turn: string, opener: string | null): string {
  return told("turn", "opened", { turn, opener });
}
function ended(turn: string, opener: string | null, more: Fields = {}): string {
  const reply = { text: "done", evidence: "protocol" };
  return told("turn", "ended", { turn, opener, outcome: "succeeded", reply, ...more });
}
function used(turn: string, more: Fields = {}): string {
  const tokens = { input: 30, output: 10, cacheRead: 0, cacheWritten: 0 };
  const rest = { model: "gem", window: WINDOW, tokens, billed: BILLED, durationMs: 5, ...more };
  return told("used", "turn", { turn, ...rest });
}
function input(status: string, id: string, turn?: string): string {
  return told("input", status, { input: id, ...(turn !== undefined && { turn, evidence: "read" }) });
}
const ASKED = told("prompt", "opened", {
  ...PROMPT,
  ask: "permission",
  call: "c1",
  tool: "Bash",
  title: "List",
  input: TOOL_INPUT,
});
const CALLED = told("tool", "started", { call: "c1", turn: "t1", tool: "Bash", input: TOOL_INPUT });

adapterContract("agy", {
  open: () => agyAdapter("owner"),
  action: { generation: 1, id: "u1", actor: "owner", name: "input", payload: { text: "hi" } },
  input: framed({ action: "u1", name: "input", payload: { text: "hi" } }),
  output: [
    input("admitted", "u1"),
    input("dispatched", "u1"),
    told("settings", "session", { settings: { model: "gem", mode: "default" } }),
    opened("t1", "u1"),
    input("entered", "u1", "t1"),
    told("compaction", "started"),
    told("compaction", "finished", { tokensBefore: 90 }),
    told("said", "thinking", { turn: "t1", text: "hm" }),
    CALLED,
    ASKED,
    told("prompt", "settled", { ...PROMPT, outcome: "allowed" }),
    told("tool", "ended", { call: "c1", turn: "t1", outcome: "ok", output: "a" }),
    told("task", "started", { task: "k1", work: "local_bash", title: "Build", turn: "t1" }),
    told("task", "ended", { task: "k1", outcome: "completed" }),
    told("said", "text", { turn: "t1", text: "done" }),
    ended("t1", "u1"),
    used("t1", { context: 90 }),
  ].join(""),
  names: [
    "input",
    "input",
    "settings",
    "turnOpened",
    "input",
    "compaction",
    "compaction",
    "said",
    "toolStarted",
    "promptOpened",
    "promptSettled",
    "toolEnded",
    "taskStarted",
    "taskEnded",
    "said",
    "usage",
    "usage",
    "usage",
    "turnEnded",
  ],
});

test("only the first answer that names the open card reaches agy, with the input the card showed", async () => {
  const agy = await session();
  await agy.hears(opened("t1", null), CALLED, ASKED);
  const right = { ...agy.card, decision: "allow" };
  const wrong: readonly Fields[] = [
    { ...right, prompt: "1:prompt:card-2" },
    { ...right, native: "8" },
    { ...right, call: "c2" },
    { ...right, callFingerprint: "another input" },
    { ...right, decision: "maybe" },
  ];
  for (const payload of wrong) {
    expect(await agy.act("permission", payload)).toMatchObject({ outcome: "refused", input: [] });
  }
  expect((await agy.act("question", { ...right, answers: {} })).outcome).toBe("refused");
  expect((await agy.act("permission", right, "x", "guest")).outcome).toBe("refused");
  const answer = await agy.act("permission", right, "yes");
  const payload = { prompt: "card-1", call: "c1", input: TOOL_INPUT, decision: "allow" };
  expect(answer.input).toEqual([framed({ action: "yes", name: "permission", payload })]);
  // The same action again, and another answer to a card that has one.
  expect((await agy.act("permission", right, "yes")).outcome).toBe("refused");
  expect((await agy.act("permission", { ...right, decision: "deny" })).outcome).toBe("refused");
  await agy.hears(told("prompt", "settled", { ...PROMPT, outcome: "allowed" }));
  expect((await agy.act("permission", right)).outcome).toBe("refused");
});

test("a question is declined without answers, and then nobody answered it", async () => {
  const agy = await session();
  await agy.hears(opened("t1", null), CALLED, ASKED.replace('"ask":"permission"', '"ask":"question"'));
  expect((await agy.act("question", agy.card)).outcome).toBe("refused");
  const answer = await agy.act("question", { ...agy.card, decision: "deny" }, "no");
  const payload = { prompt: "card-1", call: "c1", input: TOOL_INPUT, decision: "deny", answers: {} };
  expect(answer.input).toEqual([framed({ action: "no", name: "question", payload })]);
});

test("a successful seal needs its own opener to have entered, not an earlier turn's or a steer's read", async () => {
  const agy = await session();
  await agy.hears(
    input("admitted", "u1"),
    input("dispatched", "u1"),
    opened("t1", "u1"),
    input("entered", "u1", "t1"),
    ended("t1", "u1"),
    used("t1"),
    input("admitted", "u2"),
    input("dispatched", "u2"),
    opened("t2", "u2"),
    input("entered", "u1", "t1"),
    input("admitted", "u3"),
    input("dispatched", "u3", "t2"),
    input("absorbed", "u3", "t2"),
    told("input", "uncertain", { input: "u2", turn: "t2" }),
    ended("t2", "u2"),
    used("t2"),
  );
  expect(agy.facts.filter((fact) => fact.name === "turnEnded").map((fact) => fact.payload)).toMatchObject([
    { opener: "u1", status: "succeeded", reply: "done" },
    { opener: "u2", status: "incomplete", reply: null, contributors: ["u3"], unconfirmed: ["u2"] },
  ]);
  holdTogether(agy.adapter, agy.facts);
});

test("a setting is in force only once the bridge says so", async () => {
  const agy = await session();
  expect((await agy.act("set_model", { model: "gem" }, "m")).input).toEqual([
    framed({ action: "m", name: "set_model", payload: { value: "gem" } }),
  ]);
  await agy.act("set_mode", { value: "plan" }, "p");
  expect((await agy.act("set_effort", {})).reason).toBe("missing effort");
  expect(agy.facts).toEqual([]);
  await agy.hears(
    framed({ kind: "answer", action: "p", status: "refused", detail: "agy did not take it" }),
    framed({ kind: "answer", action: "m", status: "done" }),
    framed({ kind: "answer", action: "m", status: "done" }),
  );
  expect(agy.lines("status", "action", "detail")).toEqual([
    "session failed p agy did not take it",
    "session ready m",
  ]);
});

test("a turn ends once what it used is told, and the next turn owes nothing to it", async () => {
  const agy = await session();
  await agy.hears(opened("t1", null), ended("t1", null));
  expect(agy.lines()).toEqual(["turnOpened"]);
  // A turn that has ended cannot be stopped, though its end is still to be told.
  expect((await agy.act("interrupt", { turn: "1:t1" })).outcome).toBe("refused");
  await agy.hears(opened("t2", null), used("t1", { error: "too late to say" }));
  expect((await agy.act("interrupt", { turn: "1:t2" })).outcome).toBe("accepted");
  await agy.hears(ended("t2", null, { outcome: "failed", reply: undefined }), used("t2", { error: "broke" }));
  expect(agy.lines("turn", "scope", "status", "detail").filter((line) => !line.includes("time"))).toEqual([
    "turnOpened 1:t1",
    "turnEnded 1:t1 succeeded",
    "turnOpened 1:t2",
    "usage 1:t1",
    "usage 1:t1",
    "usage 1:t2",
    "usage 1:t2",
    "turnEnded 1:t2 failed broke",
  ]);
  holdTogether(agy.adapter, agy.facts);
});

test("what is still open when the bridge goes ends with it, and nothing it says later counts", async () => {
  const agy = await session();
  await agy.hears(
    input("admitted", "u1"),
    input("dispatched", "u1"),
    opened("t1", "u1"),
    told("task", "started", { task: "k1", work: "local_agent", title: "Look around", turn: "t1" }),
    CALLED,
    ASKED,
    told("said", "text", { turn: "t1", text: "so far" }),
    input("admitted", "u2"),
  );
  const retired = await agy.adapter.driver.replace(2);
  const before = agy.facts.splice(0, agy.facts.length, ...retired.facts);
  expect(agy.lines("input", "status", "result", "outcome", "detail")).toEqual([
    "promptSettled lost",
    "toolEnded lost",
    "taskEnded lost",
    "input u1 uncertain",
    "input u2 dropped",
    "turnEnded replaced so far",
  ]);
  holdTogether(agy.adapter, [...before, ...retired.facts]);
  expect((await agy.hears(ended("t1", "u1"))).facts).toEqual([]);
});

test("a line that is no fact costs that line alone, and is said", async () => {
  const agy = await session();
  const { unread } = await agy.hears(
    opened("t1", null),
    told("future", "seen"),
    told("said", "text", {}),
    CALLED,
  );
  expect(unread).toContain("could not be read");
  expect(agy.lines()).toEqual(["turnOpened", "toolStarted"]);
});

test("a message dropped while what the turn used is still read costs that turn nothing", async () => {
  const agy = await session();
  await agy.hears(
    input("admitted", "u2"),
    opened("t1", null),
    ended("t1", null, { outcome: "failed", reply: undefined }),
    input("dropped", "u2"),
    used("t1", { error: "the model is down" }),
  );
  expect(agy.lines("input", "status", "detail").at(-1)).toBe("turnEnded failed the model is down");
  expect(agy.lines("input", "status")).toContain("input u2 dropped");
  holdTogether(agy.adapter, agy.facts);
});

test("a turn whose end could not be read ends as lost when the next one opens, and takes none of its words", async () => {
  const agy = await session();
  const { unread } = await agy.hears(
    opened("t1", null),
    told("said", "text", { turn: "t1", text: "one" }),
    '{"kind":"turn","status":"ended"\n',
    told("said", "text", { turn: "t2", text: "two" }),
    ended("t2", null),
    opened("t3", null),
    told("said", "text", { turn: "t3", text: "three" }),
    ended("t3", null),
    used("t3"),
  );
  expect(unread).toContain("no record");
  expect(agy.lines("turn", "text", "status").filter((line) => !line.startsWith("usage"))).toEqual([
    "turnOpened 1:t1",
    "said 1:t1 one",
    "turnEnded 1:t1 lost",
    "turnOpened 1:t3",
    "said 1:t3 three",
    "turnEnded 1:t3 succeeded",
  ]);
  holdTogether(agy.adapter, agy.facts);
});

test("an end told again, or of a turn before, does not let go of the end that waits for what its turn used", async () => {
  const agy = await session();
  const failed = { outcome: "failed", reply: undefined };
  await agy.hears(
    opened("t1", null),
    ended("t1", null),
    used("t1"),
    opened("t2", null),
    ended("t2", null, failed),
  );
  const { facts } = await agy.hears(ended("t1", null), ended("t2", null));
  expect(facts).toEqual([]);
  await agy.hears(used("t2", { error: "the model is down" }));
  expect(agy.lines("turn", "status", "detail").at(-1)).toBe("turnEnded 1:t2 failed the model is down");
});
