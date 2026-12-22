import { expect, test } from "bun:test";
import { holdTogether } from "../pipe-adapter.contract.ts";
import { framed } from "../pipe-lines.policy.ts";
import { session, told } from "./_agy-session.ts";

/* What the adapter tells of a session beside its turns: the tasks it is asked to stop, and what it says of itself. */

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
