import { expect, test } from "bun:test";
import { makePrivateFolderSync, removeFolderSync } from "./check-files.adapter.ts";

/*
 * The files seatd-pipe creates by an open, in a folder that is there, under a umask that takes the owner's write bit.
 * Each is created by one process and opened again by the next, as a detached check's log is by the next triggered
 * run, a transcript by the next append and a private record by its next write. This protects that each is created
 * 0600 whatever the umask, so the next open succeeds; and that an append through a link to a file not made yet makes
 * that file, at 0600, as an open that creates does.
 */

const HARSH_UMASK = "277";
const OWNER_ONLY = 0o600;
const PERMISSION_BITS = 0o777;
const ADAPTERS = Bun.fileURLToPath(new URL(".", import.meta.url));

/** Creates each file, as the first process does. */
const CREATE = `
import { appendFileTextSync, openToAppendSync } from "${ADAPTERS}append-file.adapter.ts";
import { appendPrivateRecordSync } from "${ADAPTERS}private-record.adapter.ts";
import { closeSync } from "node:fs";
const folder = process.env.OWNED_FOLDER;
closeSync(openToAppendSync(folder + "/check.log"));
appendFileTextSync(folder + "/transcript.jsonl", "first\\n");
appendFileTextSync(folder + "/linked.jsonl", "first\\n");
closeSync(openToAppendSync(folder + "/linked.log"));
const made = appendPrivateRecordSync({ folders: [folder], path: folder + "/record" }, { text: "first\\n", making: "either" });
if (made.kind !== "written") throw new Error(JSON.stringify(made));
`;

/** Opens each again and writes to it, as the next process does. */
const REOPEN = `
import { appendFileTextSync, openToAppendSync } from "${ADAPTERS}append-file.adapter.ts";
import { appendPrivateRecordSync } from "${ADAPTERS}private-record.adapter.ts";
import { closeSync } from "node:fs";
const folder = process.env.OWNED_FOLDER;
closeSync(openToAppendSync(folder + "/check.log"));
appendFileTextSync(folder + "/transcript.jsonl", "second\\n");
appendFileTextSync(folder + "/linked.jsonl", "second\\n");
const kept = appendPrivateRecordSync({ folders: [folder], path: folder + "/record" }, { text: "second\\n", making: "kept" });
if (kept.kind !== "written") throw new Error(JSON.stringify(kept));
`;

/** Runs `source` in its own process under the harsh umask, in `folder`; its exit code and what it said went wrong. */
async function underHarshUmask(
  source: string,
  folder: string,
): Promise<{ readonly code: number; readonly err: string }> {
  const run = Bun.spawn(["sh", "-c", `umask ${HARSH_UMASK} && exec "$0" -e "$1"`, process.execPath, source], {
    env: { ...Bun.env, ...Object.fromEntries([["OWNED_FOLDER", folder]]) },
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });
  const [err, code] = await Promise.all([new Response(run.stderr).text(), run.exited]);
  return { code, err };
}

async function modeOf(path: string): Promise<number> {
  const stats = await Bun.file(path).stat();
  return stats.mode % (PERMISSION_BITS + 1);
}

test("each file seatd-pipe creates is its owner's to read and write under a umask that takes the write bit", async () => {
  const folder = makePrivateFolderSync(Bun.env.TMPDIR ?? "/tmp", "seatd-owned-file-test-");
  try {
    // Links to files not made yet, one by a relative name and one by its whole path.
    await Bun.$`ln -s linked-target.jsonl ${folder}/linked.jsonl && ln -s ${folder}/linked-target.log ${folder}/linked.log`;
    const created = await underHarshUmask(CREATE, folder);
    const reopened = await underHarshUmask(REOPEN, folder);

    expect([created, reopened]).toEqual([
      { code: 0, err: "" },
      { code: 0, err: "" },
    ]);
    const files = ["check.log", "transcript.jsonl", "record", "linked-target.jsonl", "linked-target.log"].map(
      (name) => `${folder}/${name}`,
    );
    expect(await Promise.all(files.map(modeOf))).toEqual(files.map(() => OWNER_ONLY));
    expect(await Bun.file(`${folder}/transcript.jsonl`).text()).toBe("first\nsecond\n");
    expect(await Bun.file(`${folder}/linked-target.jsonl`).text()).toBe("first\nsecond\n");
  } finally {
    removeFolderSync(folder);
  }
});
