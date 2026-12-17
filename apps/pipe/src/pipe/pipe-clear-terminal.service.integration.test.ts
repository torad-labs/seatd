import { expect, test } from "bun:test";
import {
  answerDrain,
  CLEAR_UUID,
  GEMINI,
  initOf,
  inputOf,
  launchArgsOn,
  OLD_ID,
  onSession,
  SET_FABLE,
  typed,
} from "./_pipe-clear-scene.ts";
import { control, type Scene } from "./_pipe-drain-scene.ts";
import { PROGRAM_EXIT, until } from "./_pipe-scene.ts";

const AFTER_CLEAR = control("barrier", "get_context_usage");
const REAL_REPLY = '{"type":"control_response","response":{"subtype":"success","request_id":"barrier"}}';
const LATER = "later-message";
const DRAIN_ID = /"request_id":"(?<id>[^"]+)"/u;

async function startClear(scene: Scene, more: readonly string[] = []): Promise<void> {
  scene.first?.say(initOf(OLD_ID, GEMINI));
  await until(() => scene.seen().includes(initOf(OLD_ID, GEMINI)), "old conversation visible");
  scene.host.send([typed("/clear"), ...more, AFTER_CLEAR, ""].join("\n"));
  await until(
    () => inputOf(scene.first).includes(AFTER_CLEAR),
    "control following held input reached the old program",
  );
}

function endOld(scene: Scene): void {
  scene.first?.closeInput();
  scene.first?.end({ code: PROGRAM_EXIT, signal: undefined });
}

function results(scene: Scene): readonly string[] {
  return scene.seen().filter((line) => line.includes('"type":"result"'));
}

async function closeCaller(scene: Scene): Promise<void> {
  scene.host.send("");
  scene.host.close();
  await until(() => !scene.host.isReadingCaller(), "the caller reader finished");
}

test("terminal stdout precedes the failed clear and held lines; the private receipt never reaches Desktop", async () => {
  await onSession(launchArgsOn(GEMINI), async (scene) => {
    await startClear(scene, [typed("later", "", LATER), SET_FABLE]);
    const inquiry = inputOf(scene.first)
      .split("\n")
      .find((line) => line.includes("seatd_drain_before_replace"));
    const id = DRAIN_ID.exec(inquiry ?? "")?.groups?.id;
    expect(id).toBeDefined();
    scene.first?.say(REAL_REPLY);
    scene.first?.say(
      `{"type":"control_response","response":{"subtype":"success","request_id":"${id}","response":{"drained":true}}}`,
    );
    endOld(scene);
    expect(await scene.running).toBe(PROGRAM_EXIT);
    await closeCaller(scene);
    const fromReply = scene.seen().slice(scene.seen().indexOf(REAL_REPLY));
    expect(fromReply).toEqual([
      REAL_REPLY,
      expect.stringContaining(CLEAR_UUID),
      expect.stringContaining(LATER),
      expect.stringContaining('"request_id":"r-fable"'),
    ]);
    expect(fromReply[1]).toContain("not cleared");
    expect(fromReply[2]).toContain("not sent");
    expect(fromReply[3]).toContain('"subtype":"error"');
    expect(scene.seen().join("\n")).not.toContain("conversation_reset");
    expect(scene.diagnostics.join("\n")).not.toContain("EPIPE");
    expect(scene.host.started).toHaveLength(1);
  });
});

test("closing caller input answers the clear without declaring the still-speaking program dead", async () => {
  await onSession(launchArgsOn(GEMINI), async (scene) => {
    await startClear(scene);
    scene.host.close();
    await until(() => results(scene).length === 1, "clear answered before child exit");
    await answerDrain(scene.first);
    scene.first?.say(REAL_REPLY);
    await until(
      () => scene.seen().includes(REAL_REPLY),
      "Desktop still receives the real reply after stdin EOF",
    );
    endOld(scene);
    expect(await scene.running).toBe(PROGRAM_EXIT);
    expect(results(scene)).toEqual([expect.stringContaining("not cleared")]);
    expect(results(scene)[0]).toContain(CLEAR_UUID);
    expect(scene.seen().join("\n")).not.toContain('"drained"');
    expect(scene.host.started).toHaveLength(1);
  });
});

test("a failed inquiry write leaves one identified clear error, not a reset", async () => {
  await onSession(launchArgsOn(GEMINI), async (scene) => {
    scene.first?.say(initOf(OLD_ID, GEMINI));
    await until(() => scene.seen().includes(initOf(OLD_ID, GEMINI)), "old conversation visible");
    scene.first?.closeInput();
    scene.host.send(`${typed("/clear")}\n`);
    await until(() => scene.diagnostics.some((line) => line.includes("EPIPE")), "the inquiry write failed");
    endOld(scene);
    expect(await scene.running).toBe(PROGRAM_EXIT);
    expect(results(scene)).toEqual([expect.stringContaining("not cleared")]);
    expect(results(scene)[0]).toContain(CLEAR_UUID);
    expect(scene.seen().join("\n")).not.toContain("conversation_reset");
    expect(scene.host.started).toHaveLength(1);
  });
});

test("a confirmed clear cannot replace an exited program after its session-record read returns", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let armed = false;
  await onSession(
    launchArgsOn(GEMINI),
    async (scene) => {
      await startClear(scene);
      armed = true;
      await answerDrain(scene.first);
      await entered.promise;
      endOld(scene);
      expect(await scene.running).toBe(PROGRAM_EXIT);
      expect(results(scene)).toEqual([expect.stringContaining(CLEAR_UUID)]);
      expect(results(scene)[0]).toContain("not cleared");
      release.resolve();
      await closeCaller(scene);
      expect(scene.host.started).toHaveLength(1);
      expect(scene.seen().join("\n")).not.toContain("conversation_reset");
    },
    {
      beforeRecordRead: (): Promise<void> => {
        if (armed) {
          entered.resolve();
          return release.promise;
        }
        return Promise.resolve();
      },
    },
  );
});
