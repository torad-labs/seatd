import type { JsonObject } from "./json-value.types.ts";
import type { EvidenceKind } from "./pipe-interfaces.types.ts";

/** Pipe Stream v2: durable, line-framed, typed NDJSON stream. See docs/pipes-and-programs.md. */

type PipeStreamV2Descriptor = "stdout" | "stderr";

/** `snapshot` is only read: launchers before revision 2 of the recorder wrote what a process used several times a second. */
type PipeProcessEventKind = "started" | "exited" | "snapshot";

/**
 * `events`: a process below the program, told of by the host as it started and ended. `sampled`: one found by looking,
 * where the host tells nothing. The program itself is `partial`: neither proves that nothing else ran.
 */
type PipeProcessCoverage = "complete" | "events" | "sampled" | "partial";

type PipeEntityKind = "turn" | "prompt" | "task" | "process" | "input" | "session";

type PipeOutcomeStatus =
  | "accepted"
  | "entered"
  | "applied"
  | "completed"
  | "refused"
  | "failed"
  | "uncertain";

type PipeGapReason =
  | "torn-tail"
  | "stream-incomplete"
  | "drain-timeout"
  | "post-exit-limit"
  | "append-failed"
  | "dropped"
  | "unreadable"
  | "adapter-stopped";

type PipeGapStream = PipeStreamV2Descriptor | "stdin" | "journal" | "process";

interface PipeProcessUse {
  readonly memoryBytes: number;
  readonly cpuUserUsec: number;
  readonly cpuSystemUsec: number;
}

type PipeOutputFrameBody =
  | {
      readonly kind: "output";
      readonly descriptor: PipeStreamV2Descriptor;
      readonly text: string;
      readonly partial?: true;
    }
  | {
      readonly kind: "output";
      readonly descriptor: PipeStreamV2Descriptor;
      readonly base64: string;
      readonly partial?: true;
    };

/** The terminal a launcher held for its program, in character cells. */
interface PipeProcessTerminal {
  readonly cols: number;
  readonly rows: number;
}

/** How a program's windows were shown: the most pictures in a second, and whether requests to act in them were taken. */
interface PipeProcessWindow {
  readonly fps: number;
  readonly hasAccessibility: boolean;
}

interface PipeProcessFrameBody {
  readonly kind: "process";
  readonly event: PipeProcessEventKind;
  readonly pid: number;
  readonly parentPid: number | null;
  readonly command: string;
  readonly cwd?: string;
  readonly coverage: PipeProcessCoverage;
  /**
   * Present when the program ran on a terminal the launcher held, and not on two pipes. Its `stdout` frames are then
   * that terminal's bytes, what the program wrote to either descriptor as the terminal passed it on, and it has no
   * `stderr` frames.
   */
  readonly terminal?: PipeProcessTerminal;
  /**
   * Present when the launcher showed the program's windows. Its `stdout` frames are then the recorder's lines, and what
   * the program itself wrote to either descriptor is its `stderr`.
   */
  readonly window?: PipeProcessWindow;
  readonly code?: number | null;
  readonly signal?: string | null;
  readonly use?: PipeProcessUse;
}

interface PipeCatalogFrameBody {
  readonly kind: "catalog";
  readonly catalogRev: number;
  readonly adapter: string;
  readonly revision?: string;
  readonly facts: Readonly<Record<string, JsonObject>>;
  readonly actions: Readonly<Record<string, JsonObject>>;
  readonly interfaces: readonly string[];
  readonly evidenceKinds?: readonly EvidenceKind[];
}

interface PipeFactFrameBody {
  readonly kind: "fact";
  readonly catalogRev: number;
  readonly generation: number;
  readonly factId?: string;
  readonly revision?: string;
  readonly fact: string;
  readonly evidence: EvidenceKind;
  readonly entity?: string;
  readonly entityKind?: PipeEntityKind;
  readonly status?: string;
  readonly parents?: readonly string[];
  readonly payload: JsonObject;
}

interface PipeActionFrameBody {
  readonly kind: "action";
  readonly catalogRev: number;
  readonly generation: number;
  readonly actionId: string;
  readonly action: string;
  readonly sender: string;
  readonly entity?: string;
  readonly args: JsonObject;
}

interface PipeOutcomeFrameBody {
  readonly kind: "outcome";
  readonly catalogRev: number;
  readonly generation: number;
  readonly actionId: string;
  readonly status: PipeOutcomeStatus;
  readonly reason?: string;
  readonly payload?: JsonObject;
}

interface PipeGapFrameBody {
  readonly kind: "gap";
  readonly reason: PipeGapReason;
  readonly stream?: PipeGapStream;
  readonly detail?: string;
  readonly lostBytes?: number;
}

interface PipeClosedFrameBody {
  readonly kind: "closed";
  readonly code: number;
  readonly isSealed: boolean;
}

type PipeStreamV2Body =
  | PipeOutputFrameBody
  | PipeProcessFrameBody
  | PipeCatalogFrameBody
  | PipeFactFrameBody
  | PipeActionFrameBody
  | PipeOutcomeFrameBody
  | PipeGapFrameBody
  | PipeClosedFrameBody;

interface PipeStreamV2Envelope {
  readonly v: 2;
  readonly source: string;
  readonly child: number;
  readonly seq: number;
  readonly at: number;
}

type PipeStreamV2Frame = PipeStreamV2Envelope & PipeStreamV2Body;

type PipeStreamV2FailureKind =
  | "malformed"
  | "oversize"
  | "truncated"
  | "source-changed"
  | "sequence-gap"
  | "after-closed";

interface PipeStreamV2Failure {
  readonly kind: PipeStreamV2FailureKind;
  readonly reason: string;
}

interface PipeStreamV2Push {
  readonly frames: readonly PipeStreamV2Frame[];
  readonly failure: PipeStreamV2Failure | undefined;
}

interface PipeStreamV2End {
  readonly failure: PipeStreamV2Failure | undefined;
  readonly isClosed: boolean;
  readonly isSealed: boolean;
  readonly hasGap: boolean;
  readonly omittedPrefixCount: number;
  readonly lastSeq: number;
}

interface PipeFramerTimer {
  after(milliseconds: number, fire: () => void): () => void;
}

export type {
  PipeActionFrameBody,
  PipeCatalogFrameBody,
  PipeClosedFrameBody,
  PipeEntityKind,
  PipeFactFrameBody,
  PipeFramerTimer,
  PipeGapFrameBody,
  PipeGapReason,
  PipeGapStream,
  PipeOutcomeFrameBody,
  PipeOutcomeStatus,
  PipeOutputFrameBody,
  PipeProcessCoverage,
  PipeProcessEventKind,
  PipeProcessFrameBody,
  PipeProcessTerminal,
  PipeProcessUse,
  PipeProcessWindow,
  PipeStreamV2Body,
  PipeStreamV2Descriptor,
  PipeStreamV2End,
  PipeStreamV2Envelope,
  PipeStreamV2Failure,
  PipeStreamV2FailureKind,
  PipeStreamV2Frame,
  PipeStreamV2Push,
};
