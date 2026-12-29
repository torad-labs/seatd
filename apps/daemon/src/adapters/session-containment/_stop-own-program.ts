import { STRAY_PROGRAM } from "@seatd/host/_stray-world";
import { createMemoryLogger } from "@seatd/host/logger.memory";
import { parseScopeName } from "#kernel/scope-name.ts";
import { hostFacts, pidsOver } from "./_session-worlds.ts";
import type { OwnProcess } from "./own-processes.ts";
import { createSessionScopes } from "./seat-scopes.adapter.ts";

/*
 * A daemon run by hand inside a seat, which then stops that seat (scope-stop-own.integration.test.ts): the test starts
 * it with the seat's own variables and names the seat's scope, and it stops that scope. Before it does, it starts what
 * a daemon runs: a holder in a session of its own, holding a program whose environment names no seat, as one the host
 * hides does, and a command that inherits the daemon's whole environment. It takes a hangup and runs on, as the daemon
 * does, and writes what it started and what the stop answered.
 */

const STOP_TIMEOUT_MS = 1000;
const WAITING = "setInterval(() => undefined, 1_000_000);";
const QUIET = { stdin: "ignore", stdout: "ignore", stderr: "ignore" } as const;
const HOLDER_PROGRAM = `const held = Bun.spawn([process.execPath, "--eval", ${JSON.stringify(WAITING)}], {
  detached: true, env: {}, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
console.log(held.pid); ${WAITING}`;

process.on("SIGHUP", () => undefined);

const scope = parseScopeName(Bun.argv.at(-1) ?? "");
if (!scope.ok) {
  throw new Error("the test named no scope");
}
const holder = Bun.spawn([process.execPath, "--eval", HOLDER_PROGRAM], {
  ...QUIET,
  detached: true,
  stdout: "pipe",
});
const said: { readonly value?: Uint8Array | undefined } = await holder.stdout.getReader().read();
const held = Number(new TextDecoder().decode(said.value).trim());
const command = Bun.spawn([...STRAY_PROGRAM, "idle"], QUIET);
const holderFact = hostFacts.identity(holder.pid);
if (holderFact.kind !== "known") {
  throw new Error("the holder did not start");
}
const ownProcesses: readonly OwnProcess[] = [
  { pid: process.pid },
  { pid: holder.pid, start: holderFact.value.start },
];
await Bun.write(Bun.stdout, `${JSON.stringify({ holder: holder.pid, held, command: command.pid })}\n`);
const scopes = createSessionScopes({
  facts: hostFacts,
  pids: pidsOver(hostFacts),
  ids: { uuid: (): string => crypto.randomUUID(), token: (): string => "00aa11bb" },
  logger: createMemoryLogger(),
  root: { tag: "r00000000", isDefault: false },
  stopTimeoutMs: STOP_TIMEOUT_MS,
  ownProcesses: () => ownProcesses,
});
await Bun.write(Bun.stdout, `${JSON.stringify({ outcome: await scopes.stop(scope.value) })}\n`);
process.exit(0);
