import { expect, test } from "bun:test";
import type { AdapterFact } from "@seatd/protocol/pipe-interfaces.types";
import { claudeStreamAdapter } from "./claude-stream-adapter.service.ts";
import { observe } from "./pipe-adapter.contract.ts";
import type { PipeAdapter } from "./pipe-adapter.port.ts";

/* What a session says of itself and of the work beside its turns, as Claude Code and the agy and Codex bridges say it. */

const TOKENS = 9;

type Wire = Readonly<Record<string, unknown>>;

async function reading(): Promise<PipeAdapter> {
  const adapter = claudeStreamAdapter("owner");
  await adapter.driver.initialize(1);
  return adapter;
}

function lines(...frames: readonly Wire[]): string {
  return frames.map((frame) => `${JSON.stringify(frame)}\n`).join("");
}

function system(subtype: string, fields: Wire = {}): Wire {
  return { type: "system", subtype, ...fields };
}

function calling(name: string, input: Wire): Wire {
  return { type: "assistant", message: { content: [{ type: "tool_use", id: name, name, input }] } };
}

function task(subtype: string, fields: Wire): Wire {
  return system(subtype, { ...Object.fromEntries([["task_id", "t"]]), ...fields });
}

function kind(type: string): Wire {
  return Object.fromEntries([["task_type", type]]);
}

function payloadsOf(facts: readonly AdapterFact[], name: string): readonly unknown[] {
  return facts.filter((fact) => fact.name === name).map((fact) => fact.payload);
}

test("a plan is told once for each change, by whatever a program keeps it with", async () => {
  const adapter = await reading();
  const steps = [{ title: "Look", status: "done" }, { title: "Fix" }];
  const facts = await observe(
    adapter,
    lines(
      calling("TodoWrite", { todos: [{ content: "Look", status: "in_progress" }] }),
      calling("update_steps", { steps }),
      calling("update_steps", { steps }),
      {
        ...system("informational"),
        ...Object.fromEntries([["seatd_plan", [{ step: "Ship", status: "x" }]]]),
      },
    ),
  );
  expect(payloadsOf(facts, "plan")).toEqual([
    { turn: "1:turn:1", steps: [{ title: "Look", status: "in_progress" }] },
    {
      turn: "1:turn:1",
      steps: [
        { title: "Look", status: "completed" },
        { title: "Fix", status: "pending" },
      ],
    },
    { turn: "1:turn:1", steps: [{ title: "Ship", status: "pending" }] },
  ]);
});

test("a model or a mode is told when it changes, and who said so", async () => {
  const adapter = await reading();
  const init = system("init", { model: "opus", permissionMode: "default" });
  const said = Object.fromEntries([["seatd_settings", { model: "opus", mode: "plan" }]]);
  const facts = await observe(
    adapter,
    lines(init, init, system("status", { permissionMode: "plan" }), { ...system("informational"), ...said }),
  );
  expect(payloadsOf(facts, "settings")).toEqual([
    { from: "session", model: "opus", mode: "default" },
    { from: "session", mode: "plan" },
    { from: "program", model: "opus", mode: "plan" },
  ]);
});

test("a compaction is told from its start to its end, or as abandoned with its turn", async () => {
  const adapter = await reading();
  const compacting = system("status", { status: "compacting" });
  const boundary = system("compact_boundary", {
    ...Object.fromEntries([
      [
        "compact_metadata",
        Object.fromEntries([
          ["trigger", "auto"],
          ["pre_tokens", TOKENS],
        ]),
      ],
    ]),
  });
  const hello = { type: "assistant", message: { content: [{ type: "text", text: "hello" }] } };
  const facts = await observe(
    adapter,
    lines(compacting, compacting, boundary, hello, compacting, {
      type: "result",
      subtype: "success",
      result: "",
    }),
  );
  const told = facts.filter((fact) => fact.name === "compaction");
  expect(told.map((fact) => fact.payload)).toMatchObject([
    { status: "started" },
    { status: "finished", trigger: "auto", tokensBefore: TOKENS },
    { status: "started" },
    { status: "abandoned" },
  ]);
  expect(told[1]?.parents).toEqual([told[0]?.id ?? ""]);
});

test("task kind is preserved and a refused stop can be retried against the program's own task id", async () => {
  const adapter = await reading();
  const workflow = task("task_started", {
    ...kind("local_workflow"),
    description: "Sleep check",
    ...Object.fromEntries([["task_id", "workflow"]]),
  });
  const facts = await observe(adapter, lines(task("task_started", kind("local_bash")), workflow));
  const [started] = facts;
  expect(payloadsOf(facts, "taskStarted")).toMatchObject([
    { kind: "background" },
    { kind: "workflow", title: "Sleep check" },
  ]);
  const payload = { task: started?.payload.task };
  const stop = { generation: 1, id: "s", actor: "owner", name: "stop_task", payload };
  const missing = await adapter.driver.act({ ...stop, id: "none", payload: { task: "1:task:other" } });
  expect(missing.outcome).toBe("refused");
  const asked = await adapter.driver.act(stop);
  expect(JSON.parse(asked.input[0] ?? "")).toEqual({
    type: "control_request",
    ...Object.fromEntries([["request_id", "s"]]),
    request: { subtype: "stop_task", ...Object.fromEntries([["task_id", "t"]]) },
  });
  const answer = { subtype: "error", error: "still running", ...Object.fromEntries([["request_id", "s"]]) };
  const refused = await observe(adapter, lines({ type: "control_response", response: answer }));
  expect(payloadsOf(refused, "taskStopRefused")).toEqual([
    { ...payload, action: "s", detail: "still running" },
  ]);
  expect((await adapter.driver.act({ ...stop, id: "again" })).outcome).toBe("accepted");
  const ended = await observe(adapter, lines(task("task_notification", { status: "stopped" })));
  expect(payloadsOf(ended, "taskEnded")).toEqual([{ ...payload, status: "stopped" }]);
});
