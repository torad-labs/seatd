// Integration test: a native screen hands raw attach its canonical SGR pen after bounded replay drops the setter.
import { expect, test } from "bun:test";
import { createMemoryLogger } from "@seatd/host/logger.memory";
import { createManualClock } from "@seatd/host/manual-clock.memory";
import { FrameDecoder } from "@seatd/protocol/frame-codec";
import { createRioScreenEngineFactory } from "#adapters/rio-screen/rio-screen.adapter.ts";
import { createScreenService, type ScreenService } from "#features/screen/screen.service.ts";
import { seatNamed } from "#kernel/_seat-names.ts";
import { textFieldOf } from "../src/server/frame-fields.policy.ts";
import { rawInitialPaint } from "../src/server/raw-initial-paint.service.ts";

const ESC = "\u001b";
const CSI = `${ESC}[`;
const GRID = { cols: 80, rows: 24 };
const EVICTED_BYTES = 1000;
const EVICTING_OUTPUTS = 40;
const RED = 1;
const DEFAULT_COLOR = 0;
const SAVED_CURSOR_ROW = 2;
const SAVED_CURSOR_COLUMN = 3;
const encoder = new TextEncoder();
const seat = seatNamed("raw-pen");

function nativeScreens(): ScreenService {
  return createScreenService({
    engines: createRioScreenEngineFactory({ libraryPath: undefined, scrollback: undefined }),
    events: { output: () => undefined, hashChanged: () => undefined },
    replies: { send: () => undefined },
    clock: createManualClock(),
    logger: createMemoryLogger(),
  });
}

/** The terminal text the paint's output frames carry. */
function paintedText(frames: readonly Uint8Array[] | undefined): string {
  if (frames === undefined) {
    throw new Error("expected a raw paint");
  }
  const decoder = new FrameDecoder();
  return frames
    .flatMap((frame) => decoder.push(frame).frames)
    .map((frame) => {
      if (frame.kind !== "payload") {
        throw new Error("a paint frame did not decode");
      }
      return textFieldOf(frame.payload, "data");
    })
    .join("");
}

test("a raw attach paints the alternate screen even when a custom tab stop prevents checkpointing", () => {
  const screens = nativeScreens();
  screens.open(seat, GRID);
  try {
    screens.feed(seat, encoder.encode(`shell${CSI}?1049h${CSI}Hmenu${ESC}H`));
    expect(screens.checkpoint(seat)).toBeUndefined();
    const paint = paintedText(
      rawInitialPaint(
        { features: { screens } },
        {
          stream: { seat, label: seat, flavor: { kind: "raw" }, decoder: new TextDecoder() },
          retained: [],
          inputModes: undefined,
        },
      ),
    );
    using receiver = createRioScreenEngineFactory({ libraryPath: undefined, scrollback: undefined }).create(
      GRID,
    );
    receiver.feed(encoder.encode(paint));
    expect(receiver.modes().isAlternateScreen).toBe(true);
    expect(receiver.frame()).toContain("menu");
  } finally {
    screens.close(seat);
  }
});

test("a raw repaint restores the native current pen after its SGR setter fell out of replay without changing a saved cursor", () => {
  const screens = nativeScreens();
  screens.open(seat, GRID);
  screens.feed(seat, encoder.encode(`before${CSI}31m`));

  const evicted = `${ESC}]0;${"x".repeat(EVICTED_BYTES)}\u0007`;
  for (let index = 0; index < EVICTING_OUTPUTS; index += 1) {
    screens.feed(seat, encoder.encode(evicted));
  }

  const stream = {
    seat,
    label: seat,
    flavor: { kind: "raw" } as const,
    decoder: new TextDecoder(),
  };
  const paint = paintedText(
    rawInitialPaint(
      { features: { screens } },
      {
        stream,
        retained: [{ kind: "output", seat, bytes: encoder.encode(evicted) }],
        inputModes: undefined,
      },
    ),
  );

  const completePaint = paint.indexOf("\u0018");
  expect(paint.slice(0, completePaint)).not.toContain(`${CSI}31m`);
  expect(paint).toContain(`${CSI}31m`);
  expect(paint).not.toContain(`${ESC}7`);
  expect(paint).not.toContain(`${ESC}8`);
  expect(paint).not.toContain(`${CSI}s`);
  expect(paint).not.toContain(`${CSI}u`);

  using receiver = createRioScreenEngineFactory({ libraryPath: undefined, scrollback: undefined }).create(
    GRID,
  );
  receiver.feed(encoder.encode(`${CSI}3;4H${ESC}7`));
  receiver.feed(encoder.encode(paint));
  receiver.feed(encoder.encode("live"));

  const live = receiver
    .cells()
    .flat()
    .find((cell) => cell.chars === "l");
  expect(live?.style).toMatchObject({ fgKind: RED, fg: RED });

  receiver.feed(encoder.encode(`${ESC}8X`));
  expect(receiver.cells()[SAVED_CURSOR_ROW]?.[SAVED_CURSOR_COLUMN]).toMatchObject({
    chars: "X",
    style: { fgKind: DEFAULT_COLOR, isDefault: true },
  });
});
