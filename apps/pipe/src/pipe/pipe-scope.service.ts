import type { ChildExit, PipeChild, PipeRunDeps } from "./pipe-run.types.ts";

/*
 * Whether the process `seatd-pipe` started through a wrapper reached the seat's containment (docs/architecture.md section
 * 2). A wrapper, such as `systemd-run --user --scope` on Linux, asks the host for the containment, moves itself into
 * it, and only then execs the program in place, so the pid is in the containment from before the program runs until
 * it ends. One that ends without being seen there is a wrapper that could not make the containment, or a program that
 * ran and ended between two looks. A launch with no wrapper is never looked at: its process is the program, in its
 * containment from its first instruction.
 */

/** How often the launcher looks whether the program has reached its containment. */
const SCOPE_POLL_MS = 10;
/**
 * How long the launcher waits for the program to reach its containment before it reports it started anyway, under
 * the 30 s seatd waits for the report (`seat-pipes.service.ts`), which judges it then by its own looks.
 */
const SCOPE_WAIT_MS = 20_000;
/** How many looks in a row may find the host unable to say, for a process that has not ended, before it stops. */
const UNREAD_LOOKS = 3;

/** Where the program stands: in its containment, ended before it was seen there, or not seen there yet. */
type ScopeArrival =
  | { readonly kind: "inScope" }
  | { readonly kind: "endedFirst"; readonly exit: ChildExit }
  | { readonly kind: "notYet" };

/** What the looks know so far: how the process ended, if it did, and how many looks in a row the host could not say. */
interface Looks {
  readonly deps: Pick<PipeRunDeps, "membershipOf" | "sleep">;
  readonly pid: number;
  readonly scope: string;
  exit: ChildExit | undefined;
  exitError: unknown;
  unread: number;
}

async function lookAgain(looks: Looks, waitedMs: number): Promise<ScopeArrival> {
  if (looks.exitError !== undefined) {
    throw looks.exitError;
  }
  if (waitedMs >= SCOPE_WAIT_MS) {
    return { kind: "notYet" };
  }
  const membership = looks.deps.membershipOf(looks.scope, looks.pid);
  if (membership === "inside") {
    return { kind: "inScope" };
  }
  if (looks.exit !== undefined) {
    return { kind: "endedFirst", exit: looks.exit };
  }
  // A process that is gone is outside, and its end comes by the next look; one that runs on where the host cannot say
  // is on a host whose containment cannot be read, where only seatd's own looks can tell.
  if (membership === "unknown") {
    looks.unread += 1;
  } else {
    looks.unread = 0;
  }
  if (looks.unread > UNREAD_LOOKS) {
    return { kind: "notYet" };
  }
  await looks.deps.sleep(SCOPE_POLL_MS);
  return await lookAgain(looks, waitedMs + SCOPE_POLL_MS);
}

/** Waits for the started process to reach the seat's containment, or to end first, for up to `SCOPE_WAIT_MS`. */
function arrivalIn(
  deps: Pick<PipeRunDeps, "membershipOf" | "sleep">,
  started: { readonly child: PipeChild; readonly scope: string },
): Promise<ScopeArrival> {
  const looks: Looks = {
    deps,
    pid: started.child.pid,
    scope: started.scope,
    exit: undefined,
    exitError: undefined,
    unread: 0,
  };
  void started.child.exited.then(
    (exit) => {
      looks.exit = exit;
    },
    (error: unknown) => {
      looks.exitError = error;
    },
  );
  return lookAgain(looks, 0);
}

export { arrivalIn, SCOPE_POLL_MS };
