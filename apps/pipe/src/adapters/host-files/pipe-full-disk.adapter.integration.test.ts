import { expect, test } from "bun:test";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { inFolder } from "./_driven-scene.ts";
import { ENTRY, env } from "./_managed-launch.ts";

/* A disk that takes no more, as a limit on the size of a file has it. */

const EXIT = 7;
const LINES = 40_000;
/** Units of half a KiB. The journal of so many lines is far longer. */
const FILE_BLOCKS = 400;
const PROGRAM = `i=0; while [ $i -lt ${LINES} ]; do i=$((i+1)); echo $i; done; exit ${EXIT}`;

interface Ran {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function onFullDisk(
  args: readonly string[],
  extra: Readonly<Record<string, string>> = {},
): Promise<Ran> {
  // Ignored, the signal of the limit leaves the write to fail as on a full disk.
  const limited = `trap '' XFSZ; ulimit -f ${FILE_BLOCKS}; exec "$@"`;
  const proc = Bun.spawn(
    ["/bin/sh", "-c", limited, "limited", process.execPath, ENTRY, ...args, "--", "/bin/sh", "-c", PROGRAM],
    { env: { ...env, ...extra }, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
  );
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code, stdout, stderr };
}

test("a program loses nothing it says, nor its exit code, when its journal can take no more", async () => {
  await inFolder(async (root) => {
    const args = ["--stream-v2", `${root}/run`, "--translator", "passthrough"];
    const { code, stdout } = await onFullDisk(args);
    expect(code).toBe(EXIT);
    expect(stdout.split("\n").length).toBe(LINES + 1);
    expect(stdout).toEndWith(`\n${LINES}\n`);
  });
});

test("a workflow's program is ended with the reason when its journal can take no more", async () => {
  await inFolder(async (root) => {
    const args = ["--managed-v2", `${root}/run`, "--name", "worker", "--root", root];
    const { code, stderr } = await onFullDisk(args, {
      [SEATD_VARIABLE.managedSource.current]: "full",
      [SEATD_VARIABLE.managedAdapter.current]: "raw",
    });
    expect(code).toBe(1);
    expect(stderr).toContain("EFBIG");
  });
});
