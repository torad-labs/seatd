import { expect, test } from "bun:test";
import { programInput } from "@seatd/protocol/program-stdio";
import { programAdapter } from "./program-adapter.service.ts";

const ENTRY = Bun.fileURLToPath(new URL("../main.ts", import.meta.url));
const SAMPLE_COUNT = 12;
const EXPECTED_SCORE = 7;
const SHORT_ACTION_TIMEOUT_MS = 60;
const HUNG_SLEEP_MS = 30_000;
const FAST_SLEEP_MS = 5;

async function runStdioScript(
  script: string,
  frame: Readonly<Record<string, unknown>>,
): Promise<{ readonly code: number; readonly line: string }> {
  const child = Bun.spawn([process.execPath, ENTRY, "--program-stdio", process.execPath, "-e", script], {
    stdin: new Blob([JSON.stringify(frame), "\n"]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return { code, line: stdout.trim().split("\n").at(-1) ?? "null" };
}

test("scalar numbers, booleans and envPassthrough map deterministically while enforcing denylists", async () => {
  const fieldName = "FIELD";
  const flagKey = "FLAG";
  const gpuKey = "GPU_SLOT";
  const unlistedKey = "UNLISTED";
  expect(
    programInput(
      {
        argv: ["count", "zero", "isReady", "isDryRun"],
        env: { [fieldName]: "count", [flagKey]: "isReady" },
        envPassthrough: [gpuKey],
        stdin: "none",
      },
      { count: SAMPLE_COUNT, zero: -0, isReady: true, isDryRun: false },
      { denylist: ["PRIVATE_*"], hostEnv: { [gpuKey]: "slot-1", [unlistedKey]: "ignored" } },
    ),
  ).toEqual({
    argv: ["12", "0", "true", "false"],
    env: { [gpuKey]: "slot-1", [fieldName]: "12", [flagKey]: "true" },
    stdin: "",
  });
  const privateKey = "PRIVATE_VAR";
  expect(() =>
    programInput(
      { envPassthrough: [privateKey] },
      {},
      { denylist: ["PRIVATE_*"], hostEnv: { [privateKey]: "blocked" } },
    ),
  ).toThrow("denied");

  const script = "console.log(JSON.stringify({ argv: Bun.argv.slice(-2), envFlag: process.env.FLAG }))";
  const executed = await runStdioScript(script, {
    id: "scalars",
    mapping: { argv: ["count", "isReady"], env: { [flagKey]: "isReady" }, stdin: "none" },
    arguments: { count: SAMPLE_COUNT, isReady: false },
  });
  expect(executed.code).toBe(0);
  expect(JSON.parse(executed.line)).toMatchObject({
    exitCode: 0,
    fields: { argv: ["12", "false"], envFlag: "false" },
  });
});

test("trailing JSON line is extracted after log lines while preserving raw stdout, bytes and digest", async () => {
  const logLines = ["loading weights", "warming cache"];
  const payload = { outcome: "done", score: EXPECTED_SCORE };
  const script = `
    console.log("loading weights");
    console.log("warming cache");
    console.log(JSON.stringify({ outcome: "done", score: 7 }));
  `;
  const expectedRaw = `${[...logLines, JSON.stringify(payload)].join("\n")}\n`;
  const logged = await runStdioScript(script, { id: "logged", arguments: {} });
  expect(logged.code).toBe(0);
  expect(JSON.parse(logged.line)).toMatchObject({
    id: "logged",
    exitCode: 0,
    outputDigest: Bun.CryptoHasher.hash("sha256", expectedRaw, "hex"),
    fields: {
      outcome: "done",
      score: EXPECTED_SCORE,
      stdout: expectedRaw,
      outputBytes: new TextEncoder().encode(expectedRaw).length,
      truncated: false,
    },
  });

  const disabled = await runStdioScript(script, {
    id: "strict",
    mapping: { parseLastJsonLine: false },
    arguments: {},
  });
  expect(disabled.code).toBe(0);
  const disabledParsed = JSON.parse(disabled.line);
  expect(disabledParsed.fields.outcome).toBeUndefined();
  expect(disabledParsed.fields.stdout).toBe(expectedRaw);
});

test("per-action timeoutMs interrupts a hung command with process.failed and leaves the launcher usable", async () => {
  const fastFlagKey = "FAST_FLAG";
  const { driver } = programAdapter("stdio", ["slow", "fast"], {
    slow: { argv: ["delayMs"], timeoutMs: SHORT_ACTION_TIMEOUT_MS },
    fast: { argv: ["delayMs"], env: { [fastFlagKey]: "isFast" } },
  });
  await driver.initialize(1);
  const command = `
    const delayMs = Number(Bun.argv.at(-1));
    await Bun.sleep(delayMs);
    console.log(JSON.stringify({ delayMs, flag: process.env.FAST_FLAG ?? null }));
  `;
  const child = Bun.spawn(
    [process.execPath, ENTRY, "--program-stdio", process.execPath, "-e", command, "--"],
    { stdin: "pipe", stdout: "pipe", stderr: "inherit" },
  );
  try {
    const slowReq = { payload: JSON.stringify({ arguments: { delayMs: HUNG_SLEEP_MS } }) };
    const slowAct = await driver.act({
      generation: 1,
      actor: "owner",
      id: "timed-out",
      name: "slow",
      payload: { id: "timed-out", request: slowReq },
    });
    const fastReq = { payload: JSON.stringify({ arguments: { delayMs: FAST_SLEEP_MS, isFast: true } }) };
    const fastAct = await driver.act({
      generation: 1,
      actor: "owner",
      id: "succeeded",
      name: "fast",
      payload: { id: "succeeded", request: fastReq },
    });
    child.stdin.write(slowAct.input.join("") + fastAct.input.join(""));
    await child.stdin.end();
    const raw = await new Response(child.stdout).text();
    expect(await child.exited).toBe(0);
    const result = await driver.receive({ generation: 1, chunk: raw });
    expect(
      result.facts.filter((fact) => fact.name === "application").map((fact) => fact.payload),
    ).toMatchObject([
      { id: "timed-out", receipt: { outcome: "process.failed", fields: { timedOut: true } } },
      {
        id: "succeeded",
        receipt: { outcome: "process.ok", fields: { delayMs: FAST_SLEEP_MS, flag: "true" } },
      },
    ]);
  } finally {
    child.kill();
    await driver.close();
  }
});
