import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { longPath } from "../_long-path.ts";
import { testsOn } from "../_platform-tests.ts";
import { createLinuxProcessFacts } from "./process-facts.adapter.ts";

const SOURCE: string = Bun.fileURLToPath(new URL("_table-threads.c", import.meta.url));
const TABLES = 2;
/** What a table may gain between the count here and the read. */
const ROOM = 16;

testsOn("linux", () => {
  test("a table that many threads share is read once, and a thread's own table is still read", async () => {
    const folder = mkdtempSync("/tmp/seatd-open-files-");
    try {
      const program = `${folder}/threads`;
      const held = `${folder}/held-by-one-thread`;
      const built = Bun.spawn(["cc", "-pthread", "-o", program, SOURCE], { stderr: "inherit" });
      expect(await built.exited).toBe(0);
      await using running = Bun.spawn([program, held], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
      await running.stdout.getReader().read();
      const shared = readdirSync(`/proc/${running.pid}/fd`).length;
      const threads = readdirSync(`/proc/${running.pid}/task`).length;
      const limit = shared * TABLES + ROOM;
      expect(shared * threads).toBeGreaterThan(limit);

      const read = createLinuxProcessFacts().openFiles(running.pid, limit);

      expect(read).toMatchObject({
        kind: "known",
        value: { files: expect.arrayContaining([expect.objectContaining({ path: held, isWritable: true })]) },
      });
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  test("an open file whose path is too long to be said is told without one, beside the others, and its paths alone are unreadable", async () => {
    const folder = mkdtempSync("/tmp/seatd-open-files-");
    const long = longPath();
    const near = `${folder}/near`;
    const far = `${long.folder}/far`;
    const program = 'exec 8>>"$1" 9>>"$2"; echo ready; read -r line';
    const holder = Bun.spawn(["bash", "--norc", "-p", "-c", program, "holder", near, far], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
    });
    try {
      await holder.stdout.getReader().read();
      const held = [near, far].map((path) => statSync(path, { bigint: true }).ino);
      long.lengthen();
      const facts = createLinuxProcessFacts();
      const read = facts.openFiles(holder.pid, ROOM);
      if (read.kind !== "known") {
        throw new Error(`expected known open files, read ${JSON.stringify(read)}`);
      }
      const written = read.value.files.filter((file) => file.isWritable);
      expect(written.map(({ inode }) => inode)).toEqual(held);
      expect(written.map(({ path }) => path)).toEqual([near, undefined]);
      expect(facts.openPaths(holder.pid, ROOM).kind).toBe("unreadable");
    } finally {
      holder.kill("SIGKILL");
      await holder.exited;
      long.remove();
      rmSync(folder, { recursive: true, force: true });
    }
  });
});
