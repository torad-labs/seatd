import type { AgyRoster } from "../../acp/acp.types.ts";
import type { createTranslatorAgyState } from "../../acp/acp-agy-state.adapter.ts";
import type { listenForHooks } from "../../adapters/host-files/agy-hook-socket.adapter.ts";
import type { watchFolder } from "../../adapters/host-files/agy-interactive-profile.adapter.ts";
import type { TerminalCatalog } from "../../adapters/host-files/agy-terminal-catalog.adapter.ts";
import type { NativeTerminal } from "../../composition/platform.ts";
import type { Dispatch, Observe } from "../../stream/operation.types.ts";
import type { ChildWire } from "./agy-direct-child.adapter.ts";
import type { DirectHooks } from "./agy-direct-hooks.service.ts";
import type { DirectQueries } from "./agy-direct-queries.adapter.ts";
import type { DirectTools } from "./agy-direct-tools.adapter.ts";
import type { Options } from "./agy-interactive.types.ts";
import type { Pick, PickerPhase } from "./agy-picker.policy.ts";
import type { Stop } from "./agy-terminal-end.policy.ts";
import type { TerminalDelivery } from "./agy-terminal-input.service.ts";
import type { Input } from "./agy-terminal-keyboard.types.ts";

type FsWatcher = ReturnType<typeof watchFolder>;
interface Address {
  id: string;
  target: Pick;
  phase: PickerPhase;
  prior: string;
  moves: number;
  deadline: ReturnType<typeof setTimeout>;
}
interface PermissionReply {
  readonly lineHash: string;
  readonly planner: number;
  reply?: { id: string; inputHash: string } | undefined;
}
interface TerminalOwner {
  readonly options: Options;
  observe: Observe;
  screen?: ReturnType<typeof NativeTerminal>;
  term: Bun.Terminal | undefined;
  readonly state: ReturnType<typeof createTranslatorAgyState>;
  readonly childWire: ChildWire;
  readonly queries: DirectQueries;
  catalog?: TerminalCatalog;
  readonly tools: DirectTools;
  routes: DirectHooks;
  listener?: ReturnType<typeof listenForHooks>;
  keyboard: TerminalDelivery;
  sendInput(command: Input): Dispatch;
  hasRecipient(id: string): boolean;
  queueKey: "queue" | "send-immediately" | undefined;
  roster?: AgyRoster;
  opening: string | undefined;
  hasPendingLists: boolean;
  startupCatalog(): void;
  refreshLists(): void;
  profile: string;
  initial: Set<string>;
  address: Address | undefined;
  readonly recipients: Map<string, number>;
  permission: PermissionReply | undefined;
  stop: Stop | undefined;
  watcher?: FsWatcher;
  cursor: number;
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
  redraw(): void;
  sendEof(): void;
}

export type { Address, FsWatcher, PermissionReply, TerminalOwner };
