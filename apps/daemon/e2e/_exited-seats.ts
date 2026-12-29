import { type BootedDaemon, unwrap } from "./_harness.ts";

/* The way a sim seat ends, for the tests of a seat that has exited. */

/** The next write ends the program. Wait for the daemon to report its exit. */
export async function exitOnWrite(daemon: BootedDaemon, seat: string): Promise<void> {
  unwrap(await daemon.host.subscribe(seat));
  unwrap(await daemon.host.write({ seat, bytes: "go\n" }));
  for await (const event of daemon.host.events()) {
    if (event.kind === "exit" && event.seat === seat) {
      return;
    }
  }
  throw new Error(`seat ${seat} never reported an exit`);
}

export async function startAndExit(daemon: BootedDaemon, seat: string): Promise<void> {
  unwrap(await daemon.host.start({ seat, provider: "claude", workDir: daemon.home.rootDir }));
  await exitOnWrite(daemon, seat);
}
