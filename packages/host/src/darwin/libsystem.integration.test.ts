import { describe, expect, test } from "../_darwin-tests.ts";
import { sysctlByName } from "./libsystem.ts";

/* What the table's signatures must get right on a real Mac: a value read through a pointer, and errno after a failure. */

const ENOENT = 2;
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
});
