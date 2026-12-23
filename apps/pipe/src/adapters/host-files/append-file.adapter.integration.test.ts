import { afterAll, expect, test } from "bun:test";
import { appendFileTextSync, writeAllBytesSync } from "./append-file.adapter.ts";

/*
 * Integration test for `append-file.adapter.ts`: verifies O_APPEND creates missing parent directories and
 * preserves prior contents across sequential appends without rewriting the file, that a transcript that is not a
 * regular file is refused at once rather than waited on, and that short/zero-byte writes terminate cleanly.
 */

const scratchDirs: string[] = [];
/** Far under any wait: a refusal is immediate. */
const REFUSED_BOUND_MS = 100;
const SHORT_WRITE_STEP = 4;

// Integration tests run concurrently, so folders are removed once every test is done.
afterAll(async () => {
  await Promise.all(scratchDirs.splice(0).map((dir) => Bun.$`rm -rf ${dir}`.quiet()));
});

test("creates parent directories and appends lines sequentially without clobbering existing content", async () => {
  const root = `/tmp/seatd-append-test-${crypto.randomUUID()}`;
  scratchDirs.push(root);
  const filePath = `${root}/nested/transcript.jsonl`;

  appendFileTextSync(filePath, '{"line":1}\n');
  appendFileTextSync(filePath, '{"line":2}\n');
  appendFileTextSync(filePath, "");

  expect(await Bun.file(filePath).text()).toBe('{"line":1}\n{"line":2}\n');
});

test("a FIFO in the transcript's place is refused at once, never waited on", async () => {
  const root = `/tmp/seatd-append-test-${crypto.randomUUID()}`;
  scratchDirs.push(root);
  const filePath = `${root}/transcript.jsonl`;
  await Bun.$`mkdir -p ${root} && mkfifo ${filePath}`.quiet();
  // A reader keeps the FIFO open, so a blocking append would wait for it to drain rather than fail to open.
  // It opens both ways, which does not wait for a writer, and says so.
  const reader = Bun.spawn(["sh", "-c", `exec 3<>'${filePath}'; echo open; sleep 5`], {
    stdout: "pipe",
    stderr: "ignore",
  });
  try {
    await reader.stdout.getReader().read();
    const startedAt = performance.now();
    expect(() => appendFileTextSync(filePath, '{"line":1}\n')).toThrow("not a regular file");
    expect(performance.now() - startedAt).toBeLessThan(REFUSED_BOUND_MS);
  } finally {
    reader.kill("SIGKILL");
    await reader.exited;
  }
});

test("writeAllBytesSync completes across short writes and throws immediately on a zero-byte write", () => {
  const bytes = new TextEncoder().encode('{"line":1}\n');
  const collected: number[] = [];

  writeAllBytesSync(bytes, {
    filePath: "/tmp/example.jsonl",
    writeChunk(slice: Uint8Array): number {
      const count = Math.min(SHORT_WRITE_STEP, slice.byteLength);
      for (let index = 0; index < count; index += 1) {
        const byte = slice[index];
        if (byte !== undefined) {
          collected.push(byte);
        }
      }
      return count;
    },
  });
  expect(new TextDecoder().decode(new Uint8Array(collected))).toBe('{"line":1}\n');

  let calls = 0;
  expect(() =>
    writeAllBytesSync(bytes, {
      filePath: "/tmp/stalled.jsonl",
      writeChunk(): number {
        calls += 1;
        return 0;
      },
    }),
  ).toThrow("short zero-byte write");
  expect(calls).toBe(1);
});
