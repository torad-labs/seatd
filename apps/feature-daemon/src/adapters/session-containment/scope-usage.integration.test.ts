import { setDefaultTimeout } from "bun:test";
import { scopeUsageContract } from "#features/usage/scope-usage.contract.ts";
import { sessionUsageWorld } from "./_session-reading-worlds.ts";

/*
 * Session containment's ScopeUsage passes the usage suite (.dev/plans/macos-support, milestone 10) over real processes
 * on this host, summing what each process of a scope uses.
 */

const SESSION_TIMEOUT_MS = 30_000;

setDefaultTimeout(SESSION_TIMEOUT_MS);

scopeUsageContract("session containment, summed over this host's processes", sessionUsageWorld);
