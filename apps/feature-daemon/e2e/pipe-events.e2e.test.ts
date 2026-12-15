import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import type { PipeEvent, PipeEventStream } from "@seatd/protocol/pipe-events";
import { realPathOf } from "#adapters/host-files/_real-path.ts";
import { awaitValue } from "./_awaits.ts";
import { bootWithWorkDir, childEnvironment, LONG_TEST_TIMEOUT_MS } from "./_cli.ts";
import { createFleetWorld, type FleetDaemon } from "./_fleet.ts";
import { scriptOf, unwrap } from "./_harness.ts";
import { connectInbox, untilReceipt } from "./_inbox-socket.ts";
import { desktopSession, linesRead } from "./_pipe-desktop.ts";

const ENTRY = Bun.fileURLToPath(new URL("../../pipe/src/main.ts", import.meta.url));
const world = createFleetWorld();
afterEach(world.runAll);

/** A separate consumer, ready only after the first bytes actually arrived (no timing assumption). */
async function subscribe(daemon: FleetDaemon, path: string): Promise<{ result: Promise<string> }> {
  const observer = Bun.spawn([process.execPath, ENTRY, "--subscribe", path], {
    env: childEnvironment({}, daemon.home.rootDir),
    cwd: daemon.home.dir,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  world.onCleanup(() => observer.kill());
  const first = observer.stdout.getReader();
  const chunk = await first.read();
  first.releaseLock();
  if (chunk.done) {
    throw new Error(await new Response(observer.stderr).text());
  }
  const result = Promise.all([Array.fromAsync(observer.stdout), observer.exited]).then(([tail, code]) => {
    if (code !== 0) {
      throw new Error(`incomplete subscription: ${code}`);
    }
    return new TextDecoder().decode(Bun.concatArrayBuffers([chunk.value, ...tail]));
  });
  return { result };
}

function textOf(events: readonly PipeEvent[], stream: PipeEventStream): string {
  const decoder = new TextDecoder();
  let text = "";
  for (const event of events) {
    if (event.kind === "data" && event.stream === stream) {
      text += decoder.decode(Uint8Array.fromBase64(event.base64), { stream: true });
    }
  }
  return text + decoder.decode();
}

function expectChildOnly(events: readonly PipeEvent[], stdout: string): void {
  // The launcher closes Desktop's unfinished turn. The child itself printed only its two read receipts.
  const childOutput = textOf(events, "stdout");
  expect(
    childOutput
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).type),
  ).toEqual(["read", "read"]);
  expect(stdout.startsWith(childOutput)).toBe(true);
  expect(JSON.parse(stdout.slice(childOutput.length))).toMatchObject({
    type: "result",
    subtype: "error_during_execution",
  });
}

test(
  "two independent subscribers see the real child input, including a single seatd injection, and its exact output",
  async () => {
    const { daemon, workDir, transcriptHome } = await bootWithWorkDir(world, {
      scriptFor: scriptOf([]),
      execPolicy: "any",
    });
    const path = `${realPathOf(daemon.home.dir)}/events`;
    const desktop = await desktopSession(
      { daemon, workDir, transcriptHome, events: path },
      crypto.randomUUID(),
      `local_${crypto.randomUUID()}`,
    );
    world.onCleanup(() => desktop.process.kill());
    const socket = await awaitValue(
      daemon,
      async () => {
        const listed = unwrap(await daemon.host.list());
        return listed.seats.find((seat) => seat.seat === "desk")?.inbox;
      },
      { what: "registered pipe inbox" },
    );
    const first = await subscribe(daemon, path);
    const inbox = await connectInbox(socket);
    world.onCleanup(() => inbox.close());
    const text = "Only the daemon knows this message 🪶";
    inbox.send({ id: "only", text, from: "another-app" });
    await untilReceipt(daemon, inbox, { id: "only", receipt: "settled" });
    const late = await subscribe(daemon, path);
    const { stdout, code } = await desktop.end();
    expect(code).toBe(0);
    const wire = await first.result;
    expect(await late.result).toBe(wire);
    const events: PipeEvent[] = wire
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(events[0]).toMatchObject({ v: 1, seq: 1, child: 1, kind: "started" });
    expect(events.map((event) => event.seq)).toEqual(events.map((_, i) => i + 1));
    expect(new Set(events.map((event) => event.run)).size).toBe(1);
    expect(events.slice(-2)).toMatchObject([
      { kind: "exited", child: 1, code: 0 },
      { kind: "closed", code: 0 },
    ]);
    const input = textOf(events, "stdin")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(input).toEqual([...linesRead(stdout)]);
    expect(input.filter((line) => JSON.stringify(line).includes(text))).toHaveLength(1);
    expectChildOnly(events, stdout);
  },
  LONG_TEST_TIMEOUT_MS,
);
