import { expect, test } from "bun:test";
import {
  BRIEF,
  FABLE,
  initOf,
  inputOf,
  launchArgsOn,
  OLD_ID,
  onSession,
  typed,
} from "./_pipe-clear-scene.ts";
import { until } from "./_pipe-scene.ts";
import {
  echoOf,
  LATER,
  MESSAGE,
  oldProgramAnswers,
  queueMessage,
  resultFor,
  type Scene,
  SET_GEMINI,
} from "./_pipe-switch-queued-scene.ts";
import { acceptSwitch } from "./_pipe-switch-scene.ts";

/*
 * A switch away from Claude Code while the launcher still holds a message for it. The launcher may have missed that
 * the message is over, and Claude Code says nothing more of it, so the launcher asks before it waits.
 */

const ASKED = /"request_id":"(?<id>[^"]+)","request":\{"subtype":"cancel_async_message"/gu;

function stateOf(state: "running" | "idle"): string {
  return `{"type":"system","subtype":"session_state_changed","state":"${state}","session_id":"${OLD_ID}"}`;
}

/** Where the program says a message stands. */
function messageState(uuid: string, state: "queued" | "started" | "completed"): string {
  return JSON.stringify(
    Object.fromEntries([
      ["type", "command_lifecycle"],
      ["command_uuid", uuid],
      ["state", state],
      ["session_id", OLD_ID],
    ]),
  );
}

/** Claude Code answers what it is asked in the order it reads, so what was written before has been read. */
async function answerWhatIsRead({ first, seen }: Scene): Promise<string> {
  const asked = (): string | undefined => [...inputOf(first).matchAll(ASKED)].at(-1)?.groups?.id;
  await until(() => asked() !== undefined, "the old program was asked");
  const id = asked() ?? "";
  first?.say(
    `{"type":"control_response","response":{"subtype":"success","request_id":"${id}","response":{"cancelled":false}}}`,
  );
  first?.say(stateOf("running").replace("running", "compacting"));
  await until(() => seen().some((line) => line.includes("compacting")), "the old program's output was read");
  return id;
}

test("a probe retires silent work only when the program is idle and does not still hold the message", async () => {
  const ended = [resultFor("brief-1"), messageState("brief-1", "completed"), stateOf("idle")];
  const finish = [echoOf(MESSAGE), resultFor(MESSAGE)];
  for (const [label, before, after] of [
    ["idle", ended, []],
    ["running", [resultFor("brief-1"), stateOf("running")], [...finish, stateOf("idle")]],
    [
      "queued",
      [messageState(MESSAGE, "queued"), ...ended],
      [stateOf("running"), ...finish, messageState(MESSAGE, "completed")],
    ],
  ] as const) {
    await onSession(
      launchArgsOn(FABLE),
      async (scene) => {
        const { first, host, running, seen } = scene;
        await queueMessage(scene, FABLE);
        for (const line of before) {
          first?.say(line);
        }
        if (label !== "running") {
          await until(() => seen().includes(stateOf("idle")), "the old program is idle");
        }
        host.send(`${SET_GEMINI}\n`);
        const asked = await answerWhatIsRead(scene);
        expect(
          seen().some((line) => line.includes(asked)),
          label,
        ).toBe(false);
        const started = host.started.length;
        for (const line of after) {
          first?.say(line);
        }
        await until(() => inputOf(host.started[1]).includes(SET_GEMINI), "the replacement read the switch");
        expect(started === 1 || after.length === 0, label).toBe(true);
        const results = seen().filter((line) => line.includes('"type":"result"'));
        expect(results, label).toEqual([
          resultFor("brief-1"),
          ...after.filter((line) => line === resultFor(MESSAGE)),
        ]);
        await acceptSwitch(host.started[1], "r-gemini");
        host.started[1]?.end({ code: 0, signal: undefined });
        expect(await running, label).toBe(0);
      },
      { firstLines: [BRIEF] },
    );
  }
});

async function nextAfterIdle(
  { first, host, seen }: Scene,
  said: readonly string[],
  given: readonly string[],
): Promise<void> {
  first?.say(initOf(OLD_ID, FABLE));
  await until(() => inputOf(first).includes(BRIEF), "the old program received the brief");
  for (const line of [echoOf("brief-1"), ...said, stateOf("idle")]) {
    first?.say(line);
  }
  await until(() => seen().includes(stateOf("idle")), "the old program is idle");
  for (const uuid of given) {
    host.send(`${typed("queued task", '"priority":"next",', uuid)}\n`);
  }
  await until(() => given.every((uuid) => inputOf(first).includes(uuid)), "the old program was given more");
}

test("messages given after the program was last idle keep a switch waiting, though it says nothing of them", async () => {
  await onSession(
    launchArgsOn(FABLE),
    async (scene) => {
      const { first, host, running } = scene;
      const said = [resultFor("brief-1"), messageState("brief-1", "completed")];
      await nextAfterIdle(scene, said, [MESSAGE, LATER]);
      host.send(`${SET_GEMINI}\n`);
      await answerWhatIsRead(scene);
      await oldProgramAnswers(scene, "still-here");
      expect(host.started).toHaveLength(1);
      for (const uuid of [MESSAGE, LATER]) {
        first?.say(echoOf(uuid));
        first?.say(resultFor(uuid));
      }
      await until(() => inputOf(host.started[1]).includes(SET_GEMINI), "the replacement read the switch");
      await acceptSwitch(host.started[1], "r-gemini");
      host.started[1]?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
    },
    { firstLines: [BRIEF] },
  );
});

test("a message the program began and never called completed holds up no later one", async () => {
  await onSession(
    launchArgsOn(FABLE),
    async (scene) => {
      const { first, host, running, seen } = scene;
      await nextAfterIdle(
        scene,
        [messageState("another-1", "started"), resultFor("brief-1")],
        [MESSAGE, LATER],
      );
      first?.say(stateOf("running"));
      first?.say(stateOf("idle"));
      await until(() => seen().filter((line) => line === stateOf("idle")).length === 2, "it is idle again");
      host.send(`${SET_GEMINI}\n`);
      await answerWhatIsRead(scene);
      await until(() => inputOf(host.started[1]).includes(SET_GEMINI), "the replacement read the switch");
      await acceptSwitch(host.started[1], "r-gemini");
      host.started[1]?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
    },
    { firstLines: [BRIEF] },
  );
});

test("taking back the last message the program holds lets a switch go on", async () => {
  await onSession(
    launchArgsOn(FABLE),
    async (scene) => {
      const { first, host, running, seen } = scene;
      const said = [resultFor("brief-1"), messageState("brief-1", "completed")];
      await nextAfterIdle(scene, said, [MESSAGE, LATER]);
      first?.say(messageState(LATER, "queued"));
      first?.say(stateOf("running"));
      first?.say(stateOf("idle"));
      await until(() => seen().filter((line) => line === stateOf("idle")).length === 2, "it is idle again");
      host.send(`${SET_GEMINI}\n`);
      await answerWhatIsRead(scene);
      await oldProgramAnswers(scene, "still-here");
      const withdrawal = `{"type":"control_request","request_id":"w","request":{"subtype":"cancel_async_message","message_uuid":"${LATER}"}}`;
      host.send(`${withdrawal}\n`);
      await until(() => inputOf(first).includes(withdrawal), "the old program was asked to give it back");
      first?.say(
        '{"type":"control_response","response":{"subtype":"success","request_id":"w","response":{"cancelled":true}}}',
      );
      await until(() => inputOf(host.started[1]).includes(SET_GEMINI), "the replacement read the switch");
      await acceptSwitch(host.started[1], "r-gemini");
      host.started[1]?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
    },
    { firstLines: [BRIEF] },
  );
});
