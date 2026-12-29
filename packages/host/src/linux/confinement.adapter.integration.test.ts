import { expect } from "bun:test";
import { symlinkSync } from "node:fs";
import { bareNameOutput } from "../_bare-name-launch.ts";
import { confinementFolders } from "../_confined-probe.ts";
import { describe, test } from "../_linux-tests.ts";
import { confinementContract } from "../confinement.contract.ts";
import { createLinuxConfinement } from "./confinement.adapter.ts";

/** Names what it can still read of a denied system folder, file and certificate store, with the shell alone. */
const SYSTEM_PROBE = [
  "set -- /usr/share/*",
  '[ -e "$1" ] && echo folder',
  "(exec 3< /usr/bin/env) 2>/dev/null && echo file",
  "[ -e /etc/ssl ] && echo certificates",
  "echo ran",
].join("\n");

describe("linux K3 confinement adapter", () => {
  confinementContract({
    name: "linux",
    trueProgram: "/bin/true",
    createUnavailable: () => createLinuxConfinement({ bwrapPath: "" }),
    createAvailable: createLinuxConfinement,
  });

  test("a denied path in a system folder cannot be read, named itself or through a symbolic link", async () => {
    const { workspace, deniedPath, remove } = await confinementFolders();
    const backend = createLinuxConfinement();
    try {
      const link = `${deniedPath}/shared`;
      symlinkSync("/usr/share", link);
      const outputFor = async (deniedPaths: readonly string[]): Promise<string> => {
        const proc = await backend.spawn({ argv: ["/bin/sh", "-c", SYSTEM_PROBE], workspace, deniedPaths });
        return await new Response(proc.stdout).text();
      };
      expect(await outputFor([link, "/usr/bin/env", "/etc/ssl"])).toBe("ran\n");
      expect(await outputFor([deniedPath])).toStartWith("folder\nfile\n");
    } finally {
      await remove();
    }
  });

  test("a bare program name found only on the host's PATH runs", async () => {
    const { workspace, deniedPath, programs, remove } = await confinementFolders();
    try {
      const adapterPath = `${import.meta.dir}/confinement.adapter.ts`;
      const create = createLinuxConfinement.name;
      expect(await bareNameOutput({ adapterPath, create, workspace, deniedPath, programs })).toBe("ran it\n");
    } finally {
      await remove();
    }
  });
});
