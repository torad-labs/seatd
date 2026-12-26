import { expect, setDefaultTimeout, test } from "bun:test";
import { runToEnd, withTree } from "./_temp-tree.ts";
import { PIPE_UNDER_TEST, PRODUCT_FILES, PRODUCT_SCENARIOS } from "./product-check-verdict.ts";
import { TEST_TIMEOUT_MS } from "./test-timeout.ts";

/*
 * The release's product check as the program the workflow runs: what it exits with, and what it says of each form
 * of the launcher. It is run for real, in a tree under /tmp whose scenario files are stand-ins at the check's own
 * paths, as many as the check has. A stand-in passes only when the launcher its run was given holds the word
 * `works`, so what a form's run was handed shows in how it came out. The real scenarios are run against the real
 * launchers by the release, and by `bun test`.
 */

setDefaultTimeout(TEST_TIMEOUT_MS);

const PROGRAM = Bun.fileURLToPath(new URL("./product-check.ts", import.meta.url));
const WORKS = "works";
const ALL_PASSED = `${PRODUCT_SCENARIOS} scenarios: ${PRODUCT_SCENARIOS} passed, 0 failed, 0 left out`;
const ALL_FAILED = `${PRODUCT_SCENARIOS} scenarios: 0 passed, ${PRODUCT_SCENARIOS} failed, 0 left out`;

/** A file of `count` stand-in scenarios, each passing only for a launcher that holds the word. */
function scenariosOf(count: number, barrier?: string): string {
  const wait: string[] = [];
  if (barrier !== undefined) {
    wait.push(`    if (index === 0) await fetch(${JSON.stringify(barrier)} + launcher.split("/").pop());`);
  }
  return [
    'import { expect, test } from "bun:test";',
    `const launcher = Bun.env.${PIPE_UNDER_TEST} ?? "";`,
    `for (let index = 0; index < ${count}; index += 1) {`,
    '  test("stand-in " + index, async () => {',
    ...wait,
    `    expect(await Bun.file(launcher).text()).toBe(${JSON.stringify(WORKS)});`,
    "  });",
    "}",
    "",
  ].join("\n");
}

/** The check's files as stand-ins holding its number of scenarios between them, and the launchers. */
function standIns(barrier?: string): Record<string, string> {
  const each = Math.floor(PRODUCT_SCENARIOS / PRODUCT_FILES.length);
  const extra = PRODUCT_SCENARIOS - each * PRODUCT_FILES.length;
  const files = PRODUCT_FILES.map((path, index): [string, string] => {
    if (index === 0) {
      return [path, scenariosOf(each + extra, barrier)];
    }
    return [path, scenariosOf(each)];
  });
  const launchers = [
    ["launchers/works", WORKS],
    ["launchers/works-too", WORKS],
    ["launchers/broken", "broken"],
  ];
  return Object.fromEntries([...files, ...launchers]);
}

/** Runs the check in a tree of stand-ins, on the forms `named` gives for that tree. */
function checked(named: (tree: string) => readonly string[]): ReturnType<typeof runToEnd> {
  return withTree(standIns(), (tree) => runToEnd(["bun", PROGRAM, ...named(tree)], { cwd: tree }));
}

test("every form passing passes the check, each said under its own label", async () => {
  const run = await checked((tree) => [`slim=${tree}/launchers/works`, `full=${tree}/launchers/works-too`]);
  expect(run.stdout).toContain(`product check [slim]: passed (${ALL_PASSED})`);
  expect(run.stdout).toContain(`product check [full]: passed (${ALL_PASSED})`);
  expect(run.stderr).not.toContain("FAILED");
  expect(run.exit).toBe(0);
});

test("a form that fails fails the check, and the form named after it is still run and said to pass", async () => {
  const run = await checked((tree) => [`full=${tree}/launchers/broken`, `slim=${tree}/launchers/works`]);
  expect(run.exit).toBe(1);
  expect(run.stderr).toContain(`product check [full]: FAILED (${ALL_FAILED})`);
  expect(run.stdout).toContain(`product check [slim]: passed (${ALL_PASSED})`);
});

test("a form whose launcher is not there fails the check unrun, and the other form is still checked", async () => {
  const run = await checked((tree) => [`slim=${tree}/launchers/works`, `full=${tree}/launchers/absent`]);
  expect(run.exit).toBe(1);
  expect(run.stdout).toContain(`product check [slim]: passed (${ALL_PASSED})`);
  expect(run.stderr).toContain("product check [full]: FAILED (not run)");
  expect(run.stderr).toContain("launchers/absent is not there");
});

test("with no form named the check proves nothing, whatever launcher its environment names", async () => {
  const run = await withTree(standIns(), (tree) =>
    runToEnd(["bun", PROGRAM], {
      cwd: tree,
      env: { ...Bun.env, [PIPE_UNDER_TEST]: `${tree}/launchers/works` },
    }),
  );
  expect(run.exit).toBe(1);
  expect(run.stderr).toContain("no form of the launcher is named");
  expect(run.stdout).not.toContain("passed");
});

test("both forms can reach the same barrier before either finishes", async () => {
  const arrived = new Set<string>();
  const barrier = Promise.withResolvers<void>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request: Request): Promise<Response> {
      arrived.add(new URL(request.url).pathname);
      if (arrived.has("/works") && arrived.has("/works-too")) {
        barrier.resolve();
      }
      await barrier.promise;
      return new Response(WORKS);
    },
  });
  try {
    const run = await withTree(standIns(server.url.href), (tree) =>
      runToEnd(["bun", PROGRAM, `slim=${tree}/launchers/works`, `full=${tree}/launchers/works-too`], {
        cwd: tree,
      }),
    );
    expect(run.exit).toBe(0);
    expect(arrived).toEqual(new Set(["/works", "/works-too"]));
  } finally {
    barrier.resolve();
    await server.stop(true);
  }
});
