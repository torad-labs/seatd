import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import type { Fields } from "@seatd/protocol/pipe-interfaces.types";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { CATALOG, inFolder, RUNNER } from "./_driven-scene.ts";
import { ENTRY, env, framesOf } from "./_managed-launch.ts";

/* A disk that finishes no sync, as one that other programs keep busy does for seconds on end. */

const EXIT = 7;
const TOOK_MS = 70;
/** The runtime's sync, replaced before anything loads. Nothing comes after a call that never returns, so it all ends. */
const STUCK = 'require("node:fs").fsyncSync = () => process.kill(process.pid, "SIGKILL");\n';
/** Given what to say, it tells how long that took, which is counted. */
const TIMED: Fields = {
  ...RUNNER,
  catalog: { ...CATALOG, interfaces: ["usage@1"], facts: { usage: { type: "object" } } },
  rules: [
    {
      name: "usage",
      regex: /^took (?<quantity>\d+) ms/u.source,
      payload: {
        quantity: "{number:quantity}",
        unit: "ms",
        scope: "run",
        measurement: "time",
        mode: "incremental",
        provenance: "tests",
      },
      evidence: "process",
    },
  ],
};

interface Ran {
  readonly code: number | null;
  readonly signal: Bun.Subprocess["signalCode"];
}

async function onStuckDisk(
  root: string,
  args: readonly string[],
  given: { readonly input?: string; readonly extra?: Readonly<Record<string, string>> } = {},
): Promise<Ran> {
  const preload = `${root}/stuck-disk.ts`;
  await Bun.write(preload, STUCK);
  const proc = Bun.spawn([process.execPath, "--preload", preload, ENTRY, ...args], {
    env: { ...env, ...given.extra },
    stdin: new Blob([given.input ?? ""]),
    stdout: "ignore",
    stderr: "ignore",
  });
  await proc.exited;
  return { code: proc.exitCode, signal: proc.signalCode };
}

test("a program is started, sent a message, read and recorded to its end without waiting for the disk", async () => {
  await inFolder(async (root) => {
    const run = `${root}/run`;
    const args = ["--stream-v2", run, "--adapter", JSON.stringify(TIMED), "--translator", "filter"];
    const program = `read -r said; echo "$said"; exit ${EXIT}`;
    const message = { name: "say", id: "one", payload: { text: `took ${TOOK_MS} ms` } };
    const input = `${JSON.stringify(message)}\n`;

    expect(await onStuckDisk(root, [...args, "--", "/bin/sh", "-c", program], { input })).toEqual({
      code: EXIT,
      signal: null,
    });
    const frames = framesOf(run);
    expect(frames).toContainEqual(expect.objectContaining({ kind: "outcome", actionId: "one" }));
    expect(frames).toContainEqual(
      expect.objectContaining({ kind: "fact", payload: expect.objectContaining({ quantity: TOOK_MS }) }),
    );
    expect(frames.at(-1)).toMatchObject({ kind: "closed", code: EXIT, isSealed: true });
    expect(existsSync(`${run}/usage.json`)).toBe(true);
  });
});

test("a workflow's program is not started before the disk has its record", async () => {
  await inFolder(async (root) => {
    const args = ["--managed-v2", `${root}/run`, "--name", "worker", "--root", root];
    const extra = {
      [SEATD_VARIABLE.managedSource.current]: "stuck",
      [SEATD_VARIABLE.managedAdapter.current]: "raw",
    };
    const ran = await onStuckDisk(root, [...args, "--", "/bin/sh", "-c", `: > ${root}/started`], { extra });

    expect(ran.signal).toBe("SIGKILL");
    expect(existsSync(`${root}/started`)).toBe(false);
  });
});
