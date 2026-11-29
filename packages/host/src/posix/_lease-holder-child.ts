import { createFlockLease } from "../darwin/flock-lease.adapter.ts";
import { createAbstractSocketLease } from "../linux/abstract-socket-lease.adapter.ts";
import type { Result } from "../result.ts";
import type { HeldLease, LeaseRefused, SocketLease } from "../socket-lease.port.ts";

/*
 * Another process that holds a lease, for the lease's suite: it takes its platform's lease on the path it is given
 * (Linux's under the prefixes it is given), starts a child that outlives it when asked to, says so on one line, and
 * waits to be killed.
 */

const [platform = "", path = "", prefixes = "[]", withChild = ""]: readonly string[] = Bun.argv.slice(2);
let lease: SocketLease = createAbstractSocketLease({ prefixes: JSON.parse(prefixes) });
if (platform === "darwin") {
  lease = createFlockLease();
}
const held: Result<HeldLease, LeaseRefused> = await lease.acquire(path);
if (!held.ok) {
  await Bun.write(Bun.stdout, `${JSON.stringify({ isHeld: false, detail: held.error.detail })}\n`);
  process.exit(1);
}
let child: number | undefined;
if (withChild === "with-child") {
  const sleeper = Bun.spawn(["sleep", "60"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  sleeper.unref();
  child = sleeper.pid;
}
await Bun.write(Bun.stdout, `${JSON.stringify({ isHeld: true, child })}\n`);
await new Promise<never>(() => undefined);
