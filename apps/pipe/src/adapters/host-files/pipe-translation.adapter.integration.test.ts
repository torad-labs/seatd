import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, rmSync, statSync, unwatchFile, watchFile } from "node:fs";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { submitSocketAction } from "../../stream-v2/_stream-v2-input.ts";
import { TRANSLATOR_PEER_PATH } from "../../translators-v2/_stdio-translator-peer.adapter.ts";
import { openPipeJournalReader } from "./pipe-journal-reader.adapter.ts";

const ENTRY = Bun.fileURLToPath(new URL("../../main.ts", import.meta.url));
const PEER = Bun.fileURLToPath(new URL("../../stream-v2/_managed-peer.adapter.ts", import.meta.url));
const sender = "meter";
const source = "review";
const INTERVAL = 20;
const env: Record<string, string> = {};
env.PATH = "/usr/bin:/bin";

function folder(): string {
  return mkdtempSync(`${realpathSync("/tmp")}/pv2-r-`);
}

async function until(path: string, ready: () => boolean): Promise<void> {
  const done = Promise.withResolvers<void>();
  const check = (): void => {
    if (existsSync(path) && ready()) {
      done.resolve();
    }
  };
  watchFile(path, { interval: INTERVAL }, check);
  try {
    check();
    await done.promise;
  } finally {
    unwatchFile(path, check);
  }
}

test("an executable translator rejecting only the closed event fails an otherwise successful launch", async () => {
  const root = folder();
  try {
    const path = `${root}/profile.json`;
    const pipeTranslator = {
      kind: "executable",
      argv: [process.execPath, TRANSLATOR_PEER_PATH, "fail-closed"],
    };
    await Bun.write(path, JSON.stringify({ pipeAdapter: "claude-stream", pipeTranslator }));
    const dir = `${root}/run`;
    const prefix = [process.execPath, ENTRY, "--check", "--v2", dir, "--pipe-profile", path, "--"];
    const proc = Bun.spawn([...prefix, process.execPath, PEER, "claude-stream"], {
      env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    await proc.stdin.write('{"say":"order"}\n');
    await proc.stdin.end();
    const [code, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    expect(stdout).toContain('"reply":"order"');
    expect(openPipeJournalReader(dir).reader.after(0).at(-1)).toMatchObject({ kind: "closed", code: 0 });
    expect(code).toBe(1);
    expect(stderr).toContain("invalid executable translator reply");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const FLOOD_BYTES = 4_194_304;
const STALL_MS = 350;
test("stalled passthrough stdout backpressures the child and resumes without losing bytes", async () => {
  const root = folder();
  const dir = `${root}/run`;
  const path = `${dir}/journal.ndjson`;
  const cmd = [process.execPath, ENTRY, "--check", "--v2", dir, "--translator", "passthrough", "--"];
  const script = `await Bun.stdout.write("x".repeat(${FLOOD_BYTES}))`;
  const proc = Bun.spawn([...cmd, process.execPath, "-e", script], {
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    lazy: true,
  });
  try {
    await until(path, () => statSync(path).size > 0);
    // Keep the actual OS pipe unread for a burst, then release the reader.
    await Bun.sleep(STALL_MS);
    const stalled = statSync(path).size;
    const output = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    expect(output.length).toBe(FLOOD_BYTES);
    expect(output).toBe("x".repeat(FLOOD_BYTES));
    expect(stalled).toBeLessThan(FLOOD_BYTES);
  } finally {
    proc.kill("SIGKILL");
    await proc.exited;
    rmSync(root, { recursive: true, force: true });
  }
});

function managed(dir: string, mode: string): Bun.Subprocess<"ignore", "ignore", "pipe"> {
  const cmd = [process.execPath, ENTRY, "--managed-v2", dir, "--name", sender, "--root", dir, "--"];
  return Bun.spawn([...cmd, process.execPath, PEER, "claude-stream", mode], {
    env: {
      ...env,
      [SEATD_VARIABLE.managedSource.current]: source,
      [SEATD_VARIABLE.managedAdapter.current]: "claude-stream",
    },
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });
}

async function send(dir: string, id: string, fields: JsonObject = {}): Promise<JsonValue> {
  const path = `${dir}/owner.token`;
  await until(path, () => true);
  const token = (await Bun.file(path).text()).trim();
  return await submitSocketAction(`${dir}/actions.sock`, {
    token,
    action: {
      sender,
      id,
      source,
      workId: `${id}:1`,
      class: "ordinary",
      kind: "input",
      expectedGeneration: 1,
      expectedChild: 1,
      payload: { text: id },
      ...fields,
    },
  });
}

test("a self-start between work owners charges neither the last nor the next input", async () => {
  const root = folder();
  const dir = `${root}/run`;
  const proc = managed(dir, "handover");
  try {
    expect(await send(dir, "first")).toMatchObject({ outcome: "accepted" });
    await until(`${dir}/journal.ndjson`, () =>
      openPipeJournalReader(dir)
        .reader.after(0)
        .some((frame) => frame.kind === "fact" && frame.fact === "turnEnded"),
    );
    expect(await send(dir, "second")).toMatchObject({ outcome: "accepted" });
    expect(await proc.exited).toBe(0);
    const usage = await Bun.file(`${dir}/usage.json`).json();
    expect(usage.records).toMatchObject([
      { owner: sender, workId: "first:1" },
      { owner: "unassigned", attemptId: "unassigned" },
      { owner: sender, workId: "second:1" },
    ]);
    expect(usage.records[1].workId).toBeUndefined();
  } finally {
    proc.kill("SIGKILL");
    await proc.exited;
    rmSync(root, { recursive: true, force: true });
  }
});

test("cancelling after entry but before the reply retires the receiver before another assignment", async () => {
  const root = folder();
  const dir = `${root}/run`;
  const proc = managed(dir, "open");
  try {
    expect(await send(dir, "first")).toMatchObject({ outcome: "accepted" });
    await until(`${dir}/journal.ndjson`, () =>
      openPipeJournalReader(dir)
        .reader.after(0)
        .some((frame) => frame.kind === "outcome" && frame.status === "entered"),
    );
    const cancel = { class: "control", kind: "cancel_work", workId: "first:1", payload: {} };
    const receipt = await send(dir, "cancel", cancel);
    expect(receipt).toMatchObject({ outcome: "applied", cancellation: { disposition: "retire" } });
    expect(await send(dir, "cancel", cancel)).toEqual(receipt);
    expect(await send(dir, "second")).toMatchObject({ outcome: "refused", reason: "retired" });
  } finally {
    proc.kill("SIGKILL");
    await proc.exited;
    rmSync(root, { recursive: true, force: true });
  }
});
