import { cap } from "@seatd/program/capabilities";
import { on, program, spec } from "@seatd/program/program";
import { compileProgram, type Endpoint } from "@seatd/program/reactions";
import { verifiedPlan } from "../adapters/sqlite/_verified-plan.ts";
import type { reactions } from "../adapters/sqlite/reactions.sqlite.ts";
import type { Binding } from "./reactions.types.ts";

const run = "cleanup-restart";
const cleanupMs = 1000;
const binding: Binding = {
  launch: "worker",
  realm: { run, id: "term", revision: 1 },
  child: "terminal",
  generation: 1,
};

function terminal(cwd: string): Endpoint {
  return {
    template: { id: "term", cwd, workspace: "shared", argv: ["tool"], adapter: "terminal" },
    catalog: { adapter: "terminal", revision: "1" },
    actions: ["readScreen", "close"],
    cleanupMs,
  };
}

function cancelWithCleanup(journal: ReturnType<typeof reactions>, cwd: string): void {
  const term = cap.endpoint("term", { kind: "terminal", mode: "partitioned", endpoint: terminal(cwd) });
  const source = program({
    name: "cleanup",
    caps: [term],
    initial: {},
    reducers: [],
    rules: [
      on({ id: "open", when: "program.started" }, ({ request, onExit }) =>
        request("term.readScreen", {}, { onExit: [onExit("term.close", { cap: "term" })] }),
      ),
      on({ id: "done", when: "terminal.ok" }, ({ stop }) => stop("success")),
    ],
  });
  const draft = compileProgram(source, {
    action: "term.readScreen",
    timeoutMs: cleanupMs,
    caps: [term],
    contract: spec({
      scope: "cleanup",
      limit: 2,
      proof: "terminal.ok",
      effects: { "term.readScreen": { input: {}, outcomes: { "terminal.ok": {} } } },
    }),
  });
  const plan = verifiedPlan(draft);
  journal.admit(
    {
      run,
      principal: "host",
      launchKey: binding.launch,
      binding,
      input: "record",
      version: 1,
      plan,
      objective: plan.objective,
    },
    0,
  );
  journal.commit(run, 0, { at: 1, input: { kind: "reduce" } });
  journal.commit(run, 1, { at: 1, input: { kind: "invalidate", reason: "cancelled", version: 1 } });
}

export { binding, cancelWithCleanup, run, terminal };
