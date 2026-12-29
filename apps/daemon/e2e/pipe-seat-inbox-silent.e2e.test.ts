import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { awaitValue } from "./_awaits.ts";
import { LONG_TEST_TIMEOUT_MS } from "./_cli.ts";
import { createFleetWorld } from "./_fleet.ts";
import { untilReceipt } from "./_inbox-socket.ts";
import { desktopInboxScene, linesRead, startDesktopTurn, transcriptRecords } from "./_pipe-desktop.ts";

/*
 * Native Claude pipe seat Send now when the program says nothing on cancel or says nothing at all: Seatd never
 * writes a second message copy under a new uuid and never refuses the caller.
 */

const SESSION = "5e55a0f0-0000-4000-8000-000000000099";
const WORDS = "Run the deploy check once and report back";
const IGNORE_CANCEL = '{"type":"stand_in","do":"ignoreCancel"}';
const SILENT = '{"type":"stand_in","do":"silent"}';
const BASH = "toolu-e2e-silent-bash";
const RUN_BASH = `{"type":"stand_in","do":"runTool","id":"${BASH}","name":"Bash"}`;

const world = createFleetWorld();
afterEach(world.runAll);

function messageLines(stdout: string): readonly Readonly<Record<string, unknown>>[] {
  return linesRead(stdout).filter((line) => line.type === "user");
}

test(
  "Send now when the program ignores cancel interrupts so the queued copy runs once without writing a second copy",
  async () => {
    const scene = await desktopInboxScene(world, SESSION);
    await scene.desktop.write(IGNORE_CANCEL);
    await startDesktopTurn(scene.daemon, scene.desktop);
    await scene.desktop.write(RUN_BASH);
    await awaitValue(
      scene.daemon,
      async (): Promise<true | undefined> => {
        const records = await transcriptRecords(scene.desktop.transcript);
        return records.some((record) => JSON.stringify(record).includes(BASH)) || undefined;
      },
      { what: "the Bash running in the turn" },
    );

    const id = "m1";
    scene.inbox.send({ id, text: WORDS, from: "chat-app" });
    await untilReceipt(scene.daemon, scene.inbox, { id, receipt: "held", clockSliceMs: 1 });

    scene.inbox.send({ now: id, acceptsQueued: true });
    const answered = await awaitValue(
      scene.daemon,
      () => scene.inbox.heard().find((answer) => answer.now === id),
      { what: "Send now answered" },
    );
    await untilReceipt(scene.daemon, scene.inbox, { id, receipt: "settled" });
    const { stdout } = await scene.desktop.end();
    const records = await transcriptRecords(scene.desktop.transcript);

    expect(answered).toEqual({ now: id, receipt: "done" });
    expect(messageLines(stdout)).toHaveLength(1);
    expect(linesRead(stdout).some((line) => JSON.stringify(line).includes("cancel_async_message"))).toBe(
      true,
    );
    expect(linesRead(stdout).some((line) => JSON.stringify(line).includes(`"tool_use_id":"${BASH}"`))).toBe(
      true,
    );
    expect(linesRead(stdout).some((line) => JSON.stringify(line).includes('"subtype":"interrupt"'))).toBe(
      true,
    );
    const matchingTurns = records.filter(
      (record) => record.type === "user" && JSON.stringify(record).includes(WORDS),
    );
    expect(matchingTurns).toHaveLength(1);
  },
  LONG_TEST_TIMEOUT_MS,
);

test(
  "Send now when the program says nothing at all answers queued and never writes a second message copy",
  async () => {
    const scene = await desktopInboxScene(world, SESSION);
    await scene.desktop.write(SILENT);

    const id = "m1";
    scene.inbox.send({ id, text: WORDS, from: "chat-app" });
    await untilReceipt(scene.daemon, scene.inbox, { id, receipt: "entering" });

    scene.inbox.send({ now: id, acceptsQueued: true });
    const answered = await awaitValue(
      scene.daemon,
      () => scene.inbox.heard().find((answer) => answer.now === id),
      { what: "Send now answered" },
    );
    const { stdout } = await scene.desktop.end();

    expect(answered).toEqual({ now: id, receipt: "queued" });
    expect(messageLines(stdout)).toHaveLength(1);
    expect(linesRead(stdout).some((line) => JSON.stringify(line).includes("cancel_async_message"))).toBe(
      true,
    );
    expect(linesRead(stdout).some((line) => JSON.stringify(line).includes('"subtype":"interrupt"'))).toBe(
      true,
    );
    expect(await transcriptRecords(scene.desktop.transcript)).toEqual([]);
  },
  LONG_TEST_TIMEOUT_MS,
);
