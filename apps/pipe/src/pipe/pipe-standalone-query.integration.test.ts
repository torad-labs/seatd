import { afterAll, expect, test } from "bun:test";
import { endOwned, ownChild, ownFolder } from "../acp/_acp-owned-processes.ts";

afterAll(endOwned);

const PIPE = Bun.fileURLToPath(new URL("../main.ts", import.meta.url));

async function query(option: string): Promise<{ exit: number; out: string; err: string }> {
  const home = `/tmp/seatd-query-${crypto.randomUUID()}`;
  ownFolder(home);
  const child = Bun.spawn([process.execPath, "--no-env-file", PIPE, option], {
    cwd: home,
    env: {},
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  ownChild(child);
  const [exit, out, err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exit, out, err };
}

for (const option of ["--help", "-h"]) {
  test(`standalone ${option} starts with usage in an empty environment`, async () => {
    const { exit, out, err } = await query(option);
    expect(exit).toBe(0);
    expect(out).toBe("");
    expect(err).toStartWith("usage: seatd-pipe ");
  });
}

for (const option of ["--version", "-V"]) {
  test(`standalone ${option} prints the version without launch diagnostics`, async () => {
    const { exit, out, err } = await query(option);
    expect(exit).toBe(0);
    expect(out.trim()).not.toBe("");
    expect(err).toBe("");
  });
}
