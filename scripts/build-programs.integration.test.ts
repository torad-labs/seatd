import { expect, setDefaultTimeout, test } from "bun:test";
import { LIBRARY_FILE_NAME } from "../packages/screen-engine/src/rio-screen-library.ts";
import { consoleSession } from "./_console-session.ts";
import { runToEnd, setUp, withTree } from "./_temp-tree.ts";

const BUILD_TIMEOUT_MS = 120_000;
setDefaultTimeout(BUILD_TIMEOUT_MS);

const BUILD = Bun.fileURLToPath(new URL("build.ts", import.meta.url));
const CLI = Bun.fileURLToPath(new URL("../apps/cli/src/cli/seatd-entry.ts", import.meta.url));
const CONSOLE_ERROR = /Usage: seatd console|expected one value/u;
const CONSOLE_ENTRY = Bun.fileURLToPath(new URL("../apps/programs/src/console.ts", import.meta.url));
const SOURCE = `
import { on, program } from "@seatd/program";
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
import { fragment } from "@seatd/program/fragments";
import { on, program, reduce } from "@seatd/program/program";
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
import { compose } from "@seatd/program/fragments";
import { review } from "@example/review";
export default compose("desk", [review("editor")], {terminals:["editor"]});`;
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
    expect(await consoleSession([program], "default")).toEqual({ exit: 0, stderr: "", menu: null });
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
    await setUp([...program, "check", INPUT, "--objective", SPEC], options);
  });
});

test("the source console honors an explicit root and role outside the checkout", async () => {
  expect(await consoleSession([process.execPath, CLI], "explicit")).toEqual({
    exit: 0,
    stderr: "",
    menu: { options: ["publish"] },
  });
});

test("the direct source console requires an absolute root before connecting", async () => {
  const result = await runToEnd([process.execPath, CONSOLE_ENTRY, "."], { cwd: import.meta.dir, env: {} });
  expect(result.exit).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("Usage: bun run apps/programs/src/console.ts /absolute/ROOT [ROLE]");
});

test("console help and invalid options do not require a daemon", async () => {
  const cli = [process.execPath, CLI];
  const options = { cwd: import.meta.dir, env: {} };
  for (const words of [
    ["help", "console"],
    ["console", "--help"],
  ]) {
    const result = await runToEnd([...cli, ...words], options);
    expect(result.exit).toBe(0);
    expect(result.stdout).toContain("seatd console [--root DIR] [--role ROLE]");
    expect(result.stdout).toContain("Browser history");
  }
  for (const words of [["extra"], ["--root", "."], ["--role"], ["--role=x", "--role=y"]]) {
    const result = await runToEnd([...cli, "console", ...words], options);
    expect(result.exit).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(CONSOLE_ERROR);
  }
});

test("console startup explains the separate program host boundary without launching another runtime", async () => {
  const result = await runToEnd([process.execPath, CONSOLE_ENTRY, import.meta.dir], {
    cwd: import.meta.dir,
    env: {},
  });
  expect(result.exit).toBe(1);
  expect(result.stderr).toContain("v0.4.0");
  expect(result.stderr).toContain("fresh private root");
});
