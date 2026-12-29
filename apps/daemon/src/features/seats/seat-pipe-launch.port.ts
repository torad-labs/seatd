import type { PipeModelSwitch } from "@seatd/pipe-plan/model-switch";
import type { AbsolutePath } from "#kernel/absolute-path.ts";
import type { Principal } from "#kernel/principal.ts";
import type { ScopeName } from "#kernel/scope-name.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { SeatExit, SpawnRequest } from "./seat.types.ts";
import type { ExternalLaunch } from "./seat-pipe.port.ts";

/*
 * What a pipe seat's launch is made of (docs/architecture.md): the plan its caller is answered with, the launch the seat
 * service spawns through, a process its caller registers again, and its caller's reports. `seat-pipes.service.ts`
 * runs them.
 */

/** The launch a caller is answered with: the argv it runs, scope wrapper first, and the variables it sets. */
interface PipePlan {
  readonly pipeUsage?: "turn" | undefined;
  readonly seat: SeatName;
  readonly token: string;
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly scope: ScopeName | undefined;
  /** The model switch the program's profile names; absent, the caller relays only. */
  readonly modelSwitch: PipeModelSwitch | undefined;
  /** All configured model switches for this program (multi-provider switching: Gemini, Codex, etc.). */
  readonly modelSwitches?: readonly PipeModelSwitch[] | undefined;
}

/** One pipe launch: what the seat service spawns through, and the plan it settles with once the spawn reaches it. */
interface PipeLaunch {
  readonly external: ExternalLaunch;
  /** Settles with the plan once the seat is admitted and its scope prepared; never, when the spawn is refused first. */
  readonly planned: Promise<PipePlan>;
}

/** A running process its caller registers again: its seat, its pid, the scope it runs in, and the token it carries. */
interface PipeAdoption {
  readonly seat: SeatName;
  readonly pid: number;
  readonly scope: ScopeName | undefined;
  readonly token: string;
  /** The replacement generation the launcher carries into the adoption; absent from older launchers. */
  readonly replacement?: number | undefined;
  /** The generation the running conversation began in; absent from older launchers. */
  readonly conversationSince?: number | undefined;
}

/** A process its caller registers again, with who asked, for the log line that tells a refusal. */
interface PipeRegistration extends PipeAdoption {
  readonly requester: Principal;
  /** Aborts when the authenticated socket carrying this registration closes. */
  readonly connectionLost?: AbortSignal | undefined;
}

/** A registration again that was refused, and why, told to the log. */
interface PipeAdoptRefusal {
  readonly requester: Principal;
  readonly kind: "adoptInUse" | "adoptKilled" | "adoptNoScope";
}

type PipeEvent =
  | { readonly kind: "started"; readonly pid: number }
  | { readonly kind: "failed"; readonly reason: string }
  | { readonly kind: "exited"; readonly exit: SeatExit }
  /**
   * The caller is swapping the model's program under the seat; the old leader's absence is not the seat's exit.
   * `keepsConversation`: the program that comes goes on with the conversation of the one before.
   */
  | { readonly kind: "replacing"; readonly keepsConversation?: true }
  /** The program now running under the seat, by its pid, and the generation its conversation began in, when said. */
  | {
      readonly kind: "replaced";
      readonly pid: number;
      readonly conversationSince?: number | undefined;
    };

/** A report from a pipe seat's caller: the token the seat was planned with, and what became of its process. */
interface PipeReport {
  readonly token: string;
  readonly event: PipeEvent;
  /** The replacement generation the launcher reports, absent from older launchers. */
  readonly replacement?: number | undefined;
  /** Aborts when the authenticated socket carrying this report closes. */
  readonly connectionLost?: AbortSignal | undefined;
}

/** A surviving pipe process recovered at daemon startup before its launcher reconnects. */
interface PipeRecovery {
  readonly seat: SeatName;
  readonly pid: number;
  readonly leaderStart?: string | undefined;
  readonly scope: ScopeName | undefined;
  readonly tokenDigest: string;
  readonly replacement?: number | undefined;
}

/** Updated launch metadata carried when a launcher refreshes a held or recovered pipe seat. */
interface PipeRefresh {
  readonly workDir?: AbsolutePath | undefined;
  readonly hostSession?: string | undefined;
  readonly request?: SpawnRequest | undefined;
}

export type {
  PipeAdoption,
  PipeAdoptRefusal,
  PipeEvent,
  PipeLaunch,
  PipePlan,
  PipeRecovery,
  PipeRefresh,
  PipeRegistration,
  PipeReport,
};
