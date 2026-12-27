import { expect, test } from "bun:test";
import { programAdapter } from "./program-adapter.service.ts";

const ENTRY = Bun.fileURLToPath(new URL("../main.ts", import.meta.url));

test("stdio starts fresh commands, delivers EOF and records both matched and unmatched exits", async () => {
  const { driver } = programAdapter("stdio", ["find"]);
  await driver.initialize(1);
  const child = Bun.spawn([process.execPath, ENTRY, "--program-stdio", "grep", "found"], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });
  const output = new Response(child.stdout).text();
  try {
    for (const word of ["found", "missing"]) {
      const request = { payload: JSON.stringify({ arguments: { word } }) };
      const { input } = await driver.act({
        generation: 1,
        actor: "owner",
        id: word,
        name: "find",
        payload: { id: word, request },
      });
      child.stdin.write(input.join(""));
    }
    await child.stdin.end();
    expect(await child.exited).toBe(0);
    const result = await driver.receive({ generation: 1, chunk: await output });
    const matched = '{"word":"found"}\n';
    const digest = Bun.CryptoHasher.hash("sha256", matched, "hex");
    expect(result.facts.map(({ name, payload }) => ({ name, payload }))).toMatchObject([
      { name: "process.started", payload: { id: "found", pid: expect.any(Number) } },
      { name: "process.exited", payload: { exitCode: 0, outputDigest: digest } },
      {
        name: "application",
        payload: { receipt: { outcome: "process.ok", fields: { word: "found", stdout: matched } } },
      },
      { name: "process.started", payload: { id: "missing" } },
      { name: "process.exited", payload: { exitCode: 1 } },
      { name: "application", payload: { receipt: { outcome: "process.failed", fields: { stdout: "" } } } },
    ]);
  } finally {
    child.kill();
    await driver.close();
  }
});
