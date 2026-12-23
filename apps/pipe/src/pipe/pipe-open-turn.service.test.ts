import { expect, test } from "bun:test";
import { pipeBindings } from "../composition/pipe-bindings.ts";
import { createProgram, createSeat, settle } from "./_pipe-watch-seat.ts";
import { createOpenTurnWatch } from "./pipe-open-turn.service.ts";
import { createStdoutRelay } from "./pipe-stdout-relay.service.ts";

/*
 * Behavior tests for a model switch that replaces a pipe seat's program while its turn runs: Desktop is told the
 * turn ended, after the stopped program's last line, so the next message is taken instead of queued behind a turn
 * that no longer exists. A turn that ended on its own, and a seat's first program, get nothing added.
 */

const SHORT_GRACE_MS = 25;
const ASSISTANT_LINE = '{"type":"assistant","message":{"role":"assistant","content":[]},"session_id":"s-1"}';
const RESULT_LINE = '{"type":"result","subtype":"success","is_error":false,"session_id":"s-1"}';
const INIT_LINE = '{"type":"system","subtype":"init","session_id":"s-1"}';

test("replacement adds an error and idle only for an open turn, not after a real result", async () => {
  const seat = createSeat();
  const first = createProgram(1);
  const second = createProgram(2);
  seat.attach(first);
  first.say(INIT_LINE);
  const message = '{"session_id":"s-1","message":{"role":"assistant","content":[]},"type":"assistant"}';
  first.say(message);
  await settle();
  first.stop();
  seat.attach(second);
  await settle();
  second.say(INIT_LINE);
  second.say(ASSISTANT_LINE);
  second.say(RESULT_LINE);
  await settle();

  const [init, assistant, ended, idle, ...afterSwitch] = seat.lines();
  expect([init, assistant]).toEqual([INIT_LINE, message]);
  expect(ended).toStartWith('{"type":"result","subtype":"error_during_execution","is_error":true');
  expect(ended).toContain("This turn was stopped to switch models.");
  expect(ended).toContain('"session_id":"s-1"');
  expect(idle).toStartWith('{"type":"system","subtype":"session_state_changed","state":"idle"');
  expect(afterSwitch).toEqual([INIT_LINE, ASSISTANT_LINE, RESULT_LINE]);

  const result = '{"session_id":"s-1","is_error":false,"subtype":"success","type":"result"}';
  const before = seat.lines();
  second.say(ASSISTANT_LINE);
  second.say(result);
  await settle();
  second.stop();
  const thirdPid = 3;
  const third = createProgram(thirdPid);
  seat.attach(third);
  await settle();
  third.say(INIT_LINE);
  await settle();
  expect(seat.lines()).toEqual([...before, ASSISTANT_LINE, result, INIT_LINE]);
});

test("bounds draining an outgoing child whose stdout is held open by a lingering grandchild", async () => {
  const written: string[] = [];
  let watch: ReturnType<typeof createOpenTurnWatch> | undefined;
  const stdout = createStdoutRelay(
    (bytes: Uint8Array): void => {
      written.push(new TextDecoder().decode(bytes));
    },
    { onLine: (line: string): void => watch?.onChildLine(line) },
  );
  watch = createOpenTurnWatch(stdout, {
    frames: pipeBindings.process.desktop.frames,
    uuid: () => "uuid-grandchild",
    drainGraceMs: SHORT_GRACE_MS,
  });

  const first = createProgram(1);
  const second = createProgram(2);
  watch.attach(first.child);
  first.say(INIT_LINE);
  first.say(ASSISTANT_LINE);
  await settle();

  // Do NOT close `first` stdout (simulating a lingering grandchild holding the FD open).
  watch.attach(second.child);
  second.say(RESULT_LINE);
  second.stop();
  // Returns once the new program's output is read, which starts only after the grace gives up on the old one.
  await watch.untilOutputRead();

  const lines = written
    .join("")
    .split("\n")
    .filter((line) => line.length > 0);
  expect(lines[0]).toBe(INIT_LINE);
  expect(lines[1]).toBe(ASSISTANT_LINE);
  expect(lines.some((line) => line.includes("error_during_execution"))).toBe(true);
  expect(lines.at(-1)).toBe(RESULT_LINE);
});
