import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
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

test("a visible descendant has its own sampled lifetime, not a complete scope claim", async () => {
  const root = folder();
  try {
    const dir = `${root}/s`;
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
        "/bin/sleep 1 & wait",
      ],
      { env: {}, stdin: "ignore", stdout: "ignore", stderr: "ignore" },
    );
    expect(await child.exited).toBe(0);
    const rows = openPipeJournalReader(dir)
      .reader.after(0)
      .filter((frame) => frame.kind === "process");
    const direct = rows.find((frame) => frame.coverage === "partial" && frame.event === "started");
    const sampled = rows.find((frame) => frame.coverage === "sampled" && frame.event === "started");
    expect(sampled?.parentPid).toBe(direct?.pid);
    expect(sampled?.command).toContain("sleep");
    expect(rows.some((frame) => frame.pid === sampled?.pid && frame.event === "exited")).toBe(true);
    expect(rows.some((frame) => frame.coverage === "complete")).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
