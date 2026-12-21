import { expect, test } from "bun:test";
import { pipeBindings } from "../composition/pipe-bindings.ts";
import { createOpenTurnWatch } from "./pipe-open-turn.service.ts";
import type { PipeChild } from "./pipe-run.types.ts";
import { createStdoutRelay } from "./pipe-stdout-relay.service.ts";

/*
 * Behavior tests for a model switch that replaces a pipe seat's program while its turn runs: Desktop is told the
 * turn ended, after the stopped program's last line, so the next message is taken instead of queued behind a turn
 * that no longer exists. A turn that ended on its own, and a seat's first program, get nothing added.
 */

const encoder = new TextEncoder();
const SHORT_GRACE_MS = 25;
const GRACE_WAIT_MS = 75;
const ASSISTANT_LINE = '{"type":"assistant","message":{"role":"assistant","content":[]},"session_id":"s-1"}';
const RESULT_LINE = '{"type":"result","subtype":"success","is_error":false,"session_id":"s-1"}';
const EARLIER_RESULT = "271fd683-d1cd-4f1a-aecf-c8526ab09319";
const INIT_LINE = '{"type":"system","subtype":"init","session_id":"s-1"}';

interface Program {
  readonly child: PipeChild;
  say(line: string): void;
  stop(): void;
}

function createProgram(pid: number): Program {
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const output = new ReadableStream<Uint8Array>({
    start: (started: ReadableStreamDefaultController<Uint8Array>): void => {
      controller = started;
    },
  });
  const child: PipeChild = {
    pid,
    exited: Promise.withResolvers<never>().promise,
    signal: (): void => undefined,
    input: undefined,
    output,
  };
  return {
    child,
    say: (line: string): void => controller?.enqueue(encoder.encode(`${line}\n`)),
    stop: (): void => controller?.close(),
  };
}

function createSeat(): { lines(): readonly string[]; attach(program: Program): void } {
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
    uuid: () => "uuid-1",
  });
  return {
    lines: (): readonly string[] =>
      written
        .join("")
        .split("\n")
        .filter((line) => line.length > 0),
    attach: (program: Program): void => watch.attach(program.child),
  };
}

async function settle(): Promise<void> {
  await Bun.sleep(1);
}

test("a program replaced while its turn runs leaves Desktop a turn that ended, after its last line", async () => {
  const seat = createSeat();
  const first = createProgram(1);
  const second = createProgram(2);
  seat.attach(first);
  first.say(INIT_LINE);
  first.say(ASSISTANT_LINE);
  await settle();
  first.stop();
  seat.attach(second);
  await settle();
  second.say(INIT_LINE);
  await settle();

  const [init, assistant, ended, idle, ...afterSwitch] = seat.lines();
  expect([init, assistant]).toEqual([INIT_LINE, ASSISTANT_LINE]);
  expect(ended).toStartWith('{"type":"result","subtype":"error_during_execution","is_error":true');
  expect(ended).toContain("This turn was stopped to switch models.");
  expect(ended).toContain('"session_id":"s-1"');
  expect(idle).toStartWith('{"type":"system","subtype":"session_state_changed","state":"idle"');
  expect(afterSwitch).toEqual([INIT_LINE]);
});

test("a program replaced after its turn ended has nothing added", async () => {
  const seat = createSeat();
  const first = createProgram(1);
  const second = createProgram(2);
  seat.attach(first);
  first.say(ASSISTANT_LINE);
  first.say(RESULT_LINE);
  await settle();
  first.stop();
  seat.attach(second);
  await settle();
  second.say(INIT_LINE);
  await settle();

  expect(seat.lines()).toEqual([ASSISTANT_LINE, RESULT_LINE, INIT_LINE]);
});

test("a turn the replacement runs to its end is not ended twice", async () => {
  const seat = createSeat();
  const first = createProgram(1);
  const second = createProgram(2);
  seat.attach(first);
  first.say(ASSISTANT_LINE);
  await settle();
  first.stop();
  seat.attach(second);
  await settle();
  second.say(ASSISTANT_LINE);
  second.say(RESULT_LINE);
  await settle();

  expect(seat.lines().filter((line) => line.startsWith('{"type":"result"'))).toHaveLength(2);
  expect(seat.lines().at(-1)).toBe(RESULT_LINE);
});

test("tracks turns and results regardless of JSON key order", async () => {
  const seat = createSeat();
  const first = createProgram(1);
  const second = createProgram(2);
  seat.attach(first);
  first.say('{"session_id":"s-1","message":{"role":"assistant","content":[]},"type":"assistant"}');
  first.say('{"session_id":"s-1","is_error":false,"subtype":"success","type":"result"}');
  await settle();
  first.stop();
  seat.attach(second);
  await settle();
  second.say(INIT_LINE);
  await settle();

  expect(seat.lines().filter((line) => line.includes("error_during_execution"))).toHaveLength(0);
  expect(seat.lines().at(-1)).toBe(INIT_LINE);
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
  await Bun.sleep(GRACE_WAIT_MS);

  const lines = written
    .join("")
    .split("\n")
    .filter((line) => line.length > 0);
  expect(lines[0]).toBe(INIT_LINE);
  expect(lines[1]).toBe(ASSISTANT_LINE);
  expect(lines.some((line) => line.includes("error_during_execution"))).toBe(true);
  expect(lines.at(-1)).toBe(RESULT_LINE);
});

test("a copy of an earlier result ends no turn: the replaced program's open turn is still closed for Desktop", async () => {
  const seat = createSeat();
  const first = createProgram(1);
  const second = createProgram(2);
  const earlier = `{"type":"result","subtype":"success","uuid":"${EARLIER_RESULT}"}`;
  seat.attach(first);
  first.say(ASSISTANT_LINE);
  first.say(earlier);
  first.say(ASSISTANT_LINE);
  await settle();
  seat.attach(second);
  // The stopped program's last words repeat its earlier result. Its second turn never ended.
  first.say(earlier.replace(EARLIER_RESULT, EARLIER_RESULT.toUpperCase()));
  first.say(earlier.replace('{"type"', '{"isReplay":true,"type"'));
  first.stop();
  await settle();
  const closing = seat.lines().slice(-2);
  expect(closing.map((line) => line.slice(0, RESULT_LINE.indexOf(",")))).toEqual([
    '{"type":"result"',
    '{"type":"system"',
  ]);
  expect(closing[0]).toContain('"is_error":true');
  expect(closing[1]).toContain('"state":"idle"');
  second.stop();
});
