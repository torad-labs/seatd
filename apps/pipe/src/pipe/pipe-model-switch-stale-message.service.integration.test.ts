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

test("a message that is over without a word of it does not keep a switch waiting", async () => {
  await onSession(
    launchArgsOn(FABLE),
    async (scene) => {
      const { first, host, running, seen } = scene;
      await queueMessage(scene, FABLE);
      first?.say(resultFor("brief-1"));
      first?.say(messageState("brief-1", "completed"));
      first?.say(stateOf("idle"));
      await until(() => seen().includes(stateOf("idle")), "the old program is idle");
      host.send(`${SET_GEMINI}\n`);
      const asked = await answerWhatIsRead(scene);
      // The question is the launcher's own, so Desktop never sees its answer.
      expect(seen().some((line) => line.includes(asked))).toBe(false);
      await until(() => inputOf(host.started[1]).includes(SET_GEMINI), "the replacement read the switch");
      await acceptSwitch(host.started[1], "r-gemini");
      host.started[1]?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
    },
    { firstLines: [BRIEF] },
  );
});

test("a message the program says is running finishes before the switch", async () => {
  await onSession(
    launchArgsOn(FABLE),
    async (scene) => {
      const { first, host, running, seen } = scene;
      await queueMessage(scene, FABLE);
      first?.say(resultFor("brief-1"));
      first?.say(stateOf("running"));
      host.send(`${SET_GEMINI}\n`);
      await answerWhatIsRead(scene);
      expect(host.started).toHaveLength(1);
      first?.say(echoOf(MESSAGE));
      first?.say(resultFor(MESSAGE));
      first?.say(stateOf("idle"));
      await until(() => inputOf(host.started[1]).includes(SET_GEMINI), "the replacement read the switch");
      expect(seen().filter((line) => line.includes('"type":"result"'))).toEqual([
        resultFor("brief-1"),
        resultFor(MESSAGE),
      ]);
      await acceptSwitch(host.started[1], "r-gemini");
      host.started[1]?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
    },
    { firstLines: [BRIEF] },
  );
});

test("a message the program still holds keeps a switch waiting, though it says it is idle between two", async () => {
  await onSession(
    launchArgsOn(FABLE),
    async (scene) => {
      const { first, host, running, seen } = scene;
      await queueMessage(scene, FABLE);
      first?.say(messageState(MESSAGE, "queued"));
      first?.say(resultFor("brief-1"));
      first?.say(messageState("brief-1", "completed"));
      first?.say(stateOf("idle"));
      await until(() => seen().includes(stateOf("idle")), "the old program is between two messages");
      host.send(`${SET_GEMINI}\n`);
      await answerWhatIsRead(scene);
      expect(host.started).toHaveLength(1);
      first?.say(stateOf("running"));
      first?.say(echoOf(MESSAGE));
      first?.say(resultFor(MESSAGE));
      first?.say(messageState(MESSAGE, "completed"));
      await until(() => inputOf(host.started[1]).includes(SET_GEMINI), "the replacement read the switch");
      await acceptSwitch(host.started[1], "r-gemini");
      host.started[1]?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
    },
    { firstLines: [BRIEF] },
  );
});

/** The first message's turn runs to its end, and the program says it is idle. Only then comes more. */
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
