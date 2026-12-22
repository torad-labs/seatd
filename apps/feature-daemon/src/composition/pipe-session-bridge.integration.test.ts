import { expect, test } from "bun:test";
import { appendLine } from "#adapters/transcripts/_transcript-adapter-fixtures.ts";
import { jsonLines, withAsyncHome, writeFile } from "#adapters/transcripts/_transcript-locator-fixtures.ts";
import { builtInProfileOf } from "#features/harnesses/configured-profile.policy.ts";
import type { HarnessProfile } from "#features/harnesses/harness.types.ts";
import type { PipeMessageLine, PipeSession, PipeWrite } from "#features/messaging/pipe-session.port.ts";
import { HOLDING, SEAT, started } from "./_pipe-seat-world.ts";
import { createSeatWorld, type SeatWorld } from "./_seat-world.ts";
import { createPipeSessionBridge } from "./pipe-session-bridge.ts";

/*
 * A pipe seat's inbox at the program's edge (34-seat-inbox.md section 14): the lines handed to the seat's launcher
 * are the profile's, and what the bridge says of the session is read from its transcript on disk, by the profile's
 * rules. The records are the shapes Claude Code 2.1.328 writes, read from real transcripts under ~/.claude/projects on
 * November 21, 2026, with their values replaced. The seat service and its launcher lane are the daemon's own; the
 * launcher's asks are the test's.
 */

const CLAUDE = builtInProfileOf("claude");
const RUNNING = "toolu-running-bash";
const FINISHED = "toolu-finished-bash";
const READ = "toolu-read-file";
const AGENT = "toolu-running-agent";
const REQUEST_ID = "1f2e3d4c";
const SECOND_MS = 1000;

interface Rig {
  readonly world: SeatWorld;
  readonly token: string;
  readonly path: string;
}

/** An assistant record with one tool_use block, written as Claude Code writes it, field names and all. */
function toolUse(id: string, name: string): Record<string, unknown> {
  return JSON.parse(
    `{"type":"assistant","uuid":"a-${id}","message":{"role":"assistant","content":[{"type":"tool_use","id":"${id}","name":"${name}","input":{},"caller":{"type":"direct"}}]}}`,
  );
}

function toolResult(id: string): Record<string, unknown> {
  return JSON.parse(
    `{"type":"user","uuid":"r-${id}","message":{"role":"user","content":[{"tool_use_id":"${id}","type":"tool_result","content":"done"}]}}`,
  );
}

/** A turn that ran a Bash to its end, read a file to its end, and has a Bash and an Agent still running. */
function runningTurn(): string {
  return jsonLines([
    { type: "user", uuid: "u-1", message: { role: "user", content: "build it" } },
    toolUse(FINISHED, "Bash"),
    toolResult(FINISHED),
    toolUse(READ, "Read"),
    toolUse(RUNNING, "Bash"),
    toolUse(AGENT, "Agent"),
  ]);
}

function bridgeOf(rig: Rig, harness: HarnessProfile): PipeSession {
  return createPipeSessionBridge({
    seats: rig.world.seats,
    harnessOf: () => harness,
    transcripts: { locate: () => ({ path: rig.path }) },
    newId: (): string => REQUEST_ID,
  });
}

function missingInbox(): never {
  throw new Error("Claude's profile names no pipeInbox");
}

/** The program's profile with no line to move a running tool. */
function withoutDetach(): HarnessProfile {
  const { detach: _detach, ...inbox } = CLAUDE.pipeInbox ?? missingInbox();
  return { ...CLAUDE, pipeInbox: inbox };
}

async function withRig(run: (rig: Rig) => Promise<void> | void): Promise<void> {
  await withAsyncHome(async (homeDir: string): Promise<void> => {
    const world = createSeatWorld({ isCapping: true, holding: HOLDING });
    const seat = await started(world);
    // A line belongs to the session that started before it was sent.
    world.clock.advance(SECOND_MS);
    const path = `${homeDir}/transcript.jsonl`;
    writeFile(path, runningTurn());
    await run({ world, token: seat.plan.token, path });
  });
}

/** Writes one line through the launcher as it asks, and answers the line handed over and what the write came to. */
async function launcherWrites(
  rig: Rig,
  write: () => Promise<PipeWrite>,
): Promise<{ readonly line: string; readonly written: PipeWrite }> {
  const { inputs } = rig.world.seats.pipes;
  const asking = inputs.take(SEAT, { token: rig.token, written: undefined });
  const writing = write();
  const taken = await asking;
  if (!taken.ok || taken.value === undefined) {
    throw new Error("the launcher was handed no line");
  }
  void inputs.take(SEAT, { token: rig.token, written: taken.value.id }).catch((error: unknown) => {
    reportError(error);
  });
  return { line: taken.value.line, written: await writing };
}

test("a program's message goes in under a person's line with what the profile adds, and a person's holds none of it", async () => {
  await withRig(async (rig) => {
    const bridge = bridgeOf(rig, CLAUDE);
    const sent = async (message: Partial<PipeMessageLine>): Promise<Record<string, unknown>> => {
      const { line } = await launcherWrites(rig, () =>
        bridge.send(SEAT, { text: WORDS, uuid: FIRST, isNow: false, ...message }),
      );
      return JSON.parse(line);
    };
    const person = await sent({});

    expect(person).not.toHaveProperty("isSynthetic");
    expect(await sent({ isProgram: true })).toEqual({ ...person, isSynthetic: true });
    expect(await sent({ isProgram: true, isNow: true })).toEqual({
      ...person,
      isSynthetic: true,
      priority: "now",
    });
  });
});

test("a program whose profile adds nothing for a program's message gets the line a person's has", async () => {
  await withRig(async (rig) => {
    const { program: _program, ...inbox } = CLAUDE.pipeInbox ?? missingInbox();
    const bridge = bridgeOf(rig, { ...CLAUDE, pipeInbox: inbox });
    const { line } = await launcherWrites(rig, () =>
      bridge.send(SEAT, { text: WORDS, uuid: FIRST, isNow: false, isProgram: true }),
    );
    expect(JSON.parse(line)).toEqual({
      type: "user",
      message: { role: "user", content: WORDS },
      [PARENT_KEY]: null,
      priority: "next",
      uuid: FIRST,
    });
  });
});

test("running names the tool uses the transcript shows started and not ended, of those Claude's profile moves", async () => {
  await withRig((rig) => {
    expect(bridgeOf(rig, CLAUDE).running(SEAT, { target: undefined })).toEqual([RUNNING, AGENT]);

    appendLine(rig.path, toolResult(RUNNING));
    expect(bridgeOf(rig, CLAUDE).running(SEAT, { target: undefined })).toEqual([AGENT]);
  });
});

test("a detach is Desktop's background_tasks request for the tool use, under seatd's request id", async () => {
  await withRig(async (rig) => {
    const bridge = bridgeOf(rig, CLAUDE);

    const { line, written } = await launcherWrites(rig, () =>
      bridge.detach(SEAT, RUNNING, { target: undefined }),
    );

    expect(line).toBe(
      `{"type":"control_request","request_id":"seatd-${REQUEST_ID}","request":{"subtype":"background_tasks","tool_use_id":"${RUNNING}"}}`,
    );
    expect(written.kind).toBe("written");
  });
});

test("a profile with no detach line names no running tool and writes no detach", async () => {
  await withRig(async (rig) => {
    const bridge = bridgeOf(rig, withoutDetach());

    expect(bridge.running(SEAT, { target: undefined })).toEqual([]);
    expect(await bridge.detach(SEAT, RUNNING, { target: undefined })).toEqual({ kind: "noLine" });
  });
});

test("a read counts the dequeues written after the mark, which name no message", async () => {
  await withRig((rig) => {
    const bridge = bridgeOf(rig, CLAUDE);
    appendLine(rig.path, { type: "queue-operation", operation: "dequeue", sessionId: "s" });
    const from = bridge.mark(SEAT);

    expect(bridge.read(SEAT, { from, uuids: [], texts: [] }).dequeued).toBe(0);
    appendLine(rig.path, { type: "queue-operation", operation: "enqueue", content: "x", sessionId: "s" });
    appendLine(rig.path, { type: "queue-operation", operation: "dequeue", sessionId: "s" });
    expect(bridge.read(SEAT, { from, uuids: [], texts: [] }).dequeued).toBe(1);
  });
});

test("a read counts the enqueues after the mark that name no message, as Claude Code 2.1.330 queues a prompt", async () => {
  await withRig((rig) => {
    const bridge = bridgeOf(rig, CLAUDE);
    appendLine(rig.path, { type: "queue-operation", operation: "enqueue", sessionId: "s" });
    const from = bridge.mark(SEAT);
    const watch = { from, uuids: [FIRST], texts: [WORDS] };

    expect(bridge.read(SEAT, watch).queuedUnnamed).toBe(0);
    // A task notification's enqueue names its own words, which are no watched message's.
    appendLine(rig.path, {
      type: "queue-operation",
      operation: "enqueue",
      content: "a task ended",
      sessionId: "s",
    });
    expect(bridge.read(SEAT, watch).queuedUnnamed).toBe(0);
    appendLine(rig.path, { type: "queue-operation", operation: "enqueue", sessionId: "s" });
    // A bridge's enqueue names its message by uuid, and is that message's alone.
    appendLine(rig.path, {
      type: "queue-operation",
      operation: "enqueue",
      commandUuid: OTHER,
      sessionId: "s",
    });
    const read = bridge.read(SEAT, watch);
    expect(read.queuedUnnamed).toBe(1);
    expect([...read.queued]).toEqual([]);
  });
});

/** Two messages seatd sent with the same words, and a third, in the order the queue watches them. */
const FIRST = "5eed0000-0000-4000-8000-000000000001";
const SECOND = "5eed0000-0000-4000-8000-000000000002";
const OTHER = "5eed0000-0000-4000-8000-000000000003";
const WORDS = "And the docs, when you are done";
const TOOL_USE_ID_KEY = "tool_use_id";
const PARENT_KEY = "parent_tool_use_id";

test("a turn begun under the program's own id is the first watched message whose words it holds, one for one", async () => {
  await withRig((rig) => {
    const bridge = bridgeOf(rig, CLAUDE);
    const from = bridge.mark(SEAT);
    const watch = { from, uuids: [FIRST, SECOND, OTHER], texts: [WORDS, WORDS, "something else"] };
    // A tool's result and the harness's own record hold the words too, and begin no turn of a person's.
    appendLine(rig.path, {
      type: "user",
      uuid: "r-1",
      message: { role: "user", content: [{ type: "tool_result", [TOOL_USE_ID_KEY]: READ, content: WORDS }] },
    });
    appendLine(rig.path, {
      type: "user",
      uuid: "m-1",
      isMeta: true,
      message: { role: "user", content: WORDS },
    });
    expect([...bridge.read(SEAT, watch).started]).toEqual([]);

    appendLine(rig.path, { type: "user", uuid: "own-1", message: { role: "user", content: WORDS } });
    expect([...bridge.read(SEAT, watch).started]).toEqual([FIRST]);

    appendLine(rig.path, {
      type: "user",
      uuid: "own-2",
      message: { role: "user", content: [{ type: "text", text: WORDS }] },
    });
    expect([...bridge.read(SEAT, watch).started]).toEqual([FIRST, SECOND]);
  });
});

test("a turn begun under seatd's uuid is that message's, and a mid-turn absorb Claude Code 2.1.330 writes is absorbed", async () => {
  await withRig((rig) => {
    const bridge = bridgeOf(rig, CLAUDE);
    const from = bridge.mark(SEAT);
    const watch = { from, uuids: [FIRST, SECOND], texts: [WORDS, WORDS] };
    appendLine(rig.path, { type: "user", uuid: SECOND, message: { role: "user", content: WORDS } });
    appendLine(rig.path, {
      type: "queue-operation",
      operation: "remove",
      reason: "absorbed_mid_turn",
      commandUuid: FIRST,
      content: WORDS,
    });
    const read = bridge.read(SEAT, watch);
    expect([...read.started]).toEqual([SECOND]);
    expect([...read.absorbed]).toEqual([FIRST]);
  });
});

test("a provisional standalone user line is not intake until the bridge confirms its UUID", async () => {
  await withRig((rig) => {
    const bridge = bridgeOf(rig, CLAUDE);
    const watch = { from: bridge.mark(SEAT), uuids: [FIRST], texts: [WORDS], uuidOnly: [FIRST] };
    appendLine(rig.path, {
      type: "user",
      uuid: FIRST,
      origin: { inboxIntake: "pending" },
      message: { content: WORDS },
    });
    const provisional = bridge.read(SEAT, watch);
    expect([...provisional.started]).toEqual([]);
    appendLine(rig.path, {
      type: "queue-operation",
      operation: "remove",
      commandUuid: FIRST,
      reason: "inbox_entered",
    });
    expect([...bridge.read(SEAT, { ...watch, from: provisional.mark }).started]).toEqual([FIRST]);
  });
});
