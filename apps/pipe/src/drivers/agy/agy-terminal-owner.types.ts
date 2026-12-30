import type { AgyRoster } from "../../acp/acp.types.ts";
import type { createTranslatorAgyState } from "../../acp/acp-agy-state.adapter.ts";
import type { listenForHooks } from "../../adapters/host-files/agy-hook-socket.adapter.ts";
import type { watchFolder } from "../../adapters/host-files/agy-interactive-profile.adapter.ts";
import type { TerminalCatalog } from "../../adapters/host-files/agy-terminal-catalog.adapter.ts";
import type { NativeTerminal } from "../../composition/platform.ts";
import type { Observe } from "../../stream/operation.types.ts";
import type { ChildWire } from "./agy-direct-child.adapter.ts";
import type { DirectHooks } from "./agy-direct-hooks.service.ts";
import type { DirectQueries } from "./agy-direct-queries.adapter.ts";
import type { DirectTools } from "./agy-direct-tools.adapter.ts";
import type { Options } from "./agy-interactive.types.ts";
import type { Pick, PickerPhase } from "./agy-picker.policy.ts";
import type { EndAddress } from "./agy-terminal-end.policy.ts";
import type { TerminalDelivery } from "./agy-terminal-input.service.ts";

type FsWatcher = ReturnType<typeof watchFolder>;
interface Address {
  id: string;
  target: Pick;
  phase: PickerPhase;
  prior: string;
  moves: number;
  deadline: ReturnType<typeof setTimeout>;
}
interface Turn extends EndAddress {
  id: string;
  fingerprint: string;
  choice?:
    | { lineHash: string; planner: number; reply?: { id: string; inputHash: string } | undefined }
    | undefined;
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
  presenting: PromiseWithResolvers<void> | undefined;
  queueKey: "queue" | "send-immediately" | undefined;
  roster?: AgyRoster;
  opening: string | undefined;
  hasPendingLists: boolean;
  startupCatalog(): void;
  refreshLists(): void;
  profile: string;
  initial: Set<string>;
  address: Address | undefined;
  turn: Turn | undefined;
  watcher?: FsWatcher;
  cursor: number;
  transcriptWatch?: FsWatcher;
  isStopped: boolean;
  isClosing: boolean;
  isDisconnected: boolean;
  endRequest: { id: string; timer: ReturnType<typeof setTimeout> } | undefined;
  isExiting: boolean;
  shown(): void;
  currentOwner(): string | undefined;
  put(keys: string): void;
  problem(id: string, reason: "io_error" | "uncertain" | "scope_mismatch" | "unavailable" | "busy"): void;
  log(stage: string): void;
  finish(): void;
  redraw(): void;
  sendEof(): void;
}

export type { Address, FsWatcher, TerminalOwner, Turn };
