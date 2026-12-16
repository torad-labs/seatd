import { expect, test } from "@seatd/host/_seated-tests";
import { type CaptureResult, readCaptureResult } from "@seatd/protocol/verb-capture";
import type { ReadScreenResult } from "@seatd/protocol/verb-results-seat-input";
import type { StatusPressure, StatusScreen } from "@seatd/protocol/verb-results-status";
import { CSI } from "@seatd/screen-engine/terminal-style";
import type { MemoryTerminal } from "#features/seats/terminal-holder.memory.ts";
import { createCleanups } from "./_cleanups.ts";
import { type BootedDaemon, unwrap } from "./_harness.ts";
import { memoryHolder, memoryHolderRig, terminalOf } from "./_memory-holder-rig.ts";

const seat = "output-gap";
const encoder = new TextEncoder();

async function capture(daemon: BootedDaemon): Promise<CaptureResult> {
  return unwrap(await daemon.host.call("capture", { args: { seat }, read: readCaptureResult }));
}

async function screenOf(daemon: BootedDaemon): Promise<StatusScreen | undefined> {
  return unwrap(await daemon.host.status(seat)).screen;
}

async function pressureOf(daemon: BootedDaemon): Promise<StatusPressure | undefined> {
  return unwrap(await daemon.host.status(seat)).pressure;
}

test("capture and status report loss until a clean handover restores the bytes the live queue missed; the run's drop stays counted until the daemon that heard it stops", async () => {
  const cleanups = createCleanups();
  try {
    const rig = memoryHolderRig(cleanups);
    const home = await rig.freshHome();
    const holder = memoryHolder();
    const first = await rig.bootOver(home, holder);
    const { pid } = unwrap(await first.host.spawn({ seat, provider: "/bin/cat" }));
    const terminal = terminalOf(holder, pid);
    terminal.emit(encoder.encode("before "));
    expect((await capture(first)).isTruncated).toBe(false);
    expect(await screenOf(first)).not.toHaveProperty("isIncomplete");
    expect(await pressureOf(first)).toBeUndefined();
    terminal.evict(encoder.encode("missing "));
    terminal.emit(encoder.encode("after"));
    const live = await capture(first);
    expect(live.isTruncated).toBe(true);
    expect(live.text).toContain("before after");
    expect(await screenOf(first)).toMatchObject({ isIncomplete: true });
    expect(await pressureOf(first)).toEqual({ outputGaps: 1 });
    await first.stop();
    const second = await rig.bootOver(home, holder);
    const restored = await capture(second);
    expect(restored.isTruncated).toBe(false);
    expect(restored.text).toContain("before missing after");
    expect(await screenOf(second)).not.toHaveProperty("isIncomplete");
    // The count is this daemon's: the next one starts the run it takes over from nothing.
    expect(await pressureOf(second)).toBeUndefined();
    expect(unwrap(await second.host.list()).seats.find((row) => row.seat === seat)?.pid).toBe(pid);
  } finally {
    await cleanups.runAll();
  }
});

/** What the memory holder's replay keeps (`memoryHolder`). */
const REPLAY_KEEPS_BYTES = 1_048_576;
/** Output past that, so the replay a takeover finds is cut. */
const OVERFLOW_BYTES = 65_536;
const PAST_THE_REPLAY_BYTES: number = REPLAY_KEEPS_BYTES + OVERFLOW_BYTES;

test("a daemon that takes over a seat whose replay the holder cut counts the loss at once", async () => {
  const cleanups = createCleanups();
  try {
    const rig = memoryHolderRig(cleanups);
    const home = await rig.freshHome();
    const holder = memoryHolder();
    const first = await rig.bootOver(home, holder);
    const { pid } = unwrap(await first.host.spawn({ seat, provider: "/bin/cat" }));
    await first.stop();
    terminalOf(holder, pid).emit(encoder.encode("x".repeat(PAST_THE_REPLAY_BYTES)));
    const second = await rig.bootOver(home, holder);
    expect(await screenOf(second)).toMatchObject({ isIncomplete: true });
    expect(await pressureOf(second)).toEqual({ outputGaps: 1 });
  } finally {
    await cleanups.runAll();
  }
});

const globe = encoder.encode("🌎");
const splitAt = 2;
const cuts = [
  { name: "ordinary", before: "hello ", after: "world" },
  { name: "utf", before: globe.slice(0, splitAt), after: globe.slice(splitAt) },
  { name: "clear", before: `abcd${CSI}`, after: "2JX" },
  { name: "wrap", before: "", after: "Z" },
  { name: "alternate", before: `shell${CSI}?1049hmenu`, after: `${CSI}?1049l` },
  { name: "saved", before: "abc\u001b7def", after: "\u001b8X" },
];

function terminalBytes(text: string | Uint8Array): Uint8Array {
  if (typeof text === "string") {
    return encoder.encode(text);
  }
  return text;
}

test("after handover each terminal continues parsing like the uninterrupted control", async () => {
  const cleanups = createCleanups();
  try {
    const rig = memoryHolderRig(cleanups);
    const home = await rig.freshHome();
    const holder = memoryHolder();
    const maxSeats = cuts.length * 2;
    const first = await rig.bootOver(home, holder, { maxSeats });
    const pending: {
      name: string;
      pid: number;
      terminal: MemoryTerminal;
      suffix: Uint8Array;
      screen: ReadScreenResult;
    }[] = [];
    for (const { name, before, after } of cuts) {
      const control = `control-${name}`;
      const started = unwrap(await first.host.spawn({ seat: control, provider: "/bin/cat" }));
      const { pid } = unwrap(await first.host.spawn({ seat: name, provider: "/bin/cat" }));
      const terminal = terminalOf(holder, pid);
      const prefix = terminalBytes(before || "x".repeat(terminal.size.cols));
      const suffix = terminalBytes(after);
      terminalOf(holder, started.pid).emit(new Uint8Array([...prefix, ...suffix]));
      terminal.emit(prefix);
      const screen = unwrap(await first.host.readScreen(control));
      pending.push({ name, pid, terminal, suffix, screen });
    }
    expect(await first.stop()).toBe(0);
    for (const { terminal, suffix } of pending) {
      terminal.emit(suffix);
    }
    const next = await rig.bootOver(home, holder, { maxSeats });
    const roster = unwrap(await next.host.list()).seats;
    for (const { name, pid, screen } of pending) {
      expect(roster.find((row) => row.seat === name)?.pid).toBe(pid);
      expect(unwrap(await next.host.readScreen(name))).toEqual(screen);
    }
  } finally {
    await cleanups.runAll();
  }
});
