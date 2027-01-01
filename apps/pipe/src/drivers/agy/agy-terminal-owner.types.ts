import type { AgyRoster } from "../../acp/acp.types.ts";
import type { createTranslatorAgyState } from "../../acp/acp-agy-state.adapter.ts";
import type { listenForHooks } from "../../adapters/host-files/agy-hook-socket.adapter.ts";
import type { watchOwner } from "../../adapters/host-files/agy-interactive-profile.adapter.ts";
import type { NativeTerminal } from "../../composition/platform.ts";
import type { Dispatch, Observe } from "../../stream/operation.types.ts";
import type { ChildWire } from "./agy-direct-child.adapter.ts";
import type { DirectHooks } from "./agy-direct-hooks.service.ts";
import type { DirectQueries } from "./agy-direct-queries.adapter.ts";
import type { DirectTools } from "./agy-direct-tools.adapter.ts";
import type { HeldTerminal } from "./agy-held-terminal.adapter.ts";
import type { Options } from "./agy-interactive.types.ts";
import type { TerminalDelivery } from "./agy-terminal-input.service.ts";
import type { Input } from "./agy-terminal-keyboard.types.ts";

type FsWatcher = ReturnType<typeof watchOwner>;
interface PermissionReply {
  readonly lineHash: string;
  readonly planner: number;
  reply?: { id: string; inputHash: string } | undefined;
}
/** The step being passed on as AGY writes it, for the message it answers. */
interface Live {
  readonly id: string;
  readonly step: number;
  sent: number;
  at: number;
}
interface TerminalOwner {
  readonly options: Options;
  observe: Observe;
  screen?: ReturnType<typeof NativeTerminal>;
  term: HeldTerminal | undefined;
  readonly state: ReturnType<typeof createTranslatorAgyState>;
  readonly childWire: ChildWire;
  readonly queries: DirectQueries;
  readonly tools: DirectTools;
  routes: DirectHooks;
  listener?: ReturnType<typeof listenForHooks>;
  keyboard: TerminalDelivery;
  sendInput(command: Input): Dispatch;
  queueKey: "queue" | "send-immediately" | undefined;
  roster?: AgyRoster;
  opening: string | undefined;
  profile: string;
  readonly outputIds: Map<number, string>;
  permission: PermissionReply | undefined;
  cursor: number;
  readonly folders: string[];
  live: Live | undefined;
  transcriptWatch?: FsWatcher;
  isStopped: boolean;
  isClosing: boolean;
  isDisconnected: boolean;
  endRequest: { id: string; timer: ReturnType<typeof setTimeout> } | undefined;
  isExiting: boolean;
  currentOwner(): string | undefined;
  put(keys: string): void;
  problem(id: string, reason: "io_error" | "uncertain" | "scope_mismatch" | "unavailable" | "busy"): void;
  log(stage: string): void;
  finish(): void;
  redraw(bytes?: Uint8Array): void;
  sendEof(): void;
}

export type { FsWatcher, Live, PermissionReply, TerminalOwner };
