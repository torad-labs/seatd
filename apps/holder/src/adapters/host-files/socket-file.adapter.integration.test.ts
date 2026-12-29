import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { prepareRootFolder, sealSocketFile } from "./root-folder.adapter.ts";

const OWNER_ONLY_DIRECTORY_MODE = 0o700;
const OWNER_ONLY_SOCKET_MODE = 0o600;
/** The permission bits of a mode, without its file-type bits. */
const PERMISSION_BITS = 0o777;

test("the holder seals its root and bound socket, and names a missing socket", () => {
  const folder = mkdtempSync("/tmp/seatd-holder-socket-file-");
  const root = `${folder}/root`;
  const path = `${root}/holder.sock`;
  try {
    prepareRootFolder(root);
    expect(statSync(root).mode % (PERMISSION_BITS + 1)).toBe(OWNER_ONLY_DIRECTORY_MODE);
    expect(sealSocketFile(path)).toMatchObject({
      ok: false,
      error: { reason: expect.stringContaining("holder.sock") },
    });
    using bound = Bun.listen({ unix: path, socket: { data: (): void => undefined } });
    expect(sealSocketFile(bound.unix).ok).toBe(true);
    expect(statSync(path).mode % (PERMISSION_BITS + 1)).toBe(OWNER_ONLY_SOCKET_MODE);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
