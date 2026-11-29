import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { sealSocketFile } from "./socket-file.adapter.ts";

const OWNER_ONLY_SOCKET_MODE = 0o600;
/** The permission bits of a mode, without its file-type bits. */
const PERMISSION_BITS = 0o777;

const folders: string[] = [];

// The tests of an integration file run at once (bunfig.toml, concurrentTestGlob), so the folders go when all
// of them are done.
afterAll(() => {
  for (const folder of folders.splice(0)) {
    rmSync(folder, { recursive: true, force: true });
  }
});

function socketPathInNewFolder(): string {
  const folder = mkdtempSync("/tmp/seatd-socket-file-");
  folders.push(folder);
  return `${folder}/seatd.sock`;
}

describe("sealing a bound socket file", () => {
  test("the socket is left owner-only, whatever the umask bound it with", () => {
    const path = socketPathInNewFolder();
    const bound = Bun.listen({
      unix: path,
      socket: {
        data: (): void => undefined,
      },
    });
    try {
      expect(sealSocketFile(path).ok).toBe(true);
      // Distinct bits make the low three octal digits the remainder; the rules refuse bitwise operators.
      expect(statSync(path).mode % (PERMISSION_BITS + 1)).toBe(OWNER_ONLY_SOCKET_MODE);
    } finally {
      bound.stop();
    }
  });

  test("no socket there refuses, with the reason", () => {
    const sealed = sealSocketFile(socketPathInNewFolder());

    expect(sealed.ok).toBe(false);
    expect(sealed.ok === false && sealed.error.reason.length > 0).toBe(true);
  });
});
