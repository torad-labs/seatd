import {
  BRIEF,
  GEMINI,
  initOf,
  inputOf,
  OLD_ID,
  type onSession,
  PERMISSION_ANSWER,
  PERMISSION_ASK,
  SET_FABLE,
  typed,
} from "./_pipe-clear-scene.ts";
import type { FakeProcess } from "./_pipe-host.ts";
import { SCOPE, until } from "./_pipe-scene.ts";

type Scene = Parameters<Parameters<typeof onSession>[1]>[0];
const MESSAGE = "queued-M";
const LATER = "later-N";
const SET_GEMINI = `{"type":"control_request","request_id":"r-gemini","request":{"subtype":"set_model","model":"${GEMINI}"}}`;

function echoOf(uuid: string): string {
  return `{"type":"user","uuid":"${uuid}","isReplay":true,"session_id":"${OLD_ID}","message":{"role":"user","content":"${uuid}"}}`;
}

function resultFor(uuid: string): string {
  return `{"type":"result","subtype":"success","is_error":false,"session_id":"${OLD_ID}","user_message_uuid":"${uuid}","result":"finished ${uuid}"}`;
}

async function queueMessage(scene: Scene, model = GEMINI): Promise<void> {
  const { first, host, seen } = scene;
  first?.say(initOf(OLD_ID, model));
  await until(() => inputOf(first).includes(BRIEF), "the old program received the brief");
  first?.say(echoOf("brief-1"));
  first?.say(PERMISSION_ASK);
  await until(() => seen().includes(PERMISSION_ASK), "Desktop saw the running turn's question");
  host.send(`${typed("queued task", '"priority":"next",', MESSAGE)}\n`);
  await until(() => inputOf(first).includes(MESSAGE), "M was queued in the old program");
}

// The answer sent after the switch is a barrier: it must still reach the old program while the switch waits.
async function askToSwitch(scene: Scene, switchLine = SET_FABLE): Promise<void> {
  const { host, first } = scene;
  host.send(`${switchLine}\n${PERMISSION_ANSWER}\n`);
  await until(
    () => inputOf(first).includes(PERMISSION_ANSWER),
    "permission answer reached old program despite switch",
  );
}

/** A round trip proves that the old program, not just bytes still draining from its stdout, is live. */
async function oldProgramAnswers(scene: Scene, id: string): Promise<void> {
  const ask = `{"type":"control_request","request_id":"${id}","request":{"subtype":"get_context_usage"}}`;
  const answer = `{"type":"control_response","response":{"subtype":"success","request_id":"${id}"}}`;
  scene.host.send(`${ask}\n`);
  await until(() => inputOf(scene.first).includes(ask), "control request reached old program");
  scene.first?.say(answer);
  await until(() => scene.seen().includes(answer), "Desktop received the control answer");
}

function failNewPrograms(started: FakeProcess, index: number): void {
  if (index === 0) {
    started.moveTo(SCOPE);
  } else {
    started.end({ code: 1, signal: undefined });
  }
}

export type { Scene };
export {
  askToSwitch,
  echoOf,
  failNewPrograms,
  LATER,
  MESSAGE,
  oldProgramAnswers,
  queueMessage,
  resultFor,
  SET_GEMINI,
};
