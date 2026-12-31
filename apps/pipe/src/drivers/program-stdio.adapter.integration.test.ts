import { expect, test } from "bun:test";
import { programInput } from "@seatd/protocol/program-stdio";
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
  const noteKey = "PRINT_NOTE";
  const values = { name: "-n; $(echo replaced)", note: "a b ' $HOME", bytes: "  first\nsecond\0" };
  const { driver } = programAdapter("stdio", ["print"], {
    print: { argv: ["name", "note"], env: { [noteKey]: "note" }, stdin: { field: "bytes" } },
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
    const child = Bun.spawn(
      [process.execPath, ENTRY, "--program-stdio", process.execPath, "-e", inspect, "--"],
      {
        stdin: new Blob([...operation.input]),
        stdout: "pipe",
        stderr: "inherit",
      },
    );
    const result = await driver.receive({ generation: 1, chunk: await new Response(child.stdout).text() });
    expect(await child.exited).toBe(0);
    expect(result.facts.at(-1)?.payload).toMatchObject({
      id: "request",
      receipt: {
        outcome: "process.ok",
        fields: { words: [values.name, values.note], note: values.note, data: values.bytes },
      },
    });
  } finally {
    await driver.close();
  }
});

interface MappingResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function invokeMapping(mapping: unknown, args: unknown): Promise<MappingResult> {
  const operation = { id: "mapped", mapping, arguments: args };
  const child = Bun.spawn([process.execPath, ENTRY, "--program-stdio", "/bin/cat"], {
    stdin: new Blob([JSON.stringify(operation), "\n"]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, code };
}

test("structured input, raw text and immediate EOF are distinct", async () => {
  const args = { text: "hello", other: true };
  const frames = await invokeMapping({ stdin: "none" }, args);
  expect(frames.code).toBe(0);
  expect(frames.stdout).toContain('"outputBytes":0');
  expect(programInput({}, args, []).stdin).toBe('{"text":"hello","other":true}\n');
  expect(programInput({ stdin: "json", argv: ["text"] }, args, [])).toEqual({
    argv: ["hello"],
    env: {},
    stdin: '{"text":"hello","other":true}\n',
  });
  expect(programInput({ stdin: { field: "text" } }, args, []).stdin).toBe("hello");
  expect(programInput({ stdin: "none" }, args, []).stdin).toBe("");
});

test("environment destinations cannot override seat authority, containment, loaders or host policy", async () => {
  const deniedKey = "SEATD_ROOT";
  const result = await invokeMapping({ env: { [deniedKey]: "field" } }, { field: "value" });
  expect(result.code).not.toBe(0);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("denied");
  for (const key of [
    "LD_PRELOAD",
    "DYLD_LIBRARY_PATH",
    "BASH_FUNC_f",
    "SEATD_ROOT",
    "SEATD_SEAT_TOKEN",
    "SEATD_BROKER_FD",
    "PROGRAM_CLIENT",
    "PROGRAM_SNAPSHOT",
    "HOME",
    "PATH",
    "PATH=/tmp",
    "NODE_OPTIONS",
    "PRIVATE_NAME",
    "X\0Y",
  ]) {
    expect(() => programInput({ env: { [key]: "field" } }, { field: "value" }, ["PRIVATE_*"])).toThrow(
      "denied",
    );
  }
});

const SAMPLE_COUNT = 12;

test("missing, inherited, non-scalar or non-finite inputs and invalid OS strings never turn into launch words", async () => {
  const result = await invokeMapping({ argv: ["field"] }, { field: "broken\0word" });
  expect(result.code).not.toBe(0);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("NUL");
  const fieldName = "FIELD";
  for (const value of [null, Number.NaN, Number.POSITIVE_INFINITY, {}, "broken\0word"]) {
    expect(() => programInput({ argv: ["field"] }, { field: value }, [])).toThrow();
    expect(() => programInput({ env: { [fieldName]: "field" } }, { field: value }, [])).toThrow();
  }
  expect(() => programInput({ stdin: { field: "count" } }, { count: SAMPLE_COUNT }, [])).toThrow("string");
  expect(() => programInput({ stdin: { field: "missing" } }, {}, [])).toThrow("string");
  expect(() => programInput({ argv: ["toString"] }, {}, [])).toThrow();
});

test("oversize stdout keeps a complete UTF-8 prefix and hashes every byte, without parsing clipped JSON", async () => {
  const limit = 65_536;
  const prefix = '{"claimed":true}'.padEnd(limit - 1);
  const body = `${prefix}€tail`;
  const output = await invokeMapping({ stdin: { field: "body" } }, { body });
  expect(output.code).toBe(0);
  const [, line] = output.stdout.trim().split("\n");
  if (!line) {
    throw new Error("Missing process result");
  }
  const result = JSON.parse(line);
  expect(result.fields).toMatchObject({
    exitCode: 0,
    stdout: prefix,
    truncated: true,
    outputBytes: new TextEncoder().encode(body).length,
    outputDigest: Bun.CryptoHasher.hash("sha256", body, "hex"),
  });
  expect(result.fields.claimed).toBeUndefined();
  const exact = await invokeMapping({ stdin: { field: "body" } }, { body: `${prefix} ` });
  expect(exact.stdout).toContain('"truncated":false');
  expect(exact.stdout).toContain('"claimed":true');
});

test("complete JSON keeps the application's truncation flag and cannot spoof process status", async () => {
  const output = await invokeMapping({}, { truncated: true, exitCode: 17, pid: "claimed" });
  const line = output.stdout.trim().split("\n").at(-1);
  expect(JSON.parse(line ?? "null")).toMatchObject({
    exitCode: 0,
    fields: { truncated: true, exitCode: 0, pid: expect.any(Number) },
  });
});

test("cancellation targets one owned process or queued invocation, not subsequent work", async () => {
  const { driver } = programAdapter("stdio", ["run"]);
  await driver.initialize(1);
  const command =
    "const args=await Bun.stdin.json(); if(args.block) await Bun.sleep(30000); console.log(JSON.stringify(args))";
  const child = Bun.spawn([process.execPath, ENTRY, "--program-stdio", process.execPath, "-e", command], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });
  const reader = child.stdout.getReader();
  const base = { generation: 1, actor: "owner" };
  const cancel = async (target: string): Promise<void> => {
    const action = await driver.act({ ...base, id: "control", name: "program.cancel", payload: { target } });
    child.stdin.write(action.input.join(""));
  };
  try {
    for (const id of ["active", "queued", "next"]) {
      const request = { payload: JSON.stringify({ arguments: { block: id !== "next", cancel: "next" } }) };
      const action = await driver.act({ ...base, id, name: "run", payload: { id, request } });
      child.stdin.write(action.input.join(""));
    }
    await child.stdin.flush();
    const first = await reader.read();
    const start = await driver.receive({ generation: 1, chunk: new TextDecoder().decode(first.value) });
    expect(start.facts[0]).toMatchObject({ name: "process.started", payload: { id: "active" } });
    await cancel("unknown");
    await cancel("queued");
    await cancel("active");
    await cancel("active");
    await child.stdin.end();
    const chunks: Uint8Array[] = [];
    for (let part = await reader.read(); !part.done; part = await reader.read()) {
      chunks.push(part.value);
    }
    const result = await driver.receive({
      generation: 1,
      chunk: new TextDecoder().decode(Bun.concatArrayBuffers(chunks)),
    });
    expect(await child.exited).toBe(0);
    expect(result.facts.filter((f) => f.name === "process.started").map((f) => f.payload.id)).toEqual([
      "next",
    ]);
    expect(result.facts.filter((f) => f.name === "application").map((f) => f.payload)).toMatchObject([
      { id: "active", receipt: { outcome: "process.failed" } },
      { id: "queued", receipt: { outcome: "process.failed" } },
      { id: "next", receipt: { outcome: "process.ok", fields: { cancel: "next" } } },
    ]);
    const late = await driver.act({
      ...base,
      id: "late",
      name: "program.cancel",
      payload: { target: "active" },
    });
    expect(late.input).toEqual([]);
  } finally {
    child.kill();
    await driver.close();
  }
});
