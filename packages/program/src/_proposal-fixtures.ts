const CHILD_TS = `import { cap, on, program, stop } from "@seatd/program";
const worker = cap.program("worker", {
  cmd: ["/bin/echo"],
  cwd: "/tmp",
  io: "stdio",
  actions: {
    drill: {
      input: { focus: "string" },
      outcomes: { drilled: { stdout: "string" }, drillFailed: {} },
    },
  },
});
export default program({
  name: "drill-child",
  caps: [worker],
  limit: 2,
  timeoutMs: 10_000,
  initial: { era: 1, focus: "baseline" },
  rules: [
    on({ id: "run-drill", when: "program.started", reads: ["focus"], requests: [worker.actions.drill] }, (_, ctx) =>
      worker.actions.drill({ focus: ctx.state.focus }),
    ),
    on({ id: "drill-ok", when: "drilled", stops: ["success"] }, () => stop("success")),
    on({ id: "drill-err", when: "drillFailed", stops: ["failure"] }, () => stop("failure")),
  ],
});`;

const PARENT_TS = `import { attach, cap, instantiate, on, port, program, reduce, stop, tsProposal } from "@seatd/program";
import drillChild from "./child.ts";
const gate = cap.program("gate", {
  cmd: ["/bin/echo"],
  cwd: "/tmp",
  io: "jsonl",
  actions: {
    probe: {
      input: { era: "number" },
      outcomes: { clean: { tsPath: "string" }, transientErr: { reason: "string" } },
      retry: { maxAttempts: 3, backoffMs: 100, multiplier: 2, retryOutcomes: ["transientErr"] },
    },
  },
});
const loops = cap.subprogram("loops", { cwd: "/tmp", actions: ["run"] });
const cleanPort = port<{ tsPath: string }>("clean", { tsPath: "string" });
const initial = { era: 2, nextTs: "", summaryJson: "", inlineJson: "{\\"name\\":\\"str-child\\"}" };
export default program({
  name: "proposal-parent",
  caps: [gate, loops],
  effects: {
    evolveBranch: {
      input: { proposal: "string" },
      outcomes: { branchDone: { child: "string" }, branchRefused: { reason: "string" } },
    },
  },
  limit: 8,
  timeoutMs: 60_000,
  initial,
  reducers: [
    reduce<{ tsPath: string }, typeof initial>(cleanPort, (state, event) => ({
      nextTs: event.tsPath,
      summaryJson: JSON.stringify({ era: state.era, path: event.tsPath }),
    })),
  ],
  rules: [
    on<unknown, typeof initial>(
      { id: "start-gate", when: "program.started", reads: ["era"], requests: [gate.actions.probe] },
      (_, ctx) => gate.actions.probe({ era: ctx.state.era }),
    ),
    on({ id: "on-transient-exhausted", when: "transientErr", stops: ["failure"] }, () => stop("failure")),
    on<{ tsPath: string }, typeof initial>(
      { id: "run-typed-subprogram", when: cleanPort, reads: ["era"], requests: [loops.actions.run] },
      (_, ctx) =>
        loops.actions.run({
          subRunId: "sub-1",
          subject: "s1",
          proposal: instantiate(drillChild, { era: ctx.state.era, focus: "turn-commit" }),
          batch: "",
        }),
    ),
    on<unknown, typeof initial>(
      { id: "attach-ts-child", when: "subprogramCompleted", reads: ["era", "nextTs"], attaches: ["evolveBranch"] },
      (_, ctx) =>
        attach("evolveBranch", {
          proposal: tsProposal(ctx.state.nextTs, { initial: { era: ctx.state.era } }),
        }),
    ),
    on<unknown, typeof initial>(
      { id: "sub-fail", when: "subprogramFailed", reads: ["era", "inlineJson"], attaches: ["evolveBranch"] },
      (_, ctx) =>
        attach("evolveBranch", {
          proposal:
            ctx.state.era > 1
              ? instantiate({ name: "inline-obj-child", initial: { focus: "inline" } }, { era: ctx.state.era })
              : instantiate(ctx.state.inlineJson, { era: ctx.state.era }),
        }),
    ),
    on({ id: "branch-ok", when: "branchDone", stops: ["success"] }, () => stop("success")),
    on({ id: "branch-no", when: "branchRefused", stops: ["failure"] }, () => stop("failure")),
  ],
});`;

const BINDINGS_HELPER_TS = `export const setting = (name: string, fallback: string): string => {
  const value = process.env[name] ?? fallback;
  if (value.trim().length === 0) {
    throw new Error(\`Missing setting \${name}\`);
  }
  return value;
};
export function echoArgv(name: string): string[] {
  return ["/bin/echo", setting(name, "default-focus")];
}`;

const HELPER_CHILD_TS = `import { cap, on, program, stop } from "@seatd/program";
import { echoArgv } from "./bindings.ts";
const worker = cap.program("worker", {
  cmd: echoArgv("SEATD_TEST_HELPER_FOCUS"),
  cwd: "/tmp",
  io: "stdio",
  actions: {
    drill: {
      input: { focus: "string" },
      outcomes: { drilled: { stdout: "string" }, drillFailed: {} },
    },
  },
});
export default program({
  name: "helper-drill-child",
  caps: [worker],
  limit: 2,
  timeoutMs: 10_000,
  initial: { era: 1, focus: "baseline" },
  rules: [
    on({ id: "run-drill", when: "program.started", reads: ["focus"], requests: [worker.actions.drill] }, (_, ctx) =>
      worker.actions.drill({ focus: ctx.state.focus }),
    ),
    on({ id: "drill-ok", when: "drilled", stops: ["success"] }, () => stop("success")),
    on({ id: "drill-err", when: "drillFailed", stops: ["failure"] }, () => stop("failure")),
  ],
});`;

const BAD_MUTABLE_TS = `import { cap, instantiate, on, program, stop } from "@seatd/program";
let mutableChild = { name: "bad" };
const loops = cap.subprogram("loops", { cwd: "/tmp", actions: ["run"] });
export default program({
  name: "bad",
  caps: [loops],
  limit: 2,
  timeoutMs: 10_000,
  initial: { era: 1 },
  rules: [
    on({ id: "go", when: "program.started", reads: ["era"], requests: [loops.actions.run] }, (_, ctx) =>
      loops.actions.run({ subRunId: "s", subject: "x", proposal: instantiate(mutableChild, { era: ctx.state.era }), batch: "" }),
    ),
    on({ id: "ok", when: "subprogramCompleted", stops: ["success"] }, () => stop("success")),
    on({ id: "no", when: "subprogramFailed", stops: ["failure"] }, () => stop("failure")),
  ],
});`;

const BAD_MUTATED_OBJ_TS = `import { cap, instantiate, on, program, stop } from "@seatd/program";
const mutatedChild = { name: "a" };
mutatedChild.name = "b";
const loops = cap.subprogram("loops", { cwd: "/tmp", actions: ["run"] });
export default program({
  name: "bad-mutated",
  caps: [loops],
  limit: 2,
  timeoutMs: 10_000,
  initial: { era: 1 },
  rules: [
    on({ id: "go", when: "program.started", reads: ["era"], requests: [loops.actions.run] }, (_, ctx) =>
      loops.actions.run({ subRunId: "s", subject: "x", proposal: instantiate(mutatedChild, { era: ctx.state.era }), batch: "" }),
    ),
    on({ id: "ok", when: "subprogramCompleted", stops: ["success"] }, () => stop("success")),
    on({ id: "no", when: "subprogramFailed", stops: ["failure"] }, () => stop("failure")),
  ],
});`;

const BAD_CYCLIC_TS = `import { cap, instantiate, on, program, stop } from "@seatd/program";
const firstAlias: unknown = secondAlias;
const secondAlias: unknown = firstAlias;
const loops = cap.subprogram("loops", { cwd: "/tmp", actions: ["run"] });
export default program({
  name: "bad-cyclic",
  caps: [loops],
  limit: 2,
  timeoutMs: 10_000,
  initial: { era: 1 },
  rules: [
    on({ id: "go", when: "program.started", reads: ["era"], requests: [loops.actions.run] }, (_, ctx) =>
      loops.actions.run({ subRunId: "s", subject: "x", proposal: instantiate(firstAlias, { era: ctx.state.era }), batch: "" }),
    ),
    on({ id: "ok", when: "subprogramCompleted", stops: ["success"] }, () => stop("success")),
    on({ id: "no", when: "subprogramFailed", stops: ["failure"] }, () => stop("failure")),
  ],
});`;

const BAD_CALL_TEMPLATE_TS = `import { cap, instantiate, on, program, stop } from "@seatd/program";
function makeChild(): { name: string } {
  return { name: "dynamic" };
}
const loops = cap.subprogram("loops", { cwd: "/tmp", actions: ["run"] });
export default program({
  name: "bad-call",
  caps: [loops],
  limit: 2,
  timeoutMs: 10_000,
  initial: { era: 1 },
  rules: [
    on({ id: "go", when: "program.started", reads: ["era"], requests: [loops.actions.run] }, (_, ctx) =>
      loops.actions.run({ subRunId: "s", subject: "x", proposal: instantiate(makeChild(), { era: ctx.state.era }), batch: "" }),
    ),
    on({ id: "ok", when: "subprogramCompleted", stops: ["success"] }, () => stop("success")),
    on({ id: "no", when: "subprogramFailed", stops: ["failure"] }, () => stop("failure")),
  ],
});`;

export {
  BAD_CALL_TEMPLATE_TS,
  BAD_CYCLIC_TS,
  BAD_MUTABLE_TS,
  BAD_MUTATED_OBJ_TS,
  BINDINGS_HELPER_TS,
  CHILD_TS,
  HELPER_CHILD_TS,
  PARENT_TS,
};
