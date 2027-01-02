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
import type { Question } from "./agy-question.policy.ts";
import type { TerminalDelivery } from "./agy-terminal-input.service.ts";
import type { Input } from "./agy-terminal-keyboard.types.ts";

type FsWatcher = ReturnType<typeof watchOwner>;
/**
 * AGY's question on its screen, and the address of Desktop's answer to it. It goes when AGY takes the question off. A
 * declined one stays until AGY says what came of it: its notice that it stopped, or its next step.
 */
interface AskedQuestion {
  readonly id: string;
  readonly call: string;
  readonly shown: Question;
  readonly at: CallAddress | undefined;
  readonly inputHash: string;
  /** The no to an agent's question is typed on that agent's page: `opened` until AGY draws the question there, and
   * `refused` until the page asks nothing and can be closed. `declined` is AGY's Esc, until its editor is back. */
  readonly state: "asked" | "answered" | "opened" | "refused" | "declined";
}
/** Where AGY records a call: the conversation that makes it, and its step there. */
interface CallAddress {
  readonly conversation: string;
  readonly step: number;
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
  question: AskedQuestion | undefined;
  cursor: number;
  live: Live | undefined;
  /** The mode Desktop was last told AGY is in. */
  mode: string;
  transcriptWatch: FsWatcher | undefined;
  /** Whether AGY's screen showed its quota panel when it was last read, which was closed as it came up. */
  isQuotaShown: boolean;
  isStopped: boolean;
  isClosing: boolean;
  isDisconnected: boolean;
  isExiting: boolean;
  currentOwner(): string | undefined;
  put(keys: string): void;
  problem(id: string, reason: "io_error" | "uncertain" | "scope_mismatch" | "unavailable" | "busy"): void;
  log(stage: string): void;
  finish(): void;
  redraw(bytes?: Uint8Array): void;
  reread(): void;
  sendEof(): void;
}

export type { AskedQuestion, CallAddress, FsWatcher, Live, TerminalOwner };
