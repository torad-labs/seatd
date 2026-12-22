import { expect, test } from "bun:test";
import {
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  realpathSync,
  rmSync,
  unwatchFile,
  watchFile,
} from "node:fs";
import { dirname } from "node:path";
import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { PEER_PATH } from "../../adapters-v2/_stdio-peer.adapter.ts";
import { openPipeJournalReader } from "./pipe-journal-reader.adapter.ts";

const ENTRY = Bun.fileURLToPath(new URL("../../main.ts", import.meta.url));

function folder(): string {
  return mkdtempSync(`${realpathSync("/tmp")}/pvg-`);
}

test("uncertain external initialization never enables the owner socket", async () => {
  const root = folder();
  try {
    const dir = `${root}/s`;
    const adapter = JSON.stringify({
      kind: "executable",
      argv: [process.execPath, PEER_PATH, "unconfirmed"],
    });
    const launched = Bun.spawn(
      [process.execPath, ENTRY, "--managed-v2", dir, "--name", "worker", "--root", root, "--", "/bin/cat"],
      {
        env: { [SEATD_VARIABLE.managedAdapter.current]: adapter },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(await launched.exited).toBe(1);
    const { reader } = openPipeJournalReader(dir);
    expect(reader.identity().driverGeneration).toBe(0);
    expect(reader.health().hasGap).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** Found by looking, or told of by a host that says what starts and ends. */
function isDescendant({ coverage }: { readonly coverage?: string }): boolean {
  return coverage === "sampled" || coverage === "events";
}

/** Whether the frame says a descendant runs `command`. One found by looking keeps the name it was first seen with. */
function isStartOf(frame: PipeStreamV2Frame, command: string): boolean {
  return (
    frame.kind === "process" &&
    frame.event === "started" &&
    isDescendant(frame) &&
    (frame.coverage === "sampled" || frame.command.includes(command))
  );
}

// The runner may be descheduled for longer than a sample interval, and a child for longer than it takes to be told of
// as the shell it was forked from. Keep a real child alive until the journal says it started as `command`, then let its
// parent reap it. Gives what the journal said of processes while the child was kept.
async function untilDescended(
  path: string,
  command: string,
  exited: Promise<number>,
): Promise<readonly PipeStreamV2Frame[]> {
  const seen = Promise.withResolvers<readonly PipeStreamV2Frame[]>();
  const interval = 25;
  const deadline = 10_000;
  const check = (): void => {
    // The receipt is written after the file is there.
    if (existsSync(`${dirname(path)}/identity.json`)) {
      const frames = openPipeJournalReader(dirname(path)).reader.after(0);
      if (frames.some((frame) => isStartOf(frame, command))) {
        seen.resolve(frames.filter((frame) => frame.kind === "process"));
      }
    }
  };
  const limit = setTimeout(() => seen.reject(new Error(`no descendant became ${command}`)), deadline);
  watchFile(path, { interval }, check);
  try {
    check();
    return await Promise.race([seen.promise, exited.then(() => [])]);
  } finally {
    clearTimeout(limit);
    unwatchFile(path, check);
  }
}

test("a descendant has its own lifetime, whether told of or found, and is no complete scope claim", async () => {
  const root = folder();
  try {
    const dir = `${root}/s`;
    const gate = `${root}/gate`;
    await Bun.$`mkfifo -m 600 ${gate}`.quiet();
    const writer = openSync(gate, "r+");
    const child = Bun.spawn(
      [
        process.execPath,
        ENTRY,
        "--managed-v2",
        dir,
        "--name",
        "sample",
        "--root",
        root,
        "--",
        "/bin/sh",
        "-c",
        '/bin/cat < "$1" & wait',
        "sample",
        gate,
      ],
      { env: {}, stdin: "ignore", stdout: "ignore", stderr: "ignore" },
    );
    let whileKept: readonly PipeStreamV2Frame[] = [];
    try {
      whileKept = await untilDescended(`${dir}/journal.ndjson`, "cat", child.exited);
    } finally {
      closeSync(writer);
    }
    expect(await child.exited).toBe(0);
    const rows = openPipeJournalReader(dir)
      .reader.after(0)
      .filter((frame) => frame.kind === "process");
    const direct = rows.find((frame) => frame.coverage === "partial" && frame.event === "started");
    const below = rows.findLast((frame) => isStartOf(frame, "cat"));
    expect(below?.parentPid).toBe(direct?.pid);
    // It is told of as ended once, after it was let go.
    const isEnd = (frame: PipeStreamV2Frame): boolean =>
      frame.kind === "process" && frame.event === "exited" && frame.pid === below?.pid;
    expect(whileKept).not.toBeEmpty();
    expect(whileKept.filter(isEnd)).toEqual([]);
    expect(rows.filter(isEnd)).toHaveLength(1);
    expect(rows.some((frame) => frame.coverage === "complete")).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
