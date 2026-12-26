import { expect, setDefaultTimeout, test } from "bun:test";
import { LIBRARY_FILE_NAME } from "../packages/screen-engine/src/rio-screen-library.ts";
import { runToEnd, setUp, withTree } from "./_temp-tree.ts";

const BUILD_TIMEOUT_MS = 120_000;
setDefaultTimeout(BUILD_TIMEOUT_MS);

const BUILD = Bun.fileURLToPath(new URL("build.ts", import.meta.url));
const CLI = Bun.fileURLToPath(new URL("../apps/cli/src/cli/seatd-entry.ts", import.meta.url));
const SOURCE = `
import { on, program } from "@seatd/workflow";
export default program({
  name: "smoke",
  initial: { title: "smoke" },
  reducers: [],
  rules: [
    on({ id: "open", when: "program.started" }, ({ request }) => request("inspect", { title: "title" })),
    on({ id: "accept", when: "approved" }, ({ stop }) => stop("success")),
    on({ id: "decline", when: "rejected" }, ({ stop }) => stop("failure")),
  ],
});`;
const INPUT = "source $literal.ts";
const PLAN = "plan ; literal.json";

const REVIEW = `
import { fragment } from "@seatd/workflow/fragments";
import { on, program, reduce } from "@seatd/workflow/program";
export function review(instance: string) {
  return fragment(instance, program({
    name: "review",
    initial: { draft: "" },
    reducers: [reduce({ id: "remember", when: "program.started" }, { draft: "subject" })],
    rules: [
      on({ id: "open", when: "program.started" }, ({ request }) => request("inspect", { title: "draft" })),
      on({ id: "accept", when: "approved" }, ({ stop }) => stop("success")),
      on({ id: "decline", when: "rejected" }, ({ stop }) => stop("failure")),
    ],
  }));
}`;
const PROJECT = `
import { compose } from "@seatd/workflow/fragments";
import { review } from "@example/review";
export default compose("desk", [review("editor")]);`;
const SPEC = "objective.json";
const OBJECTIVE = JSON.stringify({
  action: "inspect",
  timeoutMs: 1000,
  contract: {
    scope: "desk",
    limit: 1,
    proof: "approved",
    effects: { inspect: { input: { title: "string" }, outcomes: { approved: {}, rejected: {} } } },
  },
});
const MODULES = "author modules.json";
const MAP = "lowering map.json";

const LIBRARY: { name: string; source: string; abi: 1 } = { name: "@example/review", source: REVIEW, abi: 1 };

interface CompiledReview {
  readonly missing: Awaited<ReturnType<typeof runToEnd>>;
  readonly map: unknown;
  readonly plan: string;
}

interface ReviewRun {
  readonly check: string;
  readonly result: string;
}

async function compileReview(program: string): Promise<CompiledReview> {
  const files = { [INPUT]: PROJECT, [SPEC]: OBJECTIVE, [MODULES]: JSON.stringify([LIBRARY]) };
  return await withTree(files, async (cwd) => {
    const options = { cwd, env: {} };
    const build = [program, "client", "build", INPUT, "--spec", SPEC];
    const missing = await runToEnd(build, options);
    await setUp([...build, "--modules", MODULES, "--map", MAP, "-o", PLAN], options);
    const map: unknown = await Bun.file(`${cwd}/${MAP}`).json();
    const plan = await Bun.file(`${cwd}/${PLAN}`).text();
    return { missing, map, plan };
  });
}

async function runReview(program: string, plan: string): Promise<ReviewRun> {
  const fixture = {
    subject: "outline",
    reports: [{ application: "signed", outcome: "approved", fields: {} }],
  };
  const files = { [PLAN]: plan, [SPEC]: OBJECTIVE, "case.json": JSON.stringify(fixture) };
  return await withTree(files, async (cwd) => {
    const options = { cwd, env: {} };
    const client = [program, "client"];
    const args = [PLAN, "--spec", SPEC];
    const check = await setUp([...client, "check", ...args], options);
    const history = await setUp([...client, "test", ...args, "case.json"], options);
    await Bun.write(`${cwd}/history.json`, history);
    const result = await setUp([...client, "replay", ...args, "history.json"], options);
    return { check, result };
  });
}

test("the standalone archive builds with its SDK and replays a plan after its library is gone", async () => {
  await withTree({ [INPUT]: SOURCE, [SPEC]: OBJECTIVE }, async (cwd) => {
    await setUp([process.execPath, BUILD, "--out", cwd, "--archive", "standalone", "seatd-workflows"], {
      cwd,
    });
    await setUp(["tar", "-xzf", "standalone.tar.gz"], { cwd });
    const program = `${cwd}/standalone/seatd-workflows`;
    expect(await Bun.file(`${cwd}/standalone/${LIBRARY_FILE_NAME}`).exists()).toBe(false);
    const options = { cwd, env: {} };
    await setUp([program, "client", "build", INPUT, "--spec", SPEC, "-o", PLAN], options);
    expect(await Bun.file(`${cwd}/${PLAN}`).json()).toMatchObject({ version: 2, name: "smoke" });
    await setUp([program, "client", "check", PLAN, "--spec", SPEC], options);

    const { missing, map, plan } = await compileReview(program);
    expect(missing.exit).not.toBe(0);
    expect(missing.stderr).toContain(LIBRARY.name);
    expect(JSON.stringify(map)).toContain("editor");
    expect(JSON.parse(plan)).toMatchObject({ version: 2, name: "desk" });
    const { check, result } = await runReview(program, plan);
    expect(JSON.parse(check)).toMatchObject({ ok: true, subscriptions: { approved: "desk" } });
    expect(JSON.parse(result)).toMatchObject({ disposition: "success", proof: "signed" });
  });
});

test("the source CLI runs the same client outside the checkout and preserves literal file names", async () => {
  await withTree({ [INPUT]: SOURCE, [SPEC]: OBJECTIVE }, async (cwd) => {
    const program = [process.execPath, CLI, "--json", "--no-color", "workflow"];
    const options = { cwd, env: {} };
    await setUp([...program, "build", INPUT, "--spec", SPEC, "-o", PLAN], options);
    expect(await Bun.file(`${cwd}/${PLAN}`).json()).toMatchObject({ version: 2, name: "smoke" });
    await setUp([...program, "check", PLAN, "--spec", SPEC], options);
    const bad = await runToEnd([...program, "check", INPUT, "--spec", SPEC], options);
    expect(bad.exit).not.toBe(0);
  });
});
