import { expect, test } from "bun:test";

const ADAPTER = Bun.fileURLToPath(new URL("_browser-observed.adapter.ts", import.meta.url));
const LIMIT_MS = 300;
/** What a loaded machine may add to a deadline's timer before it fires; far below a deadline that was missed. */
const LATENESS_MS = 2000;
/** How long a wait that already ended may keep its process from exiting: far below the deadline it was given. */
const EXIT_MS = 15_000;
const ENDED_LIMIT_MS = 120_000;
/** Room for a process that holds on past `EXIT_MS` to be read and killed, within the test's own budget. */
const TEST_TIMEOUT_MS = 30_000;

/**
 * Runs `body` in a process of its own, with `withinDeadline` and `reportStillWaiting` imported, so what it writes to
 * stderr and how long the process lives can be read. Awaited plainly: on macOS, Bun 1.4.5's `expect().rejects` and
 * `.resolves` can lose a child's exit (bun#45365).
 */
async function inProcess(body: string): Promise<{ stdout: string; stderr: string; isExited: boolean }> {
  const script = `const { Observed, withinDeadline, reportStillWaiting } = await import(${JSON.stringify(ADAPTER)});\n${body}`;
  const child = Bun.spawn([process.execPath, "-e", script], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const exited = child.exited.then(() => true);
  const isExited = await Promise.race([exited, Bun.sleep(EXIT_MS).then(() => false)]);
  if (!isExited) {
    child.kill("SIGKILL");
  }
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { stdout, stderr, isExited };
}

test(
  "a fixture wait is named while it is open, and fails at its deadline saying what it waited for",
  async () => {
    const run = await inProcess(`
    const started = performance.now();
    const open = withinDeadline(new Promise(() => {}), { limitMs: ${LIMIT_MS}, description: "a reply that never comes" });
    await reportStillWaiting();
    const failure = await open.then(() => "it ended", (error) => String(error));
    const elapsedMs = performance.now() - started;
    console.log(JSON.stringify({ failure, isOnTime: elapsedMs < ${LIMIT_MS + LATENESS_MS}, elapsedMs }));
    `);

    expect(run.stderr).toContain("still waiting for: a reply that never comes");
    expect(JSON.parse(run.stdout)).toEqual({
      failure: `Error: Still waiting after ${LIMIT_MS} ms for a reply that never comes`,
      isOnTime: true,
      elapsedMs: expect.any(Number),
    });
  },
  TEST_TIMEOUT_MS,
);

test(
  "a fixture wait that ends within its deadline gives its result and holds nothing open after it",
  async () => {
    const run = await inProcess(`
    const result = await withinDeadline(Promise.resolve("in time"), {
      limitMs: ${ENDED_LIMIT_MS},
      description: "a reply that comes at once",
    });
    console.log(JSON.stringify({ result }));
    `);

    expect(JSON.parse(run.stdout)).toEqual({ result: "in time" });
    expect(run.isExited).toBe(true);
  },
  TEST_TIMEOUT_MS,
);

test(
  "a wait with a bound fails at its limit naming what it saw then, and names it while open",
  async () => {
    const run = await inProcess(`
    const observed = new Observed();
    const started = performance.now();
    const open = observed.when(() => false, "a paint that never comes", {
      limitMs: ${LIMIT_MS},
      details: () => "held requests [resize], screen READY",
    });
    await new Promise((resume) => setTimeout(resume, 50));
    await reportStillWaiting();
    const failure = await open.then(() => "it ended", (error) => String(error));
    const elapsedMs = performance.now() - started;
    console.log(JSON.stringify({ failure, isOnTime: elapsedMs < ${LIMIT_MS + LATENESS_MS}, elapsedMs }));
    `);

    expect(run.stderr).toContain(
      "still waiting for: a paint that never comes; saw held requests [resize], screen READY",
    );
    expect(JSON.parse(run.stdout)).toEqual({
      failure: `Error: Still waiting after ${LIMIT_MS} ms for a paint that never comes; saw held requests [resize], screen READY`,
      isOnTime: true,
      elapsedMs: expect.any(Number),
    });
  },
  TEST_TIMEOUT_MS,
);
