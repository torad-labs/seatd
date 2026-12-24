import { expect, test } from "bun:test";
import { existsSync, readdirSync, type Stats, statSync } from "node:fs";
import type { Fields } from "@seatd/protocol/pipe-interfaces.types";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { CATALOG, inFolder, RUNNER } from "./_driven-scene.ts";
import { ENTRY, env, framesOf } from "./_managed-launch.ts";

/* What a program waits for the disk to have, which other programs can keep busy for seconds on end. */

const EXIT = 7;
const TOOK_MS = 70;
const MORE_THAN_A_FILE = 17_000_000;
/** The runtime's sync, replaced before anything loads. Nothing comes after a call that never returns, so it all ends. */
const STUCK = 'require("node:fs").fsyncSync = () => process.kill(process.pid, "SIGKILL");\n';
/** The runtime's sync, which only notes the file it is for as that is then. */
function noted(path: string): string {
  return `const fs = require("node:fs");
fs.fsyncSync = (fd) => {
  const { ino, size, mtimeMs } = fs.fstatSync(fd);
  fs.appendFileSync(${JSON.stringify(path)}, JSON.stringify({ ino, size, mtimeMs }) + "\\n");
};
`;
}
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

async function onDisk(
  sync: string,
  root: string,
  args: readonly string[],
  given: { readonly input?: string; readonly extra?: Readonly<Record<string, string>> } = {},
): Promise<Ran> {
  const preload = `${root}/sync.ts`;
  await Bun.write(preload, sync);
  const proc = Bun.spawn([process.execPath, "--preload", preload, ENTRY, ...args], {
    env: { ...env, ...given.extra },
    stdin: new Blob([given.input ?? ""]),
    stdout: "ignore",
    stderr: "ignore",
  });
  await proc.exited;
  return { code: proc.exitCode, signal: proc.signalCode };
}

/** What a daemon starts a workflow's program with. */
function managedBy(adapter: string): Readonly<Record<string, string>> {
  return {
    [SEATD_VARIABLE.managedSource.current]: "stuck",
    [SEATD_VARIABLE.managedAdapter.current]: adapter,
  };
}

/** A file as it is now. One written to since, or another one under its name, is marked otherwise. */
type Mark = Pick<Stats, "ino" | "size" | "mtimeMs">;

function markOf(path: string): Mark {
  const { ino, size, mtimeMs } = statSync(path);
  return { ino, size, mtimeMs };
}

/** Runs a program whose syncs are noted, and tells them in their order. */
async function onNotedDisk(
  root: string,
  args: readonly string[],
  extra: Readonly<Record<string, string>> = {},
): Promise<{ readonly ran: Ran; readonly syncs: readonly Mark[] }> {
  const path = `${root}/synced`;
  const ran = await onDisk(noted(path), root, args, { extra });
  const lines = (await Bun.file(path).text()).trimEnd().split("\n");
  return { ran, syncs: lines.map((line) => JSON.parse(line)) };
}

/** How long a journal was with each fact in it, and with its end. */
async function lengthsWithFacts(path: string): Promise<readonly number[]> {
  const lengths: number[] = [];
  let length = 0;
  for (const line of (await Bun.file(path).text()).trimEnd().split("\n")) {
    length += line.length + 1;
    if (["fact", "closed"].includes(JSON.parse(line).kind)) {
      lengths.push(length);
    }
  }
  return lengths;
}

test("a program is started, sent a message, read and recorded to its end without waiting for the disk", async () => {
  await inFolder(async (root) => {
    const run = `${root}/run`;
    const args = ["--stream-v2", run, "--adapter", JSON.stringify(TIMED), "--translator", "filter"];
    const program = `read -r said; echo "$said"; exit ${EXIT}`;
    const message = { name: "say", id: "one", payload: { text: `took ${TOOK_MS} ms` } };
    const input = `${JSON.stringify(message)}\n`;

    expect(await onDisk(STUCK, root, [...args, "--", "/bin/sh", "-c", program], { input })).toEqual({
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
    const extra = managedBy("raw");
    const program = ["/bin/sh", "-c", `: > ${root}/started`];
    const ran = await onDisk(STUCK, root, [...args, "--", ...program], { extra });

    expect(ran.signal).toBe("SIGKILL");
    expect(existsSync(`${root}/started`)).toBe(false);
  });
});

test("the disk has a workflow's facts before anybody can act on them, and all of the record at the end", async () => {
  await inFolder(async (root) => {
    const run = `${root}/run`;
    const args = ["--managed-v2", run, "--name", "worker", "--root", root];
    const program = ["/bin/sh", "-c", `echo "took ${TOOK_MS} ms"`];
    const extra = managedBy(JSON.stringify(TIMED));
    const { ran, syncs } = await onNotedDisk(root, [...args, "--", ...program], extra);

    expect(ran).toEqual({ code: 0, signal: null });
    const journal = `${run}/journal.ndjson`;
    const facts = await lengthsWithFacts(journal);
    expect(facts.length).toBeGreaterThan(1);
    const { ino } = markOf(journal);
    expect(syncs.filter((mark) => mark.ino === ino).map(({ size }) => size)).toEqual(
      expect.arrayContaining([...facts]),
    );
    const files = readdirSync(run, { withFileTypes: true }).filter((entry) => entry.isFile());
    const unsynced = files.filter(({ name }) => {
      const mark = markOf(`${run}/${name}`);
      return !syncs.some((synced) => Bun.deepEquals(synced, mark));
    });
    expect(unsynced.map(({ name }) => name)).toEqual([]);
  });
});

test("any other program waits for the disk only when a file of its journal is full", async () => {
  await inFolder(async (root) => {
    const run = `${root}/run`;
    const program = ["/bin/sh", "-c", `head -c ${MORE_THAN_A_FILE} /dev/zero | tr '\\0' x`];
    const { ran, syncs } = await onNotedDisk(root, ["--stream-v2", run, "--", ...program]);

    expect(ran).toEqual({ code: 0, signal: null });
    expect(syncs).toEqual([markOf(`${run}/journal.ndjson`)]);
  });
});
