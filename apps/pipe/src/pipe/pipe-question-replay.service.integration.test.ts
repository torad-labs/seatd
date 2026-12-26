import { describe, expect, test } from "bun:test";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { ACCEPTED, ASK, launch, NEXT, PLAN, RESULT } from "./_pipe-meter-scene.ts";
import { asEscapedChild, TURN_LINE, wireOf } from "./_pipe-question-scene.ts";
import { inScene, PROGRAM, type Scene, SEAT, PLAN as SEAT_PLAN, until } from "./_pipe-scene.ts";
import { type Script, UNKNOWN_TOKEN } from "./_pipe-stand-in.ts";
import { acceptSwitch, cliArgv, switchPlan } from "./_pipe-switch-scene.ts";
import { INITIALIZE, PLAIN_ARGS, SET_TRANSLATOR } from "./_pipe-turn-scene.ts";

/*
 * A question the program asked after a turn ended stays answerable through `seatd answer` whatever of that turn's
 * history comes by again: a replay, a copy of the earlier result, a subagent's result. Only a result that ends the
 * question's own turn ends the question. And that holds the same whether or not the daemon meters the seat: the meter
 * is told of results, and decides nothing of them.
 *
 * Each case is read at three edges, none of them the launcher's own account: what the daemon was told became of the
 * answer, what was written on the program's input, and what Desktop was told while the program still ran.
 */

const NEXT_FRAME: unknown = JSON.parse(NEXT);
const EARLIER_FRAME: unknown = JSON.parse(RESULT);
const EARLIER_ID = "271fd683-d1cd-4f1a-aecf-c8526ab09319";
const ANOTHER_TOTAL = 401;
const BEFORE_ANSWER = '{"type":"system","subtype":"before-the-answer"}';
const AFTER_ANSWER = '{"type":"system","subtype":"after-the-answer"}';
const DECLINE = { id: "q1", kind: "answerQuestion", toolUseId: "tool", deny: true };
const REGISTERED_AGAIN = `seatd-pipe: seat ${SEAT} registered again with seatd`;

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null;
}

function fieldOf(value: unknown, key: string): unknown {
  if (isRecord(value)) {
    return value[key];
  }
  return undefined;
}

function withFields(frame: unknown, fields: Readonly<Record<string, unknown>>): string {
  if (!isRecord(frame)) {
    throw new Error("expected a frame");
  }
  return JSON.stringify({ ...frame, ...fields });
}

/** No frame here can re-open a question: dismissing it at any point loses the live answer. */
const HISTORY: readonly string[] = [
  withFields(NEXT_FRAME, { isReplay: true }),
  RESULT,
  withFields(EARLIER_FRAME, { uuid: EARLIER_ID.toUpperCase() }),
  withFields(EARLIER_FRAME, wireOf([["total_cost_usd", ANOTHER_TOTAL]])),
  withFields(NEXT_FRAME, wireOf([["parent_tool_use_id", "child"]])),
  asEscapedChild(NEXT),
  '{"type":"user","isReplay":true,"uuid":"0d1e2f30-0000-4000-8000-0000000000a1","message":{"role":"user","content":"earlier"}}',
  '{"type":"result","uuid":"d746f299',
];

interface Daemon {
  readonly name: string;
  readonly script: Partial<Script>;
  readonly hasMeter: boolean;
}

const REFUSED: JsonValue = { ok: false, error: "BACKEND_DENIED", reason: "meter not taking reports" };
const DAEMONS: readonly Daemon[] = [
  { name: "a daemon without fleet", script: {}, hasMeter: false },
  { name: "a daemon with fleet", script: { fleetMeter: ACCEPTED }, hasMeter: true },
  { name: "a daemon metering usage", script: { fleetMeter: ACCEPTED, pipeSpawn: PLAN }, hasMeter: true },
  { name: "a daemon whose meter refuses reports", script: { fleetMeter: REFUSED }, hasMeter: true },
  { name: "a daemon whose meter never answers", script: { fleetMeter: "never" }, hasMeter: true },
];

/** What the three edges saw of one answer. */
interface Seen {
  /** What the daemon was told became of each command. */
  readonly decisions: readonly unknown[];
  /** Each answer written on the program's input: request, subtype, tool and behavior. */
  readonly writes: readonly unknown[];
  /** The prompts Desktop was told to close before the answer was sent. */
  readonly closedBefore: readonly unknown[];
  /** The prompts Desktop was told to close by the time the program, still running, wrote its next line. */
  readonly closedLive: readonly unknown[];
}

const ANSWERED: Seen = {
  decisions: [["q1", "ask", "tool", "deny"]],
  writes: [["ask", "success", "tool", "deny"]],
  closedBefore: [],
  closedLive: ["ask"],
};
const OVER: Seen = {
  decisions: [["q1", false, "not-pending"]],
  writes: [],
  closedBefore: [],
  closedLive: [],
};

function decisionsOf(scene: Scene): readonly unknown[] {
  return scene.daemon.sent("pipeInput").flatMap((row) => {
    const outcome = row.controlResult;
    if (outcome === undefined) {
      return [];
    }
    if (fieldOf(outcome, "ok") === true) {
      return [["id", "requestId", "toolUseId", "behavior"].map((key) => fieldOf(outcome, key))];
    }
    return [[fieldOf(outcome, "id"), fieldOf(outcome, "ok"), fieldOf(outcome, "errorKind")]];
  });
}

/** The answers on a program's input. Its input ends at a line's end, so no answer is read from a line half written. */
function writesOf(program: Scene["host"]["started"][number] | undefined): readonly unknown[] {
  const bytes = program?.read?.join("") ?? "";
  if (bytes.length > 0 && !bytes.endsWith("\n")) {
    throw new Error("the program's input ends mid-line");
  }
  return bytes
    .split("\n")
    .filter((line) => line.includes('"control_response"'))
    .map((line): unknown => JSON.parse(line))
    .map((frame) => {
      const response = fieldOf(frame, "response");
      const answer = fieldOf(response, "response");
      return [
        fieldOf(response, "request_id"),
        fieldOf(response, "subtype"),
        fieldOf(answer, "toolUseID"),
        fieldOf(answer, "behavior"),
      ];
    });
}

function closedOf(seen: readonly string[]): readonly unknown[] {
  return seen
    .filter((line) => line.includes('"control_cancel_request"'))
    .map((line): unknown => JSON.parse(line))
    .map((frame) => fieldOf(frame, "request_id"));
}

/** Sends the decline once Desktop has everything the program wrote, and reads the edges while the program runs. */
async function declineLive(
  scene: Scene,
  running: { seen(): readonly string[] },
  program: Scene["host"]["started"][number] | undefined,
  command = DECLINE,
): Promise<Seen> {
  const { daemon } = scene;
  const seenBefore = running.seen().length;
  program?.say(BEFORE_ANSWER);
  await until(
    () => running.seen().slice(seenBefore).includes(BEFORE_ANSWER),
    "Desktop has what came before the answer",
  );
  const closedBefore = closedOf(running.seen());
  const told = decisionsOf(scene).length;
  daemon.offer({ ok: true, result: { control: command } }, "pipeInput");
  await until(() => decisionsOf(scene).length > told, "the daemon told what became of the answer");
  program?.say(AFTER_ANSWER);
  await until(
    () => running.seen().slice(seenBefore).includes(AFTER_ANSWER),
    "the program still ran after the answer",
  );
  return {
    decisions: decisionsOf(scene).slice(told),
    writes: writesOf(program),
    closedBefore,
    closedLive: closedOf(running.seen()),
  };
}

/** Ends the launcher. The daemon goes first, with every request it still holds, so the end waits on none of them. */
function endOf(scene: Scene, running: { finish(): Promise<number> }): Promise<number> {
  scene.daemon.restart({ pipeSpawn: SEAT_PLAN });
  return running.finish();
}

const REASKED: Seen = {
  decisions: [["q2", false, "not-pending"]],
  writes: ANSWERED.writes,
  closedBefore: ["ask"],
  closedLive: ["ask"],
};
const UNMETERED: Daemon = { name: "no fleet", script: {}, hasMeter: false };
const LEGACY = '{"type":"result","subtype":"success","is_error":false,"session_id":"same"}';
const AUTONOMOUS = withFields(NEXT_FRAME, wireOf([["user_message_uuid", null]]));

test.each([
  ...DAEMONS.map((daemon) => ({
    daemon,
    name: daemon.name,
    probes: [
      { before: [], frames: HISTORY, command: DECLINE, expected: ANSWERED },
      { before: [], frames: [...HISTORY, NEXT], command: { ...DECLINE, id: "q2" }, expected: REASKED },
    ],
  })),
  ...[
    { name: "no intervening frame", before: [], frames: [], expected: ANSWERED },
    { name: "a legacy result", before: [TURN_LINE], frames: [LEGACY], expected: OVER },
    { name: "an autonomous result", before: [TURN_LINE], frames: [AUTONOMOUS], expected: OVER },
    { name: "a whole turn after it", before: [], frames: [TURN_LINE, LEGACY], expected: ANSWERED },
  ].map(({ name, before, frames, expected }) => ({
    daemon: UNMETERED,
    name,
    probes: [{ before, frames, command: DECLINE, expected }],
  })),
])("only a real turn end dismisses a live question: $name", async ({ daemon, name, probes }) => {
  await inScene({ hasPipeControl: true, pipeInput: [], ...daemon.script }, async (scene) => {
    const { host, daemon: peer } = scene;
    host.send(`${INITIALIZE}\n`);
    const running = launch(scene);
    await until(() => peer.sent("pipeInput").length > 0, "the launcher asked for lines");
    const [program] = host.started;
    program?.say(RESULT);
    for (const [index, { before, frames, command, expected }] of probes.entries()) {
      if (index > 0) {
        // Acknowledge the control report and the poll, in either order. Only the input socket asks again.
        const reportAndPoll = 3;
        await until(() => peer.sent("pipeInput").length === reportAndPoll, "report and next poll");
        peer.offer({ ok: true, result: {} }, "pipeInput");
        peer.offer({ ok: true, result: {} }, "pipeInput");
        await until(() => peer.sent("pipeInput").length > reportAndPoll, "fresh poll");
      }
      for (const frame of [...before, ASK, ...frames]) {
        program?.say(frame);
      }
      expect(await declineLive(scene, running, program, command), `${name} ${command.id}`).toEqual(expected);
    }
    expect(peer.sent("fleetMeter").length > 0).toBe(daemon.hasMeter);
    expect(await endOf(scene, running)).toBe(0);
    expect(host.started).toHaveLength(1);
    expect(closedOf(running.seen())).toEqual(probes.map(() => "ask"));
  });
});

describe("a question open while the daemon that metered the seat goes away", () => {
  test("is answered through the daemon that comes back without fleet, once, while the program runs", async () => {
    const script = { hasPipeControl: true, pipeInput: [], fleetMeter: ACCEPTED };
    await inScene(script, async (scene) => {
      const { host, daemon, lines } = scene;
      host.send(`${INITIALIZE}\n`);
      const running = launch(scene);
      await until(() => daemon.sent("fleetMeter").length > 0, "the seat was metered");
      const [program] = host.started;
      program?.say(RESULT);
      program?.say(ASK);
      program?.say(RESULT);
      await until(
        () => running.seen().filter((line) => line === RESULT).length > 1,
        "the copy reached Desktop",
      );
      const metered = daemon.sent("fleetMeter").length;
      const asked = daemon.sent("pipeInput").length;
      daemon.restart({ pipeSpawn: SEAT_PLAN, identify: UNKNOWN_TOKEN, hasPipeControl: true, pipeInput: [] });
      await until(() => lines.includes(REGISTERED_AGAIN), "the seat registered again");
      await until(
        () => daemon.sent("pipeInput").length > asked,
        "the launcher asked the next daemon for lines",
      );
      const seen = await declineLive(scene, running, program);
      expect(seen).toEqual(ANSWERED);
      // The next daemon has no fleet: nothing was metered to it, and the answer needed no meter.
      expect(daemon.sent("fleetMeter")).toHaveLength(metered);
      expect(await endOf(scene, running)).toBe(0);
      expect(closedOf(running.seen())).toEqual(["ask"]);
    });
  });
});

describe.each([
  { name: "a daemon without fleet", fleet: {} },
  { name: "a daemon with fleet", fleet: { fleetMeter: ACCEPTED } },
])("a program replaced under the seat, on $name", ({ fleet }) => {
  test("that repeats a result of the program before it keeps its own question answerable", async () => {
    const pipeSpawn = switchPlan(PROGRAM, PLAIN_ARGS);
    await inScene({ pipeSpawn, hasPipeControl: true, pipeInput: [], ...fleet }, async (scene) => {
      const { host, daemon } = scene;
      host.send(`${INITIALIZE}\n`);
      const running = launch(scene, cliArgv(daemon.root, PROGRAM, PLAIN_ARGS));
      await until(() => daemon.sent("pipeInput").length > 0, "the launcher asked for lines");
      const [first] = host.started;
      first?.say(RESULT);
      await until(() => running.seen().includes(RESULT), "the first program's turn ended");
      host.send(`${SET_TRANSLATOR}\n`);
      await until(() => host.started.length > 1, "the replacement started");
      const [, next] = host.started;
      await acceptSwitch(next, "r1");
      // A resumed conversation hands its history over again, and not every program marks it a replay.
      next?.say(ASK);
      next?.say(RESULT);
      const seen = await declineLive(scene, running, next);
      expect(seen).toEqual(ANSWERED);
      expect(writesOf(first)).toEqual([]);
      expect(await endOf(scene, running)).toBe(0);
    });
  });
});
