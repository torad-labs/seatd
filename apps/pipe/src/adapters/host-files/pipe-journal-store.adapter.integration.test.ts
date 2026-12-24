import { expect, test } from "bun:test";
import {
  appendFileSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import {
  type JournalContractOpenOptions,
  runPipeJournalContract,
} from "../../stream-v2/pipe-journal.contract.ts";
import { PRIVATE_DIR_MODE, PRIVATE_FILE_MODE } from "./pipe-journal-dir.adapter.ts";
import { openPipeJournalReader } from "./pipe-journal-reader.adapter.ts";
import { openPipeJournalFiles } from "./pipe-journal-store.adapter.ts";

const MODE_MASK = 0o1000;
const PID = 9001;
const SEQ_FOUR = 4;
const TIME_10 = 10;
const TIME_20 = 20;
const TIME_40 = 40;
const TIME_50 = 50;

function makeTempRoot(): { readonly root: string; dispose(): void } {
  const root = realpathSync(mkdtempSync("/tmp/pipe-v2-journal-"));
  return {
    root,
    dispose: (): void => rmSync(root, { recursive: true, force: true }),
  };
}

runPipeJournalContract("host-files", {
  open: (options?: JournalContractOpenOptions) => {
    const sandbox = makeTempRoot();
    const opened = openPipeJournalFiles({
      directory: `${sandbox.root}/journal`,
      ...(options?.source !== undefined && { source: options.source }),
      ...(options?.failAppend !== undefined && { failAppend: options.failAppend }),
    });
    return {
      journal: opened.journal,
      dispose: (): void => {
        opened.close();
        sandbox.dispose();
      },
    };
  },
});

test("durable file journal creates 0700 directory and 0600 files, and refuses symlinked paths", () => {
  const sandbox = makeTempRoot();
  try {
    const dir = `${sandbox.root}/j1`;
    const opened = openPipeJournalFiles({ directory: dir, source: "src-perm", seat: "seat-a" });
    try {
      expect(lstatSync(dir).mode % MODE_MASK).toBe(PRIVATE_DIR_MODE);
      expect(lstatSync(opened.paths.journalFile).mode % MODE_MASK).toBe(PRIVATE_FILE_MODE);
      expect(lstatSync(opened.paths.identityFile).mode % MODE_MASK).toBe(PRIVATE_FILE_MODE);
      symlinkSync(dir, `${sandbox.root}/link`);
      expect(() => openPipeJournalFiles({ directory: `${sandbox.root}/link/nested` })).toThrow();
      expect(() => openPipeJournalReader(`${sandbox.root}/link`)).toThrow();
    } finally {
      opened.close();
    }
  } finally {
    sandbox.dispose();
  }
});

test("durable file journal truncates a torn tail at the last whole LF-terminated frame and commits an explicit gap", () => {
  const sandbox = makeTempRoot();
  try {
    const dir = `${sandbox.root}/torn`;
    const first = openPipeJournalFiles({ directory: dir, source: "src-crash" });
    first.journal.append(
      { kind: "output", descriptor: "stdout", text: "first\n" },
      { child: 1, at: TIME_10 },
    );
    first.journal.append(
      { kind: "output", descriptor: "stdout", text: "second\n" },
      { child: 1, at: TIME_20 },
    );
    first.close();

    const validLength = readFileSync(first.paths.journalFile).byteLength;
    const tornTail = '{"v":2,"source":"src-crash","child":1,"seq":3,"at":30,"kind":"output"';
    const tornBytes = new TextEncoder().encode(tornTail).byteLength;
    appendFileSync(first.paths.journalFile, tornTail, "utf8");

    const beforeRecovery = openPipeJournalReader(dir);
    expect(beforeRecovery.recovery.truncatedBytes).toBe(tornBytes);
    expect(beforeRecovery.reader.after(0).map((frame) => frame.seq)).toEqual([1, 2]);

    const recovered = openPipeJournalFiles({ directory: dir, isExisting: true });
    try {
      expect(recovered.recovery.truncatedBytes).toBe(tornBytes);
      expect(recovered.recovery.gapFrame).toMatchObject({
        seq: 3,
        kind: "gap",
        reason: "torn-tail",
        stream: "journal",
        lostBytes: tornBytes,
      });
      expect(readFileSync(first.paths.journalFile).byteLength).toBeGreaterThan(validLength);
      const next = recovered.journal.append(
        { kind: "output", descriptor: "stdout", text: "after-recovery\n" },
        { child: 1, at: TIME_40 },
      );
      expect(next).toMatchObject({ ok: true, frame: { seq: SEQ_FOUR } });
      expect(recovered.journal.seal(0, { at: TIME_50 }).ok).toBe(true);
    } finally {
      recovered.close();
    }

    const afterRecovery = openPipeJournalReader(dir);
    expect(afterRecovery.recovery.truncatedBytes).toBe(0);
    expect(afterRecovery.reader.after(0).map((frame) => frame.kind)).toEqual([
      "output",
      "output",
      "gap",
      "output",
      "closed",
    ]);
    expect(afterRecovery.reader.identity().isSealed).toBe(false);
    expect(afterRecovery.reader.identity().health).toBe("closedUnsealed");
  } finally {
    sandbox.dispose();
  }
});

test("durable file journal refuses what is no frame, and the loss leaves a gap while input is still admitted", () => {
  const sandbox = makeTempRoot();
  try {
    const opened = openPipeJournalFiles({ directory: `${sandbox.root}/j3`, source: "src-no-frame" });
    try {
      const { journal } = opened;
      // An output frame names the child that wrote it, and no child has started.
      expect(journal.append({ kind: "output", descriptor: "stdout", text: "lost" })).toEqual({
        ok: false,
        reason: "not a Pipe Stream v2 frame",
      });
      expect(journal.canAdmitInput()).toBe(true);
      expect(journal.seal(0).ok).toBe(true);
      expect(journal.after(0).map((frame) => frame.kind)).toEqual(["gap", "closed"]);
    } finally {
      opened.close();
    }
  } finally {
    sandbox.dispose();
  }
});

test("durable file journal persists unhealthy status in identity.json on simulated full-disk append failure", () => {
  const sandbox = makeTempRoot();
  try {
    const dir = `${sandbox.root}/diskfull`;
    let isDiskFull = false;
    const unhealthyReasons: string[] = [];
    const opened = openPipeJournalFiles({
      directory: dir,
      source: "src-disk",
      failAppend: () => {
        if (isDiskFull) {
          return { reason: "ENOSPC", isPersistent: true };
        }
      },
      onUnhealthy: (reason: string): void => {
        unhealthyReasons.push(reason);
      },
    });
    try {
      expect(
        opened.journal.append(
          {
            kind: "process",
            event: "started",
            pid: PID,
            parentPid: null,
            command: "cmd",
            coverage: "complete",
          },
          { child: 1, at: TIME_10 },
        ).ok,
      ).toBe(true);
      isDiskFull = true;
      const failed = opened.journal.append(
        { kind: "output", descriptor: "stdout", text: "lost\n" },
        { child: 1, at: TIME_20 },
      );
      expect(failed).toEqual({ ok: false, reason: "ENOSPC" });
      expect(opened.journal.canAdmitInput()).toBe(false);
      expect(unhealthyReasons).toEqual(["ENOSPC"]);
    } finally {
      opened.close();
    }
    const post = openPipeJournalReader(dir);
    expect(post.reader.identity().health).toBe("unhealthy");
    expect(post.reader.identity().isSealed).toBe(false);
  } finally {
    sandbox.dispose();
  }
});
