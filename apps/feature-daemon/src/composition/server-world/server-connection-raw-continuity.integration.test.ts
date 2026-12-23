import { expect, test } from "bun:test";
import type { InboundMessage } from "@seatd/protocol/messages.types";
import { RioScreen } from "@seatd/screen-engine";
import {
  attachAckOf,
  joinedOutput,
  leadingResponse,
  onlyEvent,
  outputChunk,
  settled,
  untilUnread,
} from "./_connection-peer.ts";
import { hostPeer, liveSeat, printed, startedWorld } from "./_connection-world.ts";

const encoder = new TextEncoder();
const GRID = { cols: 80, rows: 24 };
const HISTORY_CAPTURE_ROWS = 150;
const CSI = "\u001b[";
const STRING_TERMINATOR = "\u001b\\";
const BEGIN_SYNC = `${CSI}?2026h`;
const END_SYNC = `${CSI}?2026l`;
const SYNC_DEADLINE_MS = 150;
const decoder = new TextDecoder();
/** Mouse modes a terminal may hold from before the attach, which the seat never asked for. */
const STALE_MOUSE_MODES = `${CSI}?1002h${CSI}?1006h${CSI}?1007h`;
const OTHER_INPUT_MODES = `${CSI}?1;1004;2004h\u001b=${CSI}20h`;
const REPLAY_EVICTING_CHUNKS = 40;
const REPLAY_CHUNK_BYTES = 1000;
const MODE_REPORT_PARAMETERS = ["1", "1000", "1002", "1005", "1006", "1004", "2004", "1007"] as const;

function modeReports(receiver: RioScreen): string {
  for (const mode of MODE_REPORT_PARAMETERS) {
    receiver.feed(encoder.encode(`${CSI}?${mode}$p`));
  }
  return decoder.decode(receiver.takeReplies());
}

function modeState(isEnabled: boolean): "1" | "2" {
  if (isEnabled) {
    return "1";
  }
  return "2";
}

/** The seat's modes as mode reports: its own normal tracking with UTF-8 reports when it set them, and nothing else. */
function expectedModes(hasCanonicalModes: boolean, hasSeatMouse: boolean): string {
  const canonical = modeState(hasCanonicalModes);
  const mouse = modeState(hasSeatMouse);
  return `${CSI}?1;${canonical}$y${CSI}?1000;${mouse}$y${CSI}?1002;2$y${CSI}?1005;${mouse}$y${CSI}?1006;2$y${CSI}?1004;${canonical}$y${CSI}?2004;${canonical}$y${CSI}?1007;2$y`;
}

interface SplitSequence {
  readonly name: string;
  readonly before: Uint8Array;
  readonly after: Uint8Array;
}

const SPLITS: readonly SplitSequence[] = [
  { name: "CSI color", before: encoder.encode(`${CSI}3`), after: encoder.encode("1mHELLO") },
  { name: "ESC charset", before: encoder.encode("\u001b("), after: encoder.encode("BHELLO") },
  ...["_", "^", "X"].map((kind) => ({
    name: `ESC ${kind} string`,
    before: encoder.encode(`\u001b${kind}unknown`),
    after: encoder.encode(`${STRING_TERMINATOR}HELLO`),
  })),
  {
    name: "UTF-8 OSC title",
    before: encoder.encode("\u001b]0;Ü"),
    after: encoder.encode("title\u0007HELLO"),
  },
  { name: "OSC title", before: encoder.encode("\u001b]0;long"), after: encoder.encode("title\u0007HELLO") },
  {
    name: "DCS string",
    before: encoder.encode("\u001bP1$r0"),
    after: encoder.encode(`;31m${STRING_TERMINATOR}HELLO`),
  },
  {
    name: "UTF-8 glyph",
    before: encoder.encode("界").subarray(0, 1),
    after: encoder.encode("界").subarray(1),
  },
];
/** Apply exactly the output frames a terminal client receives, with no state inspection or repair. */
function receive(screen: RioScreen, messages: readonly InboundMessage[]): void {
  for (const message of messages) {
    if (message.kind === "event" && message.event.kind === "output") {
      screen.feed(encoder.encode(message.event.chunk ?? ""));
    }
  }
}

test.each([
  {
    name: "default input modes",
    hasCanonicalModes: false,
    mouseSetup: "",
    expectedKeyboard: `\u001b>${CSI}20l`,
  },
  {
    name: "canonical input modes evicted from replay",
    hasCanonicalModes: true,
    mouseSetup: "",
    expectedKeyboard: `\u001b=${CSI}20h`,
  },
  {
    name: "UTF-8 mouse setup evicted from replay",
    hasCanonicalModes: true,
    mouseSetup: `${CSI}?1000;1005h`,
    expectedKeyboard: `\u001b=${CSI}20h`,
  },
])(
  "an opted-in raw client's terminal takes the seat's own mouse modes, and only those, after $name",
  async ({ hasCanonicalModes, mouseSetup, expectedKeyboard }) => {
    const world = await startedWorld();
    try {
      const { seat, process } = await liveSeat(world, "raw-scroll");
      if (hasCanonicalModes) {
        await printed(process, `${OTHER_INPUT_MODES}${mouseSetup}`);
        for (let index = 0; index < REPLAY_EVICTING_CHUNKS; index += 1) {
          await printed(process, "x".repeat(REPLAY_CHUNK_BYTES));
        }
      }
      await printed(process, `${CSI}?1049hRAW_TERMINAL`);
      using receiver = new RioScreen(GRID);
      receiver.feed(encoder.encode(STALE_MOUSE_MODES));
      if (!hasCanonicalModes) {
        receiver.feed(encoder.encode(OTHER_INPUT_MODES));
      }
      const peer = await hostPeer(world);
      // Input-mode restoration is explicit, and it carries the seat's mouse modes as the seat set them.
      peer.verb("attach", { seat, inputModes: true });
      await untilUnread(peer, 2);
      await settled();
      const messages = peer.messages();
      expect(attachAckOf(leadingResponse(messages, "raw attach ack")).viewport).toBeUndefined();
      const seed = outputChunk(onlyEvent(messages, 1)) ?? "";
      expect(joinedOutput(messages.slice(2))).not.toContain(`${CSI}?1000;1005h`);
      const hasSeatMouse = mouseSetup.length > 0;
      receiver.feed(encoder.encode(seed));
      expect(modeReports(receiver)).toBe(expectedModes(hasCanonicalModes, hasSeatMouse));
      receive(receiver, messages.slice(2));
      expect(receiver.mode().isAlternateScreen).toBe(true);
      expect(receiver.frame()).toContain("RAW_TERMINAL");
      expect(modeReports(receiver)).toBe(expectedModes(hasCanonicalModes, hasSeatMouse));
      expect(receiver.inputModes()).toEndWith(expectedKeyboard);
      expect(process.written).toHaveLength(0);
    } finally {
      await world.server.close();
    }
  },
);

test("a raw attach redraws a busy alternate screen after its output history rolls over", async () => {
  const world = await startedWorld();
  try {
    const { seat, process } = await liveSeat(world, "raw-complete-paint");
    await printed(process, `${CSI}?1049h${CSI}HRAW_TERMINAL`);
    for (let index = 0; index < REPLAY_EVICTING_CHUNKS; index += 1) {
      await printed(process, `\u001b]0;${"x".repeat(REPLAY_CHUNK_BYTES)}\u0007`);
    }
    const peer = await hostPeer(world);
    peer.verb("attach", { seat, inputModes: true });
    await untilUnread(peer, 2);
    await settled();
    using receiver = new RioScreen(GRID);
    const messages = peer.messages();
    expect(attachAckOf(leadingResponse(messages, "raw attach ack")).viewport).toBeUndefined();
    receive(receiver, messages);
    expect(receiver.mode().isAlternateScreen).toBe(true);
    expect(receiver.frame()).toContain("RAW_TERMINAL");
    expect(process.written).toHaveLength(0);
  } finally {
    await world.server.close();
  }
});

test("raw attach retains terminal scrollback as well as repainting the complete current screen", async () => {
  const world = await startedWorld();
  try {
    const { seat, process } = await liveSeat(world, "raw-history");
    const lines = Array.from({ length: 100 }, (_, index) => `history-line-${index}`).join("\r\n");
    await printed(process, lines);
    const peer = await hostPeer(world);
    peer.verb("attach", { seat, inputModes: true });
    await untilUnread(peer, 2);
    await settled();
    using receiver = new RioScreen(GRID);
    receive(receiver, peer.messages());
    expect(receiver.capture(HISTORY_CAPTURE_ROWS).text).toContain("history-line-0");
    expect(receiver.frame()).toContain("history-line-99");
  } finally {
    await world.server.close();
  }
});

test("the native receiver really makes UTF-8, SGR and urxvt mouse encodings one choice", () => {
  using receiver = new RioScreen(GRID);
  receiver.feed(encoder.encode(`${CSI}?1000h${CSI}?1005h`));
  expect(modeReports(receiver)).toBe(expectedModes(false, true));
  receiver.feed(encoder.encode(`${CSI}?1006h`));
  expect(modeReports(receiver)).toContain(`${CSI}?1005;2$y${CSI}?1006;1$y`);
  receiver.feed(encoder.encode(`${CSI}?1015h${CSI}?1015$p`));
  expect(modeReports(receiver)).toContain(`${CSI}?1005;2$y${CSI}?1006;2$y`);
  expect(receiver.inputModes()).toContain(`${CSI}?1015h`);
  receiver.feed(encoder.encode(`${CSI}?1005h`));
  expect(modeReports(receiver)).toBe(expectedModes(false, true));
  expect(receiver.inputModes()).not.toContain(`${CSI}?1015h`);
});

test("viewport state still clears a receiver's noncanonical mouse tracking and encoding", async () => {
  const world = await startedWorld();
  try {
    const { seat, process } = await liveSeat(world, "viewport-scroll");
    await printed(process, OTHER_INPUT_MODES);
    const peer = await hostPeer(world);
    peer.verb("attach", { seat, viewport: GRID, inputModes: true });
    await untilUnread(peer, 2);
    await settled();
    using receiver = new RioScreen(GRID);
    receiver.feed(encoder.encode(STALE_MOUSE_MODES));
    receive(receiver, peer.messages());
    expect(modeReports(receiver)).toBe(expectedModes(true, false));
    expect(receiver.inputModes()).toContain("\u001b=");
    expect(receiver.inputModes()).toContain(`${CSI}20h`);
    expect(process.written).toHaveLength(0);
  } finally {
    await world.server.close();
  }
});

test("raw attaches to distinct seats preserve each partial sequence without cross-seat state", async () => {
  const world = await startedWorld({ maxSeats: SPLITS.length });
  try {
    for (const [index, split] of SPLITS.entries()) {
      const { seat, process } = await liveSeat(world, `split-output-${index}`);
      using reference = new RioScreen(GRID);
      process.emit(split.before);
      reference.feed(split.before);
      await settled();
      const peer = await hostPeer(world);
      peer.verb("attach", { seat, inputModes: true });
      await untilUnread(peer, 2);
      await settled();
      using receiver = new RioScreen(GRID);
      receive(receiver, peer.messages());
      process.emit(split.after);
      reference.feed(split.after);
      await settled();
      receive(receiver, peer.messages());
      expect(receiver.frame(), split.name).toBe(reference.frame());
      expect(receiver.cells(), split.name).toEqual(reference.cells());
    }
  } finally {
    await world.server.close();
  }
});

test("one raw stream stays identical to unbroken input across repeated synchronized-update deadlines", async () => {
  const world = await startedWorld();
  try {
    const { seat, process } = await liveSeat(world, "split-output");
    using reference = new RioScreen(GRID);
    using receiver = new RioScreen(GRID);
    const peer = await hostPeer(world);
    for (const split of SPLITS) {
      process.emit(encoder.encode(BEGIN_SYNC));
      reference.feed(encoder.encode(BEGIN_SYNC));
      await settled();
      if (split === SPLITS[0]) {
        peer.verb("attach", { seat, inputModes: true });
        await untilUnread(peer, 2);
        await settled();
      }
      receive(receiver, peer.messages());
      process.emit(split.before);
      reference.feed(split.before);
      await settled();
      receive(receiver, peer.messages());
      world.clock.advance(SYNC_DEADLINE_MS);
      world.clock.runDeferred();
      await settled();
      receive(receiver, peer.messages());
      process.emit(split.after);
      reference.feed(split.after);
      process.emit(encoder.encode(END_SYNC));
      reference.feed(encoder.encode(END_SYNC));
      await settled();
      receive(receiver, peer.messages());
      expect(receiver.frame(), split.name).toBe(reference.frame());
      expect(receiver.cells(), split.name).toEqual(reference.cells());
    }
  } finally {
    await world.server.close();
  }
});
