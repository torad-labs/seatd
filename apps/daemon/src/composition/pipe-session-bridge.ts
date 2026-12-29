import { readRecordLines, transcriptEnd } from "#adapters/transcripts/pipe-records.adapter.ts";
import type { HarnessProfile } from "#features/harnesses/harness.types.ts";
import { pipeInboxLine } from "#features/harnesses/pipe-inbox.policy.ts";
import type { PipeInbox, PipeLineTemplate } from "#features/harnesses/pipe-inbox.types.ts";
import { ruleNeedles } from "#features/harnesses/pipe-inbox-records.policy.ts";
import type {
  PipeMessageLine,
  PipeRead,
  PipeSession,
  PipeTaskStop,
  PipeWatch,
  PipeWrite,
} from "#features/messaging/pipe-session.port.ts";
import type { TranscriptPort } from "#features/messaging/transcript.port.ts";
import type { TranscriptMark } from "#features/messaging/turn-inbox.types.ts";
import type { SeatService } from "#features/seats/seat.service.ts";
import { type PipeTarget, samePipeTarget } from "#kernel/pipe-target.ts";
import { runningToolUses } from "#kernel/record-rules.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { factsOf, recordOf } from "./pipe-session-facts.policy.ts";

const REQUEST_PREFIX = "seatd-";
/** Bound the search for foreground tools without reading a long session's history. */
const TOOL_TAIL_BYTES = 8_388_608;

interface PipeSessionBridgeDeps {
  readonly seats: Pick<SeatService, "pipes">;
  harnessOf(seat: SeatName): HarnessProfile | undefined;
  readonly transcripts: Pick<TranscriptPort, "locate">;
  newId(): string;
}

function inboxOf(deps: PipeSessionBridgeDeps, seat: SeatName): PipeInbox | undefined {
  return deps.harnessOf(seat)?.pipeInbox;
}

/** Hands one line to the seat's launcher, and says what became of it. */
async function write(
  deps: PipeSessionBridgeDeps,
  seat: SeatName,
  line: { readonly text: string; readonly inbox: PipeInbox; readonly target?: PipeTarget | undefined },
): Promise<Exclude<PipeWrite, { readonly kind: "noLine" }>> {
  const { inputs } = deps.seats.pipes;
  // The inbox writes to the session that runs now; its pinned target keeps the line to the program it was meant for.
  const offered = await inputs.offer(seat, line.text, {
    session: inputs.sessionOf(seat),
    target: line.target,
  });
  switch (offered.kind) {
    case "written":
      return {
        kind: "written",
        settleMs: line.inbox.cancelSettleMs,
        queuedAfterMs: line.inbox.queuedAfterMs,
      };
    case "takenUnconfirmed":
      return {
        kind: "unconfirmed",
        settleMs: line.inbox.cancelSettleMs,
        queuedAfterMs: line.inbox.queuedAfterMs,
      };
    case "notTaken":
      return {
        kind: "notTaken",
        reason: offered.reason,
        wait: offered.wait,
        isHandedBack: offered.isHandedBack,
      };
    default: {
      const unreachable: never = offered;
      throw new Error(`unreachable pipe offer ${JSON.stringify(unreachable)}`);
    }
  }
}

/** A program's message goes in under the same line as a person's, with what the profile adds to say it is none. */
function messageTemplate(inbox: PipeInbox, message: PipeMessageLine): PipeLineTemplate {
  let template = inbox.message;
  if (message.isNow) {
    template = inbox.sendNow;
  }
  if (message.isProgram === true) {
    return { ...inbox.program, ...template };
  }
  return template;
}

function nothingRead(mark: TranscriptMark): PipeRead {
  return {
    mark,
    started: new Set(),
    absorbed: new Set(),
    dropped: new Set(),
    queued: new Set(),
    queuedUnnamed: 0,
    dequeued: 0,
  };
}

/** How words stand in a transcript line: JSON-escaped, as the program writes them. */
function asWritten(text: string): string {
  return JSON.stringify(text).slice(1, -1);
}

function read(
  deps: PipeSessionBridgeDeps,
  seat: SeatName,
  watch: PipeWatch,
  inbox: PipeInbox | undefined,
): PipeRead {
  let { path } = watch.from;
  if (watch.isPinnedToPath !== true) {
    path = deps.transcripts.locate(seat)?.path;
  }
  if (inbox === undefined || path === undefined) {
    return nothingRead(watch.from);
  }
  let from = watch.from.offset;
  if (watch.from.path !== path) {
    // A transcript the seat began since the mark, as after a /clear: everything in it is newer than the mark.
    from = 0;
  }
  const needles = [
    ...watch.uuids,
    ...[...watch.texts, ...ruleNeedles([...inbox.records.queued, ...inbox.records.dequeued])].map(asWritten),
  ];
  const lines = readRecordLines(path, { from, needles });
  if (lines === undefined) {
    return nothingRead({ path, offset: 0 });
  }
  return { mark: { path, offset: lines.next }, ...factsOf(lines.lines, { inbox, watch }) };
}

/** The tool uses the end of the seat's transcript shows running that the profile can move; none without a line. */
function running(deps: PipeSessionBridgeDeps, seat: SeatName): readonly string[] {
  const inbox = inboxOf(deps, seat);
  const path = deps.transcripts.locate(seat)?.path;
  if (inbox?.detach === undefined || path === undefined) {
    return [];
  }
  const { toolStarted, toolEnded } = inbox.records;
  const lines = readRecordLines(path, {
    from: Math.max(0, transcriptEnd(path) - TOOL_TAIL_BYTES),
    needles: ruleNeedles([...toolStarted, ...toolEnded]).map(asWritten),
  });
  return runningToolUses((lines?.lines ?? []).map(recordOf), inbox.records);
}

function sendLine(deps: PipeSessionBridgeDeps, seat: SeatName, message: PipeMessageLine): Promise<PipeWrite> {
  const inbox = inboxOf(deps, seat);
  if (inbox === undefined) {
    return Promise.resolve({ kind: "noLine" });
  }
  const { target } = message;
  const values = { text: message.text, uuid: message.uuid };
  const text = pipeInboxLine(messageTemplate(inbox, message), values, target?.cancelScope !== undefined);
  return write(deps, seat, { text, inbox, target });
}

function cancelLine(
  deps: PipeSessionBridgeDeps,
  seat: SeatName,
  uuid: string,
  options: { readonly target: PipeTarget | undefined },
): Promise<PipeWrite> {
  const inbox = inboxOf(deps, seat);
  if (inbox === undefined) {
    return Promise.resolve({ kind: "noLine" });
  }
  const text = pipeInboxLine(inbox.cancel, { uuid, request: `${REQUEST_PREFIX}${deps.newId()}` });
  return write(deps, seat, { text, inbox, target: options.target });
}

function interruptLine(deps: PipeSessionBridgeDeps, seat: SeatName): Promise<PipeWrite> {
  const inbox = inboxOf(deps, seat);
  if (inbox?.interrupt === undefined) {
    return Promise.resolve({ kind: "noLine" });
  }
  const text = pipeInboxLine(inbox.interrupt, { request: `${REQUEST_PREFIX}${deps.newId()}` });
  return write(deps, seat, { text, inbox, target: deps.seats.pipes.inputs.target(seat) });
}

/** Every program a launcher runs is asked in the launcher's own words for it, so no profile line says how. */
async function stopTask(deps: PipeSessionBridgeDeps, seat: SeatName, task: string): Promise<PipeTaskStop> {
  const { inputs } = deps.seats.pipes;
  if (inputs.isReady(seat) && !inputs.hasCapability(seat, "stop-task")) {
    return {
      kind: "unsupported",
      detail:
        "this session has no way to stop one task; if it was started before seatd could, starting it again adds one",
    };
  }
  const outcome = await inputs.offerControl(seat, { kind: "stopTask", task });
  if (outcome.ok) {
    return { kind: "stopped" };
  }
  const { reason: detail } = outcome;
  switch (outcome.errorKind) {
    case "refused":
      return { kind: "refused", detail };
    case "uncertain":
      return { kind: "unconfirmed", detail };
    default:
      return { kind: "unsent", detail };
  }
}

function detachLine(
  deps: PipeSessionBridgeDeps,
  seat: SeatName,
  toolUse: string,
  options: { readonly target: PipeTarget | undefined },
): Promise<PipeWrite> {
  const inbox = inboxOf(deps, seat);
  if (inbox?.detach === undefined) {
    return Promise.resolve({ kind: "noLine" });
  }
  const text = pipeInboxLine(inbox.detach, { toolUse, request: `${REQUEST_PREFIX}${deps.newId()}` });
  return write(deps, seat, { text, inbox, target: options.target });
}

function runningFor(
  deps: PipeSessionBridgeDeps,
  seat: SeatName,
  options: { readonly target: PipeTarget | undefined },
): readonly string[] {
  if (!samePipeTarget(deps.seats.pipes.inputs.target(seat), options.target)) {
    return [];
  }
  return running(deps, seat);
}

function markFor(deps: PipeSessionBridgeDeps, seat: SeatName): TranscriptMark {
  const path = deps.transcripts.locate(seat)?.path;
  if (path === undefined) {
    return { path, offset: 0 };
  }
  return { path, offset: transcriptEnd(path) };
}

function createPipeSessionBridge(deps: PipeSessionBridgeDeps): PipeSession {
  const { inputs } = deps.seats.pipes;
  return {
    isReady: (seat: SeatName): boolean => !inputs.isStarting(seat),
    target: (seat: SeatName): PipeTarget | undefined => inputs.target(seat),
    isTargetPending: (seat: SeatName): boolean => inputs.isTargetPending(seat),
    launcherRefusal: (seat: SeatName) => inputs.launcherRefusal(seat),
    targetSnapshot: (seat: SeatName) => inputs.targetSnapshot(seat),
    targetForGeneration: (seat: SeatName, generation: number) => inputs.targetForGeneration(seat, generation),
    send: (seat: SeatName, message: PipeMessageLine): Promise<PipeWrite> => sendLine(deps, seat, message),
    cancel: (
      seat: SeatName,
      uuid: string,
      options: { readonly target: PipeTarget | undefined },
    ): Promise<PipeWrite> => cancelLine(deps, seat, uuid, options),
    interrupt: (seat: SeatName): Promise<PipeWrite> => interruptLine(deps, seat),
    stopTask: (seat: SeatName, task: string): Promise<PipeTaskStop> => stopTask(deps, seat, task),
    hasBegun: (seat: SeatName, uuid: string): boolean => inputs.hasBegun(seat, uuid),
    running: (seat: SeatName, options: { readonly target: PipeTarget | undefined }): readonly string[] =>
      runningFor(deps, seat, options),
    detach: (
      seat: SeatName,
      toolUse: string,
      options: { readonly target: PipeTarget | undefined },
    ): Promise<PipeWrite> => detachLine(deps, seat, toolUse, options),
    mark: (seat: SeatName): TranscriptMark => markFor(deps, seat),
    read: (seat: SeatName, watch: PipeWatch): PipeRead => read(deps, seat, watch, inboxOf(deps, seat)),
    closingReader: (seat: SeatName) => {
      const inbox = inboxOf(deps, seat);
      return (watch: PipeWatch): PipeRead => read(deps, seat, watch, inbox);
    },
  };
}

export type { PipeSessionBridgeDeps };
export { createPipeSessionBridge };
