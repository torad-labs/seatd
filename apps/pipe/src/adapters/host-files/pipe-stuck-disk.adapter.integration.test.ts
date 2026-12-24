import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readdirSync, type Stats, statSync } from "node:fs";
import type { Fields } from "@seatd/protocol/pipe-interfaces.types";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { CATALOG, inFolder, RUNNER } from "./_driven-scene.ts";
import { ENTRY, env, framesOf } from "./_managed-launch.ts";

/* What a program waits for the disk to have, which other programs can keep busy for seconds on end. */

// Each runs the launcher from its source, and one fills a journal file, which takes long on a busy machine.
const TEST_TIMEOUT_MS = 60_000;
setDefaultTimeout(TEST_TIMEOUT_MS);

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
    cwd: root,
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

async function marksIn(path: string): Promise<readonly Mark[]> {
  const lines = (await Bun.file(path).text()).trimEnd().split("\n");
  return lines.map((line) => JSON.parse(line));
}

/** Runs a program whose syncs are noted, and tells them in their order. */
async function onNotedDisk(
  root: string,
  args: readonly string[],
  extra: Readonly<Record<string, string>>,
): Promise<{ readonly ran: Ran; readonly syncs: readonly Mark[] }> {
  const path = `${root}/synced`;
  const ran = await onDisk(noted(path), root, args, { extra });
  return { ran, syncs: await marksIn(path) };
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

test("the disk has a workflow's record before the program starts, each fact as it comes, and all at the end", async () => {
  await inFolder(async (root) => {
    const run = `${root}/run`;
    const args = ["--managed-v2", run, "--name", "worker", "--root", root];
    // First the program notes the files of its record, and then what the disk has. Temporary files are nothing yet, and
    // the locks, which are files on macOS, hold nothing.
    const listed = "find run -type f ! -name '*.tmp' ! -name '*.lock' -exec ls -i {} +";
    const program = `${listed} > files; cp synced before; echo "took ${TOOK_MS} ms"`;
    const extra = managedBy(JSON.stringify(TIMED));
    const { ran, syncs } = await onNotedDisk(root, [...args, "--", "/bin/sh", "-c", program], extra);

    expect(ran).toEqual({ code: 0, signal: null });
    const files = (await Bun.file(`${root}/files`).text()).trimEnd().split("\n");
    expect(files.length).toBeGreaterThan(1);
    const before = new Set((await marksIn(`${root}/before`)).map(({ ino }) => ino));
    expect(files.filter((line) => !before.has(Number.parseInt(line, 10)))).toEqual([]);

    const journal = `${run}/journal.ndjson`;
    const facts = await lengthsWithFacts(journal);
    expect(facts.length).toBeGreaterThan(1);
    const atTheEnd = markOf(journal);
    expect(syncs.filter((mark) => mark.ino === atTheEnd.ino).map(({ size }) => size)).toEqual(
      expect.arrayContaining([...facts]),
    );

    const names = readdirSync(run).filter(
      (name) => !name.endsWith(".lock") && statSync(`${run}/${name}`).isFile(),
    );
    expect(syncs).toEqual(expect.arrayContaining(names.map((name) => markOf(`${run}/${name}`))));
  });
});

test("any other program waits for the disk only when a file of its journal is full", async () => {
  await inFolder(async (root) => {
    const program = ["/bin/sh", "-c", `head -c ${MORE_THAN_A_FILE} /dev/zero | tr '\\0' x`];
    const extra = Object.fromEntries([["HOME", root]]);
    const { ran, syncs } = await onNotedDisk(root, ["--", ...program], extra);

    expect(ran).toEqual({ code: 0, signal: null });
    const kept = `${root}/.seatd-pipes`;
    const [source, note] = readdirSync(kept).sort();
    expect(note).toBe("sweep.json");
    expect(syncs).toEqual([markOf(`${kept}/${source}/journal.ndjson`)]);
  });
});
