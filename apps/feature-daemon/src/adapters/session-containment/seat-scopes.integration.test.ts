import { setDefaultTimeout } from "bun:test";
import { seatScopesContract } from "#features/seats/seat-scopes.contract.ts";
import { sessionScopeWorld } from "./_session-worlds.ts";

/*
 * Session containment's SeatScopes passes the containment suite (.dev/plans/macos-support, milestone 10) over real
 * processes on this host: on Linux in the ordinary check, where it needs no systemd, and natively on a Mac.
 */

/** A stop waits out its timeout and its rounds on a loaded host. */
const SESSION_TIMEOUT_MS = 30_000;

setDefaultTimeout(SESSION_TIMEOUT_MS);

seatScopesContract("session containment, over this host's processes", sessionScopeWorld, "none");
