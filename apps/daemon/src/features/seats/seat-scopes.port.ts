import type { ExactProcess, PidOnly } from "@seatd/host/process-signals.port";
import type { ScopeName } from "#kernel/scope-name.ts";
import type { CapName } from "#kernel/seat-caps.ts";
import type { SeatGroup } from "#kernel/seat-group.ts";
import type { SeatName } from "#kernel/seat-name.ts";

/*
 * A seat's containment (.dev/plans/macos-support, milestone 04): what holds a seat's processes, bounds what they use
 * where the host can, and lets the daemon prove nothing of a seat outlives it. Whether a process is in it is
 * ContainmentMembership's to answer (@seatd/host). Each platform's adapter is in its own folder, and every one passes
 * seat-scopes.contract.ts.
 */

/**
 * The caps a seat's scope runs under (`pty/Lifecycle.kt:86-110,382-407`). Memory is a size in seatd's cap grammar,
 * such as `4G`; a quota a percent of one CPU, such as `800%`. A cap left out is not held.
 */
export interface ScopeLimits {
  readonly memoryHigh?: string;
  readonly memoryMax?: string;
  readonly memorySwapMax?: string;
  readonly cpuQuota?: string;
  readonly tasksMax?: number;
  /** CPU and IO weights, 1 to 10000; absent leaves the default of 100 (28-seat-groups.md). */
  readonly cpuWeight?: number;
  readonly ioWeight?: number;
  /** Which process the host prefers to end when it runs out of memory; a preference, not a cap. */
  readonly oomScoreAdjust?: number;
  readonly stopTimeoutSeconds?: number;
}

/** Every cap a scope may hold: the ones a caller may ask of a seat, and the daemon's own swap ceiling. */
export type ScopeCap = CapName | "memorySwapMax";

/** What this host's containment can and cannot do. Fixed for the life of the daemon. */
export interface ContainmentCapabilities {
  /** The caps the host holds for a seat here. A cap not listed is measured at most, never held. */
  readonly enforcedCaps: readonly ScopeCap[];
  /** Whether a group of seats can hold caps of its own. */
  readonly hasGroupCaps: boolean;
  /** Whether a process can leave its seat's containment by its own act. */
  readonly canLeave: boolean;
  /** `accounted`: the host keeps the seat's usage. `summed`: it is added up over the members seen. */
  readonly usage: "accounted" | "summed";
}

/** How a seat's program starts inside its scope. */
export interface ScopeLaunch {
  /** Split the manager's control environment from an isolated workload's. */
  isolatedPrefix?(executable: string): readonly string[];
  readonly isolatedEnv?: Readonly<Record<string, string>>;
  readonly scope: ScopeName;
  /** The argv that goes before the executable. Empty where no wrapper is needed. */
  readonly argvPrefix: readonly string[];
  /** Variables the seat's program must start with for the containment to hold. The daemon alone sets them. */
  readonly env: Readonly<Record<string, string>>;
}

/** `stopped`: it was running and is now ended. `gone`: there was nothing of that id. `failed`: neither is known. */
export type ScopeStopOutcome = "stopped" | "gone" | "failed";

/** The processes a stop leaves alone with all they started, asked at each look, since they come and go meanwhile. */
export type SparedProcesses = () => readonly (ExactProcess | PidOnly)[];

/**
 * One survivor scan. `known` is a scan that answered, and its list is every live seat scope, so an
 * empty list is a real zero. `unknown` is a scan that failed or ran out of time: it knows nothing,
 * and its emptiness proves nothing (`pty/Lifecycle.kt:959-1013`, PR96-T2). `impossible` says why no later scan on this
 * host can answer either, for whoever would wait for one.
 */
export type SurvivorScan =
  | { readonly kind: "known"; readonly scopes: readonly ScopeName[] }
  | { readonly kind: "unknown"; readonly impossible?: string };

/**
 * What seats needs from their containment. The adapter applies the stop timeout and the fallback that ends what
 * ignores the stop. Retries are the seat machine's decision, not the adapter's (`pty/Lifecycle.kt:536-541`).
 */
export interface SeatScopes {
  /** A different manager cannot certify the absence of a previous generation’s scope. */
  readonly containment?: "systemd" | "session";
  readonly capabilities: ContainmentCapabilities;
  /**
   * Every variable this containment may set on a seat's program. A caller's value of any of them never reaches a seat
   * in a scope, whether or not its launch sets it, so a caller cannot steer a seat's containment.
   */
  readonly variables: readonly string[];
  /**
   * How the seat starts in a new scope of its own, or `undefined` only where the operator switched containment off
   * (`SEATD_ALLOW_UNCAPPED`). A seat with a `group` runs in that group, and one without where every seat ran before
   * groups. Throws why a seat cannot be contained.
   */
  prepare(
    seat: SeatName,
    limits: ScopeLimits,
    placement?: { readonly group?: SeatGroup | undefined },
  ): ScopeLaunch | undefined;
  /**
   * Ends every process of the scope. `leader` is the pid the daemon started in it, while that process may still run:
   * where membership is evidence and a leader's environment cannot be read (macOS hides a platform binary's), it is
   * the only way to the leader's tree. A containment the host keeps (systemd) needs no leader.
   */
  stop(scope: ScopeName, leader?: number): Promise<ScopeStopOutcome>;
  /** The command an operator runs to end these scopes by hand, which a refusal that counts them names. */
  reclaimCommandOf(scopes: readonly ScopeName[]): string;
  /**
   * Every live seat scope this daemon's root started, its own seats' included, and for the default root every one
   * that names no root (docs/agent-integration.md, section 10.4), or `unknown` when the scan failed. Never rejects.
   */
  listSurvivors(timeoutMs: number): Promise<SurvivorScan>;
}
