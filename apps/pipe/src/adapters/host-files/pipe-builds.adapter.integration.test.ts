import { expect, test } from "bun:test";

/*
 * `seatd-pipe --check` says one thing, which build the running sessions use, and is asked for it with `--status`. This
 * protects that `seatd doctor` can read the answer, and that the words an older release took for a check of an agent
 * are refused with the usage: taken for a program's name, or for nothing, they would start or hide something.
 */

const ENTRY = Bun.fileURLToPath(new URL("../../main.ts", import.meta.url));
const USAGE_EXIT = 2;

async function check(
  ...args: readonly string[]
): Promise<{ readonly code: number; readonly out: string; readonly err: string }> {
  const child = Bun.spawn([process.execPath, ENTRY, "--check", ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, out, err };
}

test("the status is one line doctor can read", async () => {
  const { code, out } = await check("--status", "--json");

  expect(code).toBe(0);
  expect(JSON.parse(out)).toMatchObject({ checks: [{ name: "pipe-builds", status: "ok" }] });
});

test("a check of an agent, as an older release had, is refused with the usage and nothing is started", async () => {
  for (const args of [[], ["antigravity"], ["antigravity", "--only", "send-now"]]) {
    const { code, out, err } = await check(...args);

    expect(code).toBe(USAGE_EXIT);
    expect(out).toBe("");
    expect(err).toContain("seatd-pipe --check --status");
  }
});
