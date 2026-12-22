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
