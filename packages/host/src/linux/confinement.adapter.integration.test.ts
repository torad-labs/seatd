import { expect } from "bun:test";
import { mkdirSync, rmSync, symlinkSync } from "node:fs";
import { bareNameOutput } from "../_bare-name-launch.ts";
import { confinementFolders } from "../_confined-probe.ts";
import { afterAll, beforeAll, describe, test } from "../_linux-tests.ts";
import { pipeIn } from "../_pipe-launcher.ts";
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

async function runReadOnlySymlinkProbe(): Promise<{ readonly exitCode: number; readonly stdout: string }> {
  const { workspace, deniedPath, programs, remove } = await confinementFolders();
  const backend = createLinuxConfinement();
  try {
    const roRoot = `${programs}/project`;
    const roSealed = `${roRoot}/sealed`;
    const roAlias = `${programs}/project-link`;
    const deniedAlias = `${programs}/denied-link`;
    mkdirSync(roSealed, { recursive: true });
    await Promise.all([
      Bun.write(`${roRoot}/open.txt`, "visible"),
      Bun.write(`${roSealed}/secret.txt`, "hidden"),
      Bun.write(`${deniedPath}/token.txt`, "blocked"),
    ]);
    symlinkSync(roRoot, roAlias);
    symlinkSync(deniedPath, deniedAlias);
    const script = [
      `cat "${roRoot}/open.txt" && echo ""`,
      `cat "${roAlias}/open.txt" && echo ""`,
      `! touch "${roRoot}/tamper.txt" 2>/dev/null && echo "ro-enforced"`,
      `! cat "${roRoot}/sealed/secret.txt" 2>/dev/null && echo "real-masked"`,
      `! cat "${roAlias}/sealed/secret.txt" 2>/dev/null && echo "alias-masked"`,
      `! cat "${deniedAlias}/token.txt" 2>/dev/null && echo "denied-alias-blocked"`,
    ].join("\n");
    const proc = await backend.spawn({
      argv: ["/bin/sh", "-c", script],
      workspace,
      deniedPaths: [deniedPath, roSealed],
      readOnlyPaths: [roRoot, roAlias, deniedAlias],
    });
    const [exitCode, stdout] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
    return { exitCode, stdout };
  } finally {
    await remove();
  }
}

const journals = `/tmp/seatd-linux-k3-pipes-${process.pid}`;

beforeAll(() => {
  mkdirSync(journals);
});
afterAll(() => {
  rmSync(journals, { recursive: true, force: true });
});

describe("linux K3 confinement adapter", () => {
  confinementContract({
    name: "linux, through the pipe",
    trueProgram: "/bin/true",
    createUnavailable: () => createLinuxConfinement({ bwrapPath: "", launcher: pipeIn(journals) }),
    createAvailable: () => createLinuxConfinement({ launcher: pipeIn(journals) }),
  });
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

  test("readOnlyPaths under /tmp and through symlinks stay mounted read-only while masking denied subpaths", async () => {
    expect(await runReadOnlySymlinkProbe()).toEqual({
      exitCode: 0,
      stdout: "visible\nvisible\nro-enforced\nreal-masked\nalias-masked\ndenied-alias-blocked\n",
    });
  });
});
