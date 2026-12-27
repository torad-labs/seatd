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

test("stdio keeps spaces, option-looking data and shell syntax literal in argv, env and raw stdin", async () => {
  const values = { name: "-n; $(echo replaced)", note: "a b ' $HOME", bytes: "  first\nsecond\0" };
  const { driver } = programAdapter("stdio", ["print"], {
    print: { argv: ["name", "note"], env: { PRINT_NOTE: "note" }, stdin: { field: "bytes" } },
  });
  await driver.initialize(1);
  try {
    const operation = await driver.act({
      generation: 1,
      actor: "owner",
      id: "request",
      name: "print",
      payload: {
        id: "request",
        request: { payload: JSON.stringify({ arguments: { ...values, mapping: { argv: ["bytes"] } } }) },
      },
    });
    const inspect = `
      const data = await Bun.stdin.text();
      console.log(JSON.stringify({words:Bun.argv.slice(-2),note:process.env.PRINT_NOTE,data}));
    `;
    const child = Bun.spawn([process.execPath, ENTRY, "--program-stdio", process.execPath, "-e", inspect, "--"], {
      stdin: new Blob([...operation.input]),
      stdout: "pipe",
      stderr: "inherit",
    });
    const result = await driver.receive({ generation: 1, chunk: await new Response(child.stdout).text() });
    expect(await child.exited).toBe(0);
    expect(result.facts.at(-1)?.payload).toMatchObject({
      id: "request",
      receipt: { outcome: "process.ok", fields: { words: [values.name, values.note], note: values.note, data: values.bytes } },
    });
  } finally {
    await driver.close();
  }
});
