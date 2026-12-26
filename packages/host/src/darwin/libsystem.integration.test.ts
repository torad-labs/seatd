import { test as layoutTest } from "bun:test";
import { closeSync, mkdtempSync, openSync, rmSync, writeSync } from "node:fs";
import { describe, expect, test } from "../_darwin-tests.ts";
import { fullFsync, peerVersionStatus, sysctlByName } from "./libsystem.ts";

/* What the table's signatures must get right on a real Mac: a value read through a pointer, and errno after a failure. */

const ENOENT = 2;
const EBADF = 9;
const NO_DESCRIPTOR = -1;
const U32_BYTES = 4;

describe("libSystem, as the darwin adapters call it", () => {
  test("sysctl reads hw.ncpu as a 32-bit count of at least one", () => {
    const read = sysctlByName("hw.ncpu");
    if (!read.ok) {
      throw new Error(`hw.ncpu could not be read: errno ${read.error}`);
    }
    expect(read.value.byteLength).toBe(U32_BYTES);
    expect(new DataView(read.value.buffer, read.value.byteOffset).getUint32(0, true)).toBeGreaterThanOrEqual(
      1,
    );
  });

  test("a name the kernel does not have fails, and errno says ENOENT", () => {
    expect(sysctlByName("kern.seatd-no-such-name")).toEqual({ ok: false, error: ENOENT });
  });

  test("F_FULLFSYNC flushes a file written on the disk, and a descriptor that is not open fails with EBADF", () => {
    const folder = mkdtempSync(`${Bun.env.TMPDIR ?? "/tmp"}/seatd-fullfsync-`);
    try {
      const descriptor = openSync(`${folder}/written`, "w");
      try {
        writeSync(descriptor, "flushed");
        expect(fullFsync(descriptor)).toEqual({ ok: true, value: undefined });
      } finally {
        closeSync(descriptor);
      }
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
    expect(fullFsync(NO_DESCRIPTOR)).toEqual({ ok: false, error: EBADF });
  });
});

layoutTest("an audit token cannot identify a reused PID or an incomplete process record", () => {
  const token = new Uint32Array([0, 0, 0, 0, 0, 1, 0, 1]);
  const record = new Uint32Array([0, 0, 0, 0, 0, 0, 0, 0, 1]);
  const bytes = new Uint8Array(record.buffer);
  expect(peerVersionStatus(token, bytes)).toBe("live");
  expect(peerVersionStatus(token, bytes.subarray(0, -1))).toBe("numeric");
  record[8] = 0;
  expect(peerVersionStatus(token, bytes)).toBe("exited");
});
