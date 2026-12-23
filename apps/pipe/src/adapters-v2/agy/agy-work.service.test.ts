import { expect, test } from "bun:test";
import { isCatalogFact } from "@seatd/protocol/pipe-interfaces-catalog";
import { holdTogether } from "../pipe-adapter.contract.ts";
import { framed } from "../pipe-lines.policy.ts";
import { session, told } from "./_agy-session.ts";

/* What the adapter tells of a session beside its turns: the tasks it is asked to stop, and what it says of itself. */

test("a selected adapter cannot use the owning Desktop's recovery or held-prompt controls", async () => {
  const agy = await session();
  expect((await agy.act("stop_carried_task", { task: "k1" })).outcome).toBe("refused");
  expect((await agy.act("interrupt_session", {})).outcome).toBe("refused");
});

test("a stop goes to the one task it names, and only a refusal is told of it", async () => {
  const agy = await session();
  const task = told("task", "started", { task: "k1", work: "local_bash", title: "Build" });
  await agy.hears(task);
  expect((await agy.act("stop_task", { task: "k1" })).outcome).toBe("refused");
  expect((await agy.act("stop_task", { task: "1:task:k1" }, "s1")).input).toEqual([
    framed({ action: "s1", name: "stop_task", payload: { task: "k1" } }),
  ]);
  await agy.act("stop_task", { task: "1:task:k1" }, "s2");
  await agy.hears(
    framed({ kind: "answer", action: "s1", status: "refused", detail: "it has not exited yet" }),
    framed({ kind: "answer", action: "s2", status: "done" }),
    told("task", "ended", { task: "k1", outcome: "stopped" }),
  );
  expect((await agy.act("stop_task", { task: "1:task:k1" })).outcome).toBe("refused");
  expect(agy.lines("task", "action", "status", "detail")).toEqual([
    "taskStarted 1:task:k1",
    "taskStopRefused 1:task:k1 s1 it has not exited yet",
    "taskEnded 1:task:k1 stopped",
  ]);
  holdTogether(agy.adapter, agy.facts);
});

test("a carried command can end before its first listing, once, without adopting a reused call", async () => {
  const agy = await session();
  const row = { task: "carried", call: "c", work: "local_bash", isBackgrounded: true, title: "Build" };
  const stopped = framed({
    kind: "taskRow",
    ...row,
    status: "ended",
    outcome: "stopped",
    summary: "Stopped",
  });
  const next = { ...row, task: "next" };
  await agy.hears(
    stopped,
    framed({ kind: "taskRow", status: "started", ...next }),
    told("task", "started", next),
    stopped,
    framed({ kind: "taskProgress", ...row, summary: "late" }),
  );
  expect(agy.lines("task", "status")).toEqual([
    "taskRow 1:task:carried ended",
    "taskRow 1:task:next started",
    "taskStarted 1:task:next",
  ]);
  expect((await agy.act("stop_task", { task: "1:task:carried" })).outcome).toBe("refused");
  expect((await agy.act("stop_task", { task: "1:task:next" })).outcome).toBe("accepted");
});

test("a visible row never creates a stop target; progress belongs to its own row only", async () => {
  const agy = await session();
  const first = { task: "row-one", call: "c", work: "local_agent", isBackgrounded: true, title: "Look" };
  const next = { ...first, task: "row-two" };
  const progress = { ...first, summary: "Reading" };
  await agy.hears(framed({ kind: "taskRow", status: "started", ...first }));
  expect((await agy.act("stop_task", { task: "1:task:row-one" })).outcome).toBe("refused");
  await agy.hears(
    told("task", "started", first),
    framed({ kind: "taskProgress", ...progress }),
    told("task", "ended", { task: first.task, outcome: "completed" }),
    framed({ kind: "taskRow", status: "ended", ...first, outcome: "completed", summary: "Done" }),
    framed({ kind: "taskRow", status: "started", ...next }),
    told("task", "started", next),
    framed({ kind: "taskProgress", ...progress }),
    framed({ kind: "taskProgress", ...progress, task: next.task, call: "someone-else" }),
    framed({ kind: "taskProgress", ...progress, task: next.task }),
  );
  expect(agy.facts.filter(({ name }) => name === "taskProgress").map(({ payload }) => payload.task)).toEqual([
    "1:task:row-one",
    "1:task:row-two",
  ]);
  expect((await agy.act("stop_task", { task: "1:task:row-one" })).outcome).toBe("refused");
  expect((await agy.act("stop_task", { task: "1:task:row-two" })).outcome).toBe("accepted");
});

test("a plan kept with a tool is told as one that is announced", async () => {
  const agy = await session();
  const call = { call: "c1", turn: "t1", tool: "update_steps" };
  const steps = [{ title: "Look", status: "done" }];
  await agy.hears(
    told("turn", "opened", { turn: "t1", opener: null }),
    told("tool", "started", { ...call, input: { steps } }),
    told("plan", "set", { steps }),
  );
  expect(agy.facts.slice(1).map(({ name }) => name)).toEqual(["toolStarted", "plan"]);
  expect(agy.facts.at(-1)?.payload).toEqual({
    steps: [{ title: "Look", status: "completed" }],
    turn: "1:t1",
  });
});

test("a session says its settings, plan and compactions when they change, and only then", async () => {
  const agy = await session();
  const settings = { model: "gem", effort: "low" };
  const steps = [{ title: "Look", status: "pending" }];
  await agy.hears(
    told("settings", "session", { settings }),
    told("settings", "session", { settings: { ...settings, effort: "high" } }),
    told("settings", "program", { settings: { mode: "plan" } }),
    told("plan", "set", { steps }),
    told("plan", "set", { steps }),
    told("plan", "set", { steps: [] }),
    told("compaction", "over"),
    told("compaction", "started"),
    told("compaction", "over"),
    told("compaction", "finished", { tokensBefore: 90 }),
    told("compaction", "started"),
  );
  agy.facts.push(...(await agy.adapter.driver.replace(2)).facts);
  expect(agy.lines("from", "model", "effort", "mode", "status", "tokensBefore")).toEqual([
    "settings session gem low",
    "settings session high",
    "settings program plan",
    "plan",
    "plan",
    "compaction started",
    "compaction abandoned",
    "compaction finished 90",
    "compaction started",
    "compaction abandoned",
  ]);
  holdTogether(agy.adapter, agy.facts);
});

test("a compaction its turn left unfinished is that turn's, and not the next one's", async () => {
  const agy = await session();
  await agy.hears(
    told("turn", "opened", { turn: "t1", opener: null }),
    told("compaction", "started"),
    told("turn", "ended", { turn: "t1", opener: null, contributors: [], unconfirmed: [], outcome: "lost" }),
    told("generation", "bound"),
    told("turn", "opened", { turn: "t2", opener: null }),
    told("compaction", "started"),
    told("compaction", "finished", { tokensBefore: 90 }),
  );
  expect(agy.lines("status", "turn").filter((line) => line.startsWith("compaction"))).toEqual([
    "compaction started 1:t1",
    "compaction abandoned 1:t1",
    "compaction started 1:t2",
    "compaction finished 1:t2",
  ]);
});

test("tokens counted by kind with no total are told, and as no total", async () => {
  const agy = await session();
  const tokens = { input: 5000, output: 0, cacheRead: 0, cacheWritten: 0 };
  const use = { turn: "t1", model: "gem", window: 1000, durationMs: 40 };
  await agy.hears(
    told("turn", "opened", { turn: "t1", opener: null }),
    told("turn", "ended", { turn: "t1", opener: null, outcome: "succeeded", reply: { text: "Hi" } }),
    told("used", "turn", { ...use, tokens }),
  );
  const uses = agy.facts.filter(({ name }) => name === "usage").map(({ payload }) => payload);
  expect(uses.map(({ measurement, parts }) => [measurement, parts])).toEqual([["time", tokens]]);
  const reading = agy.facts.find(({ name }) => name === "usage");
  expect(reading?.payload.contextWindow).toBe(use.window);
  expect(isCatalogFact(reading, agy.adapter.catalog)).toBe(true);
  const partialToken = 1.5;
  for (const contextWindow of [-1, "1000", partialToken]) {
    const invalid = { ...reading, payload: { ...reading?.payload, contextWindow } };
    expect(isCatalogFact(invalid, agy.adapter.catalog)).toBe(false);
  }
  holdTogether(agy.adapter, agy.facts);
});

test("a setting the session holds no more is told as none, once, and can be told again", async () => {
  const agy = await session();
  const held = { model: "gem", effort: "high" };
  await agy.hears(
    told("settings", "session", { settings: { model: "gem", effort: null } }),
    told("settings", "session", { settings: held }),
    told("settings", "session", { settings: { model: "gem", effort: null } }),
    told("settings", "session", { settings: { model: "gem", effort: null } }),
    told("settings", "session", { settings: held }),
  );
  expect(agy.facts.map(({ payload }) => payload)).toEqual([
    { from: "session", model: "gem" },
    { from: "session", effort: "high" },
    { from: "session", effort: null },
    { from: "session", effort: "high" },
  ]);
});
