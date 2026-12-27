import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { sealSocketFile } from "./socket-file.adapter.ts";

const OWNER_ONLY_SOCKET_MODE = 0o600;
/** The permission bits of a mode, without its file-type bits. */
const PERMISSION_BITS = 0o777;

test("sealing requires a bound socket and tightens its permissions to owner-only", () => {
  const folder = mkdtempSync("/tmp/seatd-socket-file-");
  const path = `${folder}/seatd.sock`;
  try {
    const absent = sealSocketFile(path);
    expect(absent.ok).toBe(false);
    expect(absent.ok === false && absent.error.reason.length > 0).toBe(true);

    using bound = Bun.listen({ unix: path, socket: { data: (): void => undefined } });
    chmodSync(bound.unix, PERMISSION_BITS);
    expect(sealSocketFile(path).ok).toBe(true);
    // Distinct bits make the low three octal digits the remainder; the rules refuse bitwise operators.
    expect(statSync(path).mode % (PERMISSION_BITS + 1)).toBe(OWNER_ONLY_SOCKET_MODE);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
