import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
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
});
