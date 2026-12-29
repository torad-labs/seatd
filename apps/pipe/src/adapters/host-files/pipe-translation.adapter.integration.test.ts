import { expect, test } from "bun:test";
import { rmSync, statSync } from "node:fs";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { TRANSLATOR_PEER_PATH } from "../../translators/_stdio-translator-peer.adapter.ts";
import { ENTRY, env, launch, PEER, parent, registered, send, sender } from "./_managed-launch.ts";
import { until } from "./_wait-for-file.ts";
import { openPipeJournalReader } from "./pipe-journal-reader.adapter.ts";

test("a translator that fails at the end is said, and a caller that read only part does not see success", async () => {
  const root = parent();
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
    expect(stderr).toContain("the program goes on without it");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const FLOOD_BYTES = 4_194_304;
const STALL_MS = 350;
test("stalled passthrough stdout backpressures the child and resumes without losing bytes", async () => {
  const root = parent();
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

/** An input of its own work, both named for `id`. */
function work(id: string): JsonObject {
  return { id, workId: `${id}:1`, payload: { text: id } };
}

test("a self-start between work owners charges neither the last nor the next input", async () => {
  const root = parent();
  const dir = `${root}/run`;
  const proc = launch(root, "claude-stream", "handover");
  try {
    const token = await registered(root);
    expect(await send(dir, token, work("first"))).toMatchObject({ outcome: "accepted" });
    await until(`${dir}/journal.ndjson`, () =>
      openPipeJournalReader(dir)
        .reader.after(0)
        .some((frame) => frame.kind === "fact" && frame.fact === "turnEnded"),
    );
    expect(await send(dir, token, work("second"))).toMatchObject({ outcome: "accepted" });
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
  const root = parent();
  const dir = `${root}/run`;
  const proc = launch(root, "claude-stream", "open");
  try {
    const token = await registered(root);
    expect(await send(dir, token, work("first"))).toMatchObject({ outcome: "accepted" });
    await until(`${dir}/journal.ndjson`, () =>
      openPipeJournalReader(dir)
        .reader.after(0)
        .some((frame) => frame.kind === "outcome" && frame.status === "entered"),
    );
    const cancel = { id: "cancel", class: "control", kind: "cancel_work", workId: "first:1", payload: {} };
    const receipt = await send(dir, token, cancel);
    expect(receipt).toMatchObject({ outcome: "applied", cancellation: { disposition: "retire" } });
    expect(await send(dir, token, cancel)).toEqual(receipt);
    expect(await send(dir, token, work("second"))).toMatchObject({ outcome: "refused", reason: "retired" });
  } finally {
    proc.kill("SIGKILL");
    await proc.exited;
    rmSync(root, { recursive: true, force: true });
  }
});
