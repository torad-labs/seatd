import type { TimerId } from "#kernel/clock.port.ts";
import { formatPrincipal, type Principal } from "#kernel/principal.ts";
import type { ScopeName } from "#kernel/scope-name.ts";
import type { CapacityCount } from "./seat-capacity.policy.ts";
import { capacityCount } from "./seat-capacity.service.ts";
import type { SeatCore } from "./seat-core.service.ts";
import type { SpawnFailure } from "./seat-service-deps.port.ts";

/*
 * What an operator reading the daemon's log finds for a spawn the daemon refused, the answer to "why did my session
 * get no seat". The first refusal of a requester and kind writes a line and opens a window; the refusals of that
 * pair inside the window write nothing and are counted. When the window ends with a count above zero, one line says
 * how many were held back, so a burst of retries that ends in a success is still told. A window that ends with
 * nothing held is forgotten. Drain says what is still held. The lines carry the kind, the requester as the daemon
 * names it, the occupancy of a capacity refusal and the counts, and nothing the spawn asked to run.
 *
 * A conflict the caller is answered with and retries on purpose, a name or label already taken, is no refusal here.
 * A launch that failed after admission, by the holder or by a pipe launcher's report, is told by a fixed category: its
 * reason can name what the spawn asked to run.
 */

/** How long a refusal's line holds back the same requester's later lines of the same kind. */
const REFUSAL_LOG_WINDOW_MS = 60_000;

/** What the log says was refused or failed: a spawn's refusals by their failure kind, a launch that failed, and a pipe launcher's adoption. */
type RefusalKind =
  | "capacityExhausted"
  | "providerUntrusted"
  | "capAboveCeiling"
  | "capNotHeld"
  | "nameRefused"
  | "shuttingDown"
  | "launchFailed"
  | "adoptInUse"
  | "adoptKilled"
  | "adoptNoScope";

/** Only fixed categories may cross the log boundary. Failure text can include private arguments. */
const CAUSES = [
  { pattern: /ENOENT|no such file|not found/iu, label: "missing" },
  { pattern: /EPERM|EACCES|permission denied/iu, label: "permission" },
  { pattern: /too large|E2BIG/iu, label: "size" },
  { pattern: /timeout|timed out/iu, label: "timeout" },
  { pattern: /scope|systemd/iu, label: "scope" },
  { pattern: /cannot execute|exec format/iu, label: "binary" },
] as const;

interface Refusal {
  readonly requester: Principal;
  readonly launch?: { readonly reason: string; readonly isPipe: boolean } | undefined;
  readonly kind: RefusalKind;
  /** The scope the refused launch would have taken over, which holds its slot already. */
  readonly adoptedScope?: ScopeName | undefined;
}

/** One requester's one kind: the lines written for it since it was last quiet. */
interface RefusalWindow {
  readonly launch: string | undefined;
  readonly requester: string;
  readonly kind: RefusalKind;
  held: number;
  timer: TimerId | undefined;
}

const windowsByCore = new WeakMap<SeatCore, Map<string, RefusalWindow>>();

function windowsOf(core: SeatCore): Map<string, RefusalWindow> {
  const known = windowsByCore.get(core);
  if (known !== undefined) {
    return known;
  }
  const fresh = new Map<string, RefusalWindow>();
  windowsByCore.set(core, fresh);
  return fresh;
}

/** The spawn refusals the log tells, and nothing for the conflicts; a launch failure is told where the launch ends. */
function refusalKindOf(failure: SpawnFailure): RefusalKind | undefined {
  switch (failure.kind) {
    case "capacityExhausted":
    case "providerUntrusted":
    case "capAboveCeiling":
    case "capNotHeld":
    case "nameRefused":
    case "shuttingDown":
      return failure.kind;
    case "alreadyLive":
    case "labelTaken":
    case "launchFailed":
      return undefined;
    default: {
      const unreachable: never = failure;
      throw new Error(`unreachable spawn failure ${JSON.stringify(unreachable)}`);
    }
  }
}

/** The requester as the daemon spells it in its log. An attach principal's mint id is a capability, so only its kind. */
function requesterOf(principal: Principal): string {
  if (principal.kind === "attach") {
    return principal.kind;
  }
  return formatPrincipal(principal);
}

/** The slots held against the ceiling, `N/M`. */
function occupancyOf(count: CapacityCount): string {
  return `${count.occupied.length + count.survivors.length}/${count.maxSeats}`;
}

function writeHeld(core: SeatCore, window: RefusalWindow): void {
  const fields: Record<string, unknown> = {
    kind: window.kind,
    requester: window.requester,
    held: window.held,
  };
  if (window.launch !== undefined) {
    fields.launch = window.launch;
  }
  core.deps.logger.warn("spawns were refused and their lines held back", fields);
}

function arm(core: SeatCore, key: string, window: RefusalWindow): void {
  window.timer = core.deps.clock.setTimer(REFUSAL_LOG_WINDOW_MS, (): void => {
    closeWindow(core, key);
  });
}

/** Ends a window: the count held back is told and a new window opens, or, with none, the pair is forgotten. */
function closeWindow(core: SeatCore, key: string): void {
  const windows = windowsOf(core);
  const window = windows.get(key);
  if (window === undefined) {
    return;
  }
  if (window.held === 0) {
    windows.delete(key);
    return;
  }
  writeHeld(core, window);
  window.held = 0;
  arm(core, key, window);
}

/** Writes the line for a refusal, or counts it held back when its requester's line of the same kind is in its window. */
function logRefusal(core: SeatCore, refusal: Refusal): void {
  const requester = requesterOf(refusal.requester);
  let launch: string | undefined;
  if (refusal.launch !== undefined) {
    const { reason, isPipe } = refusal.launch;
    // endedBeforeScope relays this command's output and exit status to the caller. The
    // launcher is only releasing its reservation, and running the command again is unsafe.
    if (isPipe && reason === "the program ended before it was seen in its scope") {
      core.deps.logger.info("pipe program ended before registration", { requester });
      return;
    }
    let source = "holder";
    if (isPipe) {
      source = "pipe";
    }
    const cause = CAUSES.find(({ pattern }) => pattern.test(reason))?.label ?? "other";
    launch = `${source}/${cause}`;
  }
  const key = `${requester}\u0000${refusal.kind}\u0000${launch ?? ""}`;
  const windows = windowsOf(core);
  const open = windows.get(key);
  if (open !== undefined) {
    open.held += 1;
    return;
  }
  const fields: Record<string, unknown> = { kind: refusal.kind, requester };
  if (launch !== undefined) {
    fields.launch = launch;
  }
  if (refusal.kind === "capacityExhausted") {
    fields.occupancy = occupancyOf(capacityCount(core, { adoptedScope: refusal.adoptedScope }));
  }
  core.deps.logger.warn("a spawn was refused", fields);
  const window: RefusalWindow = { requester, launch, kind: refusal.kind, held: 0, timer: undefined };
  windows.set(key, window);
  arm(core, key, window);
}

/** The refusals still held back are told, and no window stays open: for the daemon's drain. */
function flushRefusalLog(core: SeatCore): void {
  const windows = windowsOf(core);
  for (const window of windows.values()) {
    if (window.timer !== undefined) {
      core.deps.clock.clearTimer(window.timer);
    }
    if (window.held > 0) {
      writeHeld(core, window);
    }
  }
  windows.clear();
}

export { flushRefusalLog, logRefusal, REFUSAL_LOG_WINDOW_MS, type Refusal, type RefusalKind, refusalKindOf };
