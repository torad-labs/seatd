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

// The runner may be descheduled for longer than a sample interval, and a child for longer than it takes to be told of
// as the shell it was forked from. Keep a real child alive until the journal says it started as `command`, then let its
// parent reap it.
async function untilDescended(path: string, command: string, exited: Promise<number>): Promise<void> {
  const seen = Promise.withResolvers<void>();
  const interval = 25;
  const deadline = 10_000;
  const check = (): void => {
    // The receipt is written after the file is there.
    if (existsSync(`${dirname(path)}/identity.json`)) {
      const frames = openPipeJournalReader(dirname(path)).reader.after(0);
      if (
        frames.some(
          (frame) => frame.kind === "process" && isDescendant(frame) && frame.command?.includes(command),
        )
      ) {
        seen.resolve();
      }
    }
  };
  const limit = setTimeout(() => seen.reject(new Error(`no descendant became ${command}`)), deadline);
  watchFile(path, { interval }, check);
  try {
    check();
    await Promise.race([seen.promise, exited]);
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
    try {
      await untilDescended(`${dir}/journal.ndjson`, "cat", child.exited);
    } finally {
      closeSync(writer);
    }
    expect(await child.exited).toBe(0);
    const rows = openPipeJournalReader(dir)
      .reader.after(0)
      .filter((frame) => frame.kind === "process");
    const direct = rows.find((frame) => frame.coverage === "partial" && frame.event === "started");
    const below = rows.findLast((frame) => isDescendant(frame) && frame.event === "started");
    expect(below?.parentPid).toBe(direct?.pid);
    expect(below?.command).toContain("cat");
    expect(rows.some((frame) => frame.pid === below?.pid && frame.event === "exited")).toBe(true);
    expect(rows.some((frame) => frame.coverage === "complete")).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
