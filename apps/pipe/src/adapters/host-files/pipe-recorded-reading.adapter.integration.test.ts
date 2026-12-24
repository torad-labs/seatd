import { expect, test } from "bun:test";
import { inFolder, pipe, RUNNER } from "./_driven-scene.ts";
import { filesOf } from "./_journal-scene.ts";
import { framesOf } from "./_managed-launch.ts";
import { openPipeJournalFiles } from "./pipe-journal-store.adapter.ts";

/* What can be done with a journal once its program is gone. */

const DESKTOP_CORPUS = Bun.fileURLToPath(
  new URL("../../../../../fixtures/desktop-cli-protocol/desktop-session.corpus.jsonl", import.meta.url),
);

/** The same journal as it would be had its files been small. */
function inSmallFiles(from: string, directory: string): void {
  const opened = openPipeJournalFiles({ directory, segmentBytes: 1 });
  for (const frame of framesOf(from)) {
    if (frame.kind === "closed") {
      opened.journal.seal(frame.code);
    } else {
      opened.journal.append(frame, { child: frame.child, at: frame.at });
    }
  }
  opened.close();
}

test("after exit, a recording replays as one stream and only cursors past its end are refused", async () => {
  await inFolder(async (root) => {
    const profile = `${root}/profile.json`;
    await Bun.write(profile, JSON.stringify({ pipeAdapter: RUNNER, pipeTranslator: "filter" }));
    const args = ["--stream-v2", `${root}/run`, "--pipe-profile", profile];
    expect((await pipe([...args, "--", "/bin/echo", "loss=2"])).code).toBe(0);
    inSmallFiles(`${root}/run`, `${root}/small`);
    expect(filesOf(`${root}/small`).length).toBeGreaterThan(2);
    const [whole, small] = await Promise.all(
      ["run", "small"].map((name) => pipe(["adapter", "test", profile, `${root}/${name}`, "--conformance"])),
    );
    expect(whole).toMatchObject({ code: 0, said: [{ facts: 1 }] });
    expect(small).toEqual(whole);
    const translated = await pipe(["translator", "test", profile, `${root}/small`]);
    expect(translated.code).toBe(0);
    expect(translated.said).toContainEqual(expect.objectContaining({ kind: "fact" }));
    const count = framesOf(`${root}/run`).length;
    const last = String(count);
    const atEnd = await pipe(["--read-v2", `${root}/run`, "--after", last]);
    expect(atEnd).toEqual({ code: 0, said: [], stderr: "" });
    const beyond = await pipe(["--read-v2", `${root}/run`, "--after", String(count + 1)]);
    expect(beyond.code).toBe(2);
    expect(beyond.stderr).toContain(`ends at ${last}`);
  });
});

test("the saved Desktop corpus replays without divergence in either native mode", async () => {
  for (const name of ["desktop", "passthrough"]) {
    const replayed = await pipe(["translator", "test", name, DESKTOP_CORPUS]);
    expect(replayed, name).toMatchObject({ code: 0, said: [{ divergences: 0 }] });
  }
});
