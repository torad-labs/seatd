import { afterAll, describe, expect, test } from "bun:test";

/* The check run as CI runs it, on a tree that holds what a person might commit. */

const CHECK = Bun.fileURLToPath(new URL("worth-check.ts", import.meta.url));
const TEST = "apps/demo/src/send.test.ts";
const SOURCE = "apps/demo/src/send.ts";
const BASELINE = "scripts/worth-baseline.tsv";
/** Every tree of this run; each check has one of its own, since tests here run at once. */
const trees = `/tmp/seatd-worth-${crypto.randomUUID()}`;

afterAll(async () => {
  await Bun.$`rm -rf ${trees}`;
});

interface Outcome {
  readonly exit: number;
  readonly out: string;
  /** The baseline as the check left it. */
  readonly baseline: string;
}

/** Runs the check on a tree of these files alone. */
async function check(
  files: Readonly<Record<string, string>>,
  ...options: readonly string[]
): Promise<Outcome> {
  const tree = `${trees}/${crypto.randomUUID()}`;
  await Bun.write(`${tree}/${BASELINE}`, "# older\n");
  await Promise.all(Object.entries(files).map(([path, text]) => Bun.write(`${tree}/${path}`, text)));
  const run = Bun.spawnSync(["bun", CHECK, `--root=${tree}`, ...options], { stdout: "pipe", stderr: "pipe" });
  return {
    exit: run.exitCode,
    out: `${run.stdout.toString()}${run.stderr.toString()}`,
    baseline: await Bun.file(`${tree}/${BASELINE}`).text(),
  };
}

const testOf = (body: string): string => `test("sends", async () => { ${body} });\n`;
const says = (text: string): string => `export const text = ${JSON.stringify(text)};\n`;

describe("a new test", () => {
  test.each([
    ["asserts-nothing", 'send("hello");'],
    ["echo", 'const got = send(fake("hello")); expect(got).toBe("hello");'],
    ["counts-calls", 'send(model, "hello"); expect(model.calls).toBe(1);'],
    ["no-entrance", 'const got = shout("hello"); expect(got).toBe("HELLO");'],
  ])("%s is refused", async (kind, body) => {
    const { exit, out } = await check({ [TEST]: testOf(body) });
    expect(out).toContain(`${kind}: ${TEST}`);
    expect(exit).toBe(1);
  });

  test("that asks the product by a request passes, also through a helper of another file", async () => {
    const direct = testOf('expect(await (await fetch(url)).text()).toBe("hello");');
    expect((await check({ [TEST]: direct })).exit).toBe(0);
    const helped = await check({
      [TEST]: `import { ask } from "./_ask.ts";\n${testOf('expect(await ask("hello")).toBe("hello");')}`,
      "apps/demo/src/_ask.ts":
        "export const ask = (text) => Bun.spawnSync([program, text]).stdout.toString();\n",
    });
    expect(helped.exit).toBe(0);
  });
});

describe("a new message", () => {
  test.each([
    "the seat is busy; try again later",
    "a check is already running",
    "finish it first, then go on",
    "its leader did not end, so nothing was started",
  ])("%s is refused", async (text) => {
    const { exit, out } = await check({ [SOURCE]: says(text) });
    expect(out).toContain(`${SOURCE}:1 ${text}`);
    expect(exit).toBe(1);
  });

  test.each([
    "a turn is still running. End it and go on with --now, or it goes on when the turn ends",
    "the command was not run again",
    "going on when this turn ends",
  ])("%s passes", async (text) => {
    expect((await check({ [SOURCE]: says(text) })).exit).toBe(0);
  });
});

test("what is older stays allowed, and the count of it only goes down", async () => {
  const older = `hands-back\t${SOURCE}\t1\n`;
  const said = says("a check is already running");
  expect((await check({ [SOURCE]: said, [BASELINE]: older })).exit).toBe(0);
  expect((await check({ [SOURCE]: said.repeat(2), [BASELINE]: older }, "--shrink")).exit).toBe(1);
  expect((await check({ [SOURCE]: says("done"), [BASELINE]: older })).out).toContain("--shrink");
  const shrunk = await check({ [SOURCE]: says("done"), [BASELINE]: older }, "--shrink");
  expect(shrunk.exit).toBe(0);
  expect(shrunk.baseline).not.toContain(SOURCE);
});
