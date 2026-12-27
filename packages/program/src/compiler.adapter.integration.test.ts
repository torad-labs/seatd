import { expect, test } from "bun:test";
import { buildProgram, buildSource } from "./compiler.adapter.ts";
import { type CheckObjective, compileProgram, type Source, verifyReactions } from "./reactions.policy.ts";

async function withTree<T>(
  files: Readonly<Record<string, string>>,
  run: (directory: string) => Promise<T>,
): Promise<T> {
  const made = Bun.spawnSync(["mktemp", "-d", "/tmp/seatd-workflow.XXXXXXXX"]);
  if (!made.success) {
    throw new Error(made.stderr.toString());
  }
  const directory = made.stdout.toString().trim();
  using _fixture = {
    [Symbol.dispose](): void {
      const removed = Bun.spawnSync(["rm", "-rf", "--", directory]);
      if (!removed.success) {
        throw new Error(removed.stderr.toString());
      }
    },
  };
  await Promise.all(Object.entries(files).map(([name, text]) => Bun.write(`${directory}/${name}`, text)));
  return await run(directory);
}

const PROGRAM = `import { on, program } from "@seatd/workflow";
export default program({
  name: "proofs", initial: {}, reducers: [],
  rules: [
    on({ id: "open", when: "program.started" }, ({ request }) => request("draft", {})),
    on({ id: "check", when: "written" }, ({ request }) => request("inspect", {})),
    on({ id: "close", when: "accepted" }, ({ stop }) => stop("success")),
  ],
});`;

test("a standalone SDK build pins the host route without changing the declared request", async () => {
  const raw = await withTree({ "plan.ts": PROGRAM }, (tree) => buildSource(`${tree}/plan.ts`));
  const source: Source = JSON.parse(JSON.stringify(raw));
  const objective: CheckObjective = {
    action: "draft",
    timeoutMs: 100,
    contract: {
      scope: "proof",
      proof: "accepted",
      limit: 2,
      effects: {
        draft: { input: {}, outcomes: { written: {} } },
        local: { input: {}, outcomes: { written: {} } },
        inspect: { input: {}, outcomes: { accepted: {} } },
      },
    },
    routes: [{ action: "draft", redirect: "local" }],
  };
  const plan = compileProgram(source, objective);
  const restored = verifyReactions(JSON.parse(JSON.stringify(plan)), plan.objective);
  expect(restored).toEqual(plan);
  expect(restored).toMatchObject({
    version: 2,
    bank: { "program.started": { intent: { action: "draft" } } },
    objective: { routes: objective.routes },
  });
  expect(() => verifyReactions({ ...plan, version: 5 }, objective)).toThrow("rebuild");
});

test("buildProgram compiles unified v2 source with capabilities, cluster, and expr directly", async () => {
  const entry = `
    import { on, program, reduce, spec } from "@seatd/workflow";
    import { cap } from "@seatd/workflow/capabilities";
    import { cluster } from "@seatd/workflow/cluster";
    import { expr } from "@seatd/workflow/expr";
    const group = cluster("desk", {
      caps: [cap.service("checker", { mode: "shared-service", revision: "1", capacity: 1, queue: 2, actions: ["verify"] })],
      wires: [],
      budget: { maxActions: 2, timeoutMs: 1000 },
    });
    export default program({
      name: "unified",
      caps: group.caps,
      clusters: [group.spec],
      specs: [spec("gate", {
        observes: ["program.started", "verified"],
        state: {},
        initial: "idle",
        successStates: ["passed"],
        states: {
          idle: { kind: "cold", on: { "program.started": "checking" } },
          checking: { kind: "hot", on: { verified: [{ to: "passed", guard: expr.eq(expr.event("ok"), expr.lit(true)) }, { to: "failed" }] } },
          passed: { kind: "cold" },
          failed: { kind: "cold" },
        },
      })],
      initial: { target: "" },
      reducers: [reduce({ id: "load", when: "program.started" }, { target: "subject" })],
      rules: [
        on({ id: "open", when: "program.started" }, ({ request }) => request("verify", { target: "target" })),
        on({ id: "close", when: "verified" }, ({ match, stop }) => match([
          { guard: expr.eq(expr.event("ok"), expr.lit(true)), intent: stop("success") },
          { intent: stop("failure") },
        ])),
      ],
    });`;
  const objective: CheckObjective = {
    action: "verify",
    timeoutMs: 1000,
    caps: [
      {
        id: "checker",
        kind: "service",
        mode: "shared-service",
        revision: "1",
        capacity: 1,
        queue: 2,
        actions: ["verify"],
      },
    ],
    contract: {
      scope: "desk",
      limit: 2,
      proof: "verified",
      effects: {
        verify: { input: { target: "string" }, outcomes: { verified: { ok: "boolean" } } },
      },
    },
  };
  const plan = await withTree({ "plan.ts": entry }, (tree) => buildProgram(`${tree}/plan.ts`, objective));
  expect(plan).toMatchObject({ version: 2, name: "unified" });
  expect(verifyReactions(JSON.parse(JSON.stringify(plan)), plan.objective)).toEqual(plan);
});

const LIBRARY = {
  name: "@local/tiles",
  abi: 1,
  source: `export { program, on } from "@seatd/workflow";
    export { program as programV2 } from "@seatd/workflow/program";
    export { fragment } from "@seatd/workflow/fragments";
    export { cap } from "@seatd/workflow/capabilities";
    export { cluster } from "@seatd/workflow/cluster";
    export { expr } from "@seatd/workflow/expr";`,
} as const;

test("a supplied library shares all embedded v2 APIs without a package installation", async () => {
  const entry = `import { program } from "@seatd/workflow";
    import { program as programV2 } from "@seatd/workflow/program";
    import { fragment } from "@seatd/workflow/fragments";
    import { cap } from "@seatd/workflow/capabilities";
    import { cluster } from "@seatd/workflow/cluster";
    import { expr } from "@seatd/workflow/expr";
    import * as api from "@local/tiles";
    export default program === api.program && programV2 === api.programV2 && fragment === api.fragment && cap === api.cap && cluster === api.cluster && expr === api.expr;`;
  await withTree({ "flow.ts": entry }, async (tree) => {
    const path = `${tree}/flow.ts`;
    expect(await buildSource(path, [LIBRARY])).toBe(true);
    await expect(buildSource(path)).rejects.toThrow("@local/tiles");
  });
});

test("a supplied bundle keeps its own callback implementations", async () => {
  const library = {
    ...LIBRARY,
    source: `function on(signature, handler) { return handler({ value: signature.id }); }
 export const result = on({id:"bundled"}, ({ value }) => {
   if (value !== undefined) { return value; }
   return "empty";
 });`,
  };
  const entry = 'import { result } from "@local/tiles"; export default result;';
  const result = await withTree({ "flow.ts": entry }, (tree) => buildSource(`${tree}/flow.ts`, [library]));
  expect(result).toBe("bundled");
});

test("supplied modules can construct rules through a re-exported SDK alias", async () => {
  const library = {
    ...LIBRARY,
    source: `import { on as make } from "@seatd/program/program";
      export { make as on };
      export function finish(label) {
        return make({ id: "finish", when: "closed" }, ({ stop: end }) => {
          if (label !== undefined) { return end(label); }
          return end("failure");
        });
      }`,
  };
  const entry = 'import { finish } from "@local/tiles"; export default finish("success");';
  const result = await withTree({ "flow.ts": entry }, (tree) => buildSource(`${tree}/flow.ts`, [library]));
  expect(result).toEqual({
    id: "finish",
    when: "closed",
    intent: { kind: "stop", disposition: "success" },
  });
});

test("module names, ABI and transitive imports are checked before construction", async () => {
  const entry = 'import "@local/tiles"; export default true;';
  await withTree({ "flow.ts": entry, "other.ts": "export default true;" }, async (tree) => {
    const path = `${tree}/flow.ts`;
    const newer: typeof LIBRARY = JSON.parse(JSON.stringify({ ...LIBRARY, abi: 2 }));
    await expect(buildSource(path, [newer])).rejects.toThrow("ABI");
    await expect(buildSource(path, [LIBRARY, LIBRARY])).rejects.toThrow("Duplicate");
    for (const name of [
      "@seatd/workflow",
      "@seatd/workflow/program",
      "@seatd/workflow/fragments",
      "@seatd/workflow/capabilities",
      "@seatd/workflow/cluster",
      "@seatd/workflow/expr",
    ]) {
      await expect(buildSource(path, [{ ...LIBRARY, name }])).rejects.toThrow("Reserved");
    }
    const load = (source: string): Promise<unknown> => buildSource(path, [{ ...LIBRARY, source }]);
    await expect(load('import "unlisted";')).rejects.toThrow("unlisted");
    await expect(load('import "../../other.ts";')).rejects.toThrow("other.ts");
    await expect(load('await import("@seatd/workflow");')).rejects.toThrow("static imports");
  });
});
