import { afterEach, expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import { createCleanups } from "./_cleanups.ts";
import { makeHome } from "./_harness.ts";
import { becomes, connectedTo, daemonOver, endAtTheEnd } from "./_real-daemon.ts";

/*
 * The daemon's own entry, as a process, over a seat whose inbox socket never finishes closing: its stop cannot finish,
 * the force deadline passes, and the process exits at it instead of waiting on the socket for ever. The entry is
 * _hung-inbox-daemon.ts, which runs src/daemon-entry.ts with that socket and a clock whose timers are fifteen times
 * faster, so the deadline is a second. A daemon that waited on the socket (as it did before) never exits, which fails
 * this test by the runner's own limit and not by an assertion: nothing in a hung process says it is hung.
 */

const ENTRY = Bun.fileURLToPath(new URL("./_hung-inbox-daemon.ts", import.meta.url));
const DEADLINE_LINE = "the shutdown deadline had passed before the run ended";
const SEAT = "alpha";
/** The program a Claude seat runs here: it holds its terminal open and does nothing else. */
const CLAUDE = "#!/bin/sh\nexec cat\n";

// What the check allows a test; the stop itself takes a second.
const TEST_MS = 30_000;

setDefaultTimeout(TEST_MS);

const cleanups = createCleanups();
afterEach(cleanups.runAll);

test("a daemon whose inbox socket never finishes closing exits at its deadline and says what it did not finish", async () => {
  const home = await makeHome();
  cleanups.add(home.remove);
  // A seat takes an inbox socket only when its program is a harness with an input box, which `claude` is by name.
  await Bun.write(`${home.providerBinDir}/claude`, CLAUDE);
  const place = { root: home.rootDir, home: home.dir, binDir: home.providerBinDir, cleanups };
  const daemon = daemonOver(ENTRY, place);
  const stderr = new Response(daemon.stderr).text();
  const host = await connectedTo(home.rootDir);
  expect((await host.spawn({ seat: SEAT, provider: "claude", workDir: home.dir })).ok).toBe(true);
  const seatPid = await becomes("the seat's pid", async (): Promise<number | undefined> => {
    const listed = await host.list();
    if (!listed.ok) {
      return undefined;
    }
    return listed.value.seats.find((row) => row.seat === SEAT)?.pid;
  });
  endAtTheEnd(cleanups, seatPid);
  await becomes("the seat's inbox socket", async (): Promise<string | undefined> => {
    const listed = await host.list();
    if (!listed.ok) {
      return undefined;
    }
    return listed.value.seats.find((row) => row.seat === SEAT)?.inbox;
  });
  host.close();
  daemon.kill("SIGTERM");
  const code = await daemon.exited;
  const lines = (await stderr).split("\n").filter((line) => line.includes(DEADLINE_LINE));
  expect(code).toBe(0);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain("not reached:");
  expect(lines[0]).toContain("the daemon blocks (messaging pump, turn inbox, history retention)");
});
