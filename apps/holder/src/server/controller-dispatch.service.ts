import {
  type EncodedFrame,
  encodeSpawned,
  encodeSpawnFailed,
  encodeStopAnswered,
  encodeWaitObserved,
} from "@seatd/holder-protocol/holder-encoders";
import type { RawFrame } from "@seatd/holder-protocol/holder-frames";
import type {
  ControllerMessage,
  ObserveWaitMessage,
  SpawnMessage,
  StopExactMessage,
} from "@seatd/holder-protocol/holder-messages.types";
import { readControllerFrame } from "@seatd/holder-protocol/holder-readers";
import type { Logger } from "@seatd/host/logger.port";
import type { TerminalRefusal } from "#features/terminals/terminal.types.ts";
import type { TerminalTable } from "#features/terminals/terminal-table.service.ts";
import type { Result } from "#kernel/result.ts";
import { fitsHandOver } from "./hand-over.policy.ts";

/*
 * What the holder does with each frame its controller sends once it has said `hello` (doc 20 section 4). A spawn is
 * answered by `spawned` or `spawnFailed`, an evidence request by `waitObserved`, and an exact stop by `stopAnswered`.
 * Other requests have no answer frame, so a request the table refuses is logged. A frame of a kind the holder does
 * not know is read past.
 */

function _logRefusal(context: DispatchContext, kind: string, done: Result<void, TerminalRefusal>): void {
  if (!done.ok) {
    context.logger.warn("a controller request was refused", { kind, reason: done.error.reason });
  }
}

function _refuseSpawn(context: DispatchContext, request: number, reason: string): void {
  context.logger.warn("a spawn started nothing", { request, reason });
  context.answer(encodeSpawnFailed({ request, reason }));
}

async function _spawn(context: DispatchContext, message: SpawnMessage): Promise<void> {
  if (!fitsHandOver(message.tag)) {
    _refuseSpawn(context, message.request, "the tag is too large for the terminal frame that hands it back");
    return;
  }
  const started = await context.table.spawn(
    {
      argv: message.argv,
      cwd: message.cwd,
      env: message.env,
      size: { cols: message.cols, rows: message.rows },
      terminalName: message.terminalName,
      tag: message.tag,
    },
    { canLaunch: context.isController },
  );
  if (started.ok) {
    context.answer(encodeSpawned({ request: message.request, id: started.value.id, pid: started.value.pid }));
    return;
  }
  _refuseSpawn(context, message.request, started.error.reason);
}

async function _observeWait(context: DispatchContext, message: ObserveWaitMessage): Promise<void> {
  if (!context.canObserveWait || message.holderInstance !== context.holderInstance) {
    context.answer(
      encodeWaitObserved({
        ...message,
        sampledAt: 0,
        cpuTicks: null,
        hasTerminalInputWait: false,
        reason: "The holder wait capability or instance does not match this connection.",
      }),
    );
    return;
  }
  const observed = await context.table.observeInput(message.id, {
    pid: message.pid,
    startIdentity: message.startIdentity,
  });
  context.answer(encodeWaitObserved({ ...message, ...observed }));
}

/**
 * Answers `stopAnswered` once, whatever happens: `isDelivered` is true only when the launcher saw the process this
 * terminal holds end by the kill. A connection that never negotiated the capability, a terminal that is gone, a
 * launcher that cannot kill by handle, a kill that fails, throws or rejects, and an end not seen all answer false, and
 * nothing is ever sent by pid.
 */
async function _stopExact(context: DispatchContext, message: StopExactMessage): Promise<void> {
  const { request, id } = message;
  let isDelivered = false;
  if (context.canStopExact) {
    try {
      const stopped = await context.table.stopExact(id);
      isDelivered = stopped.ok;
      if (!stopped.ok) {
        context.logger.warn("an exact stop delivered nothing", { id, reason: stopped.error.reason });
      }
    } catch (error: unknown) {
      context.logger.error("an exact stop failed unexpectedly", { id, reason: _reasonOf(error) });
    }
  } else {
    context.logger.warn("an exact stop was asked on a connection that did not negotiate it", { id });
  }
  context.answer(encodeStopAnswered({ request, id, isDelivered }));
}

function _reasonOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function _failSpawn(context: DispatchContext, message: SpawnMessage, error: unknown): void {
  const reason = _reasonOf(error);
  context.logger.error("a spawn request failed unexpectedly", { request: message.request, reason });
  context.answer(encodeSpawnFailed({ request: message.request, reason }));
}

function _failObserveWait(context: DispatchContext, message: ObserveWaitMessage, error: unknown): void {
  const reason = _reasonOf(error);
  context.logger.error("a wait observation failed unexpectedly", { id: message.id, reason });
  context.answer(
    encodeWaitObserved({
      ...message,
      sampledAt: 0,
      cpuTicks: null,
      hasTerminalInputWait: false,
      reason: `The holder wait observation failed unexpectedly: ${reason}`,
    }),
  );
}

/** The orders the table takes and answers with no frame: a refusal is logged. */
type TableOrder = Extract<ControllerMessage, { readonly kind: "write" | "resize" | "signal" | "checkpoint" }>;

function _order(context: DispatchContext, message: TableOrder): void {
  const { table } = context;
  switch (message.kind) {
    case "write":
      _logRefusal(context, message.kind, table.write(message.id, message.bytes));
      return;
    case "resize":
      _logRefusal(
        context,
        message.kind,
        table.resize(message.id, { cols: message.cols, rows: message.rows }),
      );
      return;
    case "signal":
      _logRefusal(context, message.kind, table.signal(message.id, message.signal));
      return;
    case "checkpoint":
      // This also protects older controllers that count only the bytes they received.
      if (context.incomplete.has(message.id)) {
        return;
      }
      _logRefusal(
        context,
        message.kind,
        table.checkpoint(message.id, {
          offset: message.offset,
          size: { cols: message.cols, rows: message.rows },
          screen: message.screen,
        }),
      );
      return;
    default:
      context.logger.warn("a controller order of a kind the holder does not handle is read past");
  }
}

function _dispatch(context: DispatchContext, message: ControllerMessage): void {
  switch (message.kind) {
    case "hello":
      context.logger.warn("a second hello on the same connection is read past");
      return;
    case "spawn":
      void _spawn(context, message).catch((error: unknown): void => _failSpawn(context, message, error));
      return;
    case "observeWait":
      void _observeWait(context, message).catch((error: unknown): void =>
        _failObserveWait(context, message, error),
      );
      return;
    case "stopExact":
      void _stopExact(context, message).catch((error: unknown): void =>
        context.logger.error("an exact stop could not be answered", {
          id: message.id,
          reason: _reasonOf(error),
        }),
      );
      return;
    case "write":
    case "resize":
    case "signal":
    case "checkpoint":
      _order(context, message);
      return;
    case "release": {
      const released = context.table.release(message.id);
      _logRefusal(context, message.kind, released);
      if (released.ok) {
        context.dropTerminal(message.id);
      }
      return;
    }
    case "detach":
      context.detach();
      return;
    default:
      context.logger.warn("a controller frame of a kind the holder does not handle is read past");
  }
}

/** What one frame may do beyond the table: answer on the connection, or end it. */
export interface DispatchContext {
  isController(): boolean;
  readonly holderInstance: string;
  readonly canObserveWait: boolean;
  readonly canStopExact: boolean;
  readonly incomplete: ReadonlySet<number>;
  readonly table: TerminalTable;
  readonly logger: Logger;
  answer(frame: EncodedFrame): void;
  /** Drops any queued live output for a released terminal so its memory is freed immediately. */
  dropTerminal(id: number): void;
  /** The controller said `detach`: the connection ends and every terminal is kept. */
  detach(): void;
}

/** Handles one frame from the controller. */
export function dispatchControllerFrame(context: DispatchContext, frame: RawFrame): void {
  const read = readControllerFrame(frame);
  if (!read.ok) {
    const { frameKind, reason, request } = read.error;
    context.logger.warn("a controller frame could not be read", { kind: frameKind, reason });
    if (frameKind === "spawn" && request !== undefined) {
      context.answer(encodeSpawnFailed({ request, reason }));
    }
    return;
  }
  if (read.value !== undefined) {
    _dispatch(context, read.value);
  }
}
