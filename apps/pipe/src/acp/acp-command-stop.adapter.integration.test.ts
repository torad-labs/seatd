import { expect, test } from "bun:test";
import {
  CONVERSATION,
  commandCall,
  inScene,
  recorded,
  runHook,
  type SceneOptions,
} from "./_acp-launch-witness-scene.ts";
import { stopCommandUnder } from "./acp-command-stop.adapter.ts";
import type { LaunchWitness } from "./acp-launch-witness.adapter.ts";

const CUSTOM_AUTH = "SEATD_TEST_CUSTOM_AUTH";
const CONVERSATION_VARIABLE = "ANTIGRAVITY_CONVERSATION_ID";
const PATH_VARIABLE = "PATH";
const SETTLE_MS = 20;
const SETTLE_TRIES = 250;
const ENDED_STATE = "Z";
const PLAIN: SceneOptions = { isScheduleDenied: false, host: process };
const REPORT = "SEATD_TEST_PS_REPORT";
const CREDENTIALS: readonly string[] = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "AWS_BEARER_TOKEN_BEDROCK",
  "CLAUDE_CODE_HOST_AUTH_ENV_VAR",
  CUSTOM_AUTH,
];

test("the stop helper's ps child receives none of the translator's Claude credentials", async () => {
  const bun = Bun.which("bun");
  if (bun === null) {
    throw new Error("bun is not on PATH");
  }
  const dir = `/tmp/seatd-stop-env-${crypto.randomUUID()}`;
  const ps = `${dir}/ps`;
  const report = `${dir}/report`;
  const env = Object.fromEntries(CREDENTIALS.map((name) => [name, "synthetic"]));
  env.CLAUDE_CODE_HOST_AUTH_ENV_VAR = CUSTOM_AUTH;
  env[REPORT] = report;
  env.PATH = `${dir}:${Bun.env.PATH ?? "/usr/bin:/bin"}`;
  const adapter = new URL("./acp-command-stop.adapter.ts", import.meta.url);
  try {
    await Bun.write(
      ps,
      `#!/bin/sh
for name in ${[...CREDENTIALS, REPORT].join(" ")}; do
  if /usr/bin/printenv "$name" >/dev/null; then printf '%s\\n' "$name"; fi
done > "$SEATD_TEST_PS_REPORT"
`,
    );
    await Bun.$`chmod 700 ${ps}`.quiet();
    // Give the real adapter its own environment so the concurrent test runner's environment never changes.
    const child = Bun.spawn({
      cmd: [
        bun,
        "-e",
        `import { stopCommandUnder } from ${JSON.stringify(adapter.href)}; await stopCommandUnder({ rootPid: 0, witnessDir: undefined }, { taskId: "unused", command: "unused" });`,
      ],
      env,
      stderr: "inherit",
    });
    expect(await child.exited).toBe(0);
    expect(await Bun.file(report).text()).toBe(`${REPORT}\n`);
  } finally {
    await Bun.$`rm -rf ${dir}`.quiet();
  }
});

async function firstLineOf(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  try {
    while (!text.includes("\n")) {
      const chunk = await reader.read();
      if (chunk.done) {
        break;
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
  return text.slice(0, text.indexOf("\n"));
}

/** Waits until `pid` has exited and waits to be reaped; throws when it was reaped first, or never exits. */
async function untilEnded(pid: number): Promise<void> {
  for (let attempt = 0; attempt < SETTLE_TRIES; attempt += 1) {
    const state = (await Bun.$`ps -o stat= -p ${pid}`.nothrow().quiet().text()).trim();
    if (state.startsWith(ENDED_STATE)) {
      return;
    }
    if (state === "") {
      throw new Error(`${pid} was reaped, so it cannot stand for a command agy has not reaped yet`);
    }
    await Bun.sleep(SETTLE_MS);
  }
  throw new Error(`${pid} never exited`);
}

/**
 * Runs `command` as `agy` would, through the witness's shim, and leaves it exited but unreaped, as one `agy` has not
 * reaped yet: its parent starts it in a group of its own (job control), then becomes `sleep`, which reaps nothing.
 * Returns what ends the parent, and with it the command.
 */
async function endedCommandIn(witness: LaunchWitness, command: string): Promise<() => void> {
  const bash = Bun.which("bash");
  if (bash === null) {
    throw new Error("no bash on PATH");
  }
  const parent = Bun.spawn([bash, "-c", 'set -m; bash -c "$0" & echo $!; exec sleep 600', command], {
    env: {
      ...Bun.env,
      [PATH_VARIABLE]: `${witness.binDir}:${Bun.env.PATH ?? ""}`,
      [CONVERSATION_VARIABLE]: CONVERSATION,
    },
    detached: true,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  const close = (): void => {
    process.kill(-parent.pid, "SIGKILL");
  };
  try {
    await untilEnded(Number(await firstLineOf(parent.stdout)));
    return close;
  } catch (error: unknown) {
    close();
    throw error;
  }
}

test("a command that has exited, not yet reaped by agy, is answered as no longer running", async () => {
  await inScene(PLAIN, async ({ witness }) => {
    await runHook(witness, commandCall("call_ended", "sleep 0.5"));
    const close = await endedCommandIn(witness, "sleep 0.5");
    try {
      await recorded(witness, "call_ended");
      const place = { rootPid: process.pid, witnessDir: witness.dir };
      expect(await stopCommandUnder(place, { taskId: "call_ended", command: undefined })).toMatchObject({
        outcome: "none",
      });
    } finally {
      close();
    }
  });
});
