import { expect, test } from "bun:test";
import { createRioScreenEngineFactory } from "#adapters/rio-screen/rio-screen.adapter.ts";
import { paintViewport } from "#features/screen/viewport.policy.ts";

const encoder = new TextEncoder();
const grid = { cols: 4, rows: 2 };
const CSI = "\u001b[";
const decoder = new TextDecoder();

test("viewport input modes take effect in a terminal emulator and normal-mode paints clear them", () => {
  const engines = createRioScreenEngineFactory({ libraryPath: undefined, scrollback: undefined });
  using source = engines.create(grid);
  using terminal = engines.create(grid);
  source.feed(encoder.encode(`${CSI}?1;1000;1004;1006;2004h\u001b=app`));
  const paint = paintViewport(
    {
      frame: source.frame(),
      cells: source.cells(),
      grid,
      cursor: source.cursor(),
      modes: source.modes(),
      inputModes: source.inputModes(),
    },
    grid,
  );
  terminal.feed(encoder.encode(paint.bytes));
  terminal.feed(encoder.encode(`${CSI}?1$p${CSI}?1000$p${CSI}?1004$p${CSI}?2004$p`));
  expect(decoder.decode(terminal.takeReplies())).toBe(
    `${CSI}?1;1$y${CSI}?1000;1$y${CSI}?1004;1$y${CSI}?2004;1$y`,
  );
  source.feed(encoder.encode(`${CSI}?1;1000;1004;1006;2004l\u001b>`));
  const normal = paintViewport(
    {
      frame: source.frame(),
      cells: source.cells(),
      grid,
      cursor: source.cursor(),
      modes: source.modes(),
      inputModes: source.inputModes(),
    },
    grid,
  );
  terminal.feed(encoder.encode(normal.bytes));
  terminal.feed(encoder.encode(`${CSI}?1$p${CSI}?1000$p${CSI}?1004$p${CSI}?2004$p`));
  expect(decoder.decode(terminal.takeReplies())).toBe(
    `${CSI}?1;2$y${CSI}?1000;2$y${CSI}?1004;2$y${CSI}?2004;2$y`,
  );
  expect(terminal.frame()).toBe("app\n\n");
  expect(normal.digest).not.toBe(paint.digest);
});

test("full-width rows retain their final cells, including wide glyphs", () => {
  const engines = createRioScreenEngineFactory({ libraryPath: undefined, scrollback: undefined });
  using source = engines.create(grid);
  using terminal = engines.create(grid);
  source.feed(encoder.encode("abcd\r\na界b"));
  const painted = paintViewport(
    {
      frame: source.frame(),
      cells: source.cells(),
      grid,
      cursor: source.cursor(),
      modes: source.modes(),
    },
    grid,
  );
  terminal.feed(encoder.encode(painted.bytes));
  expect(terminal.frame()).toBe("abcd\na界b\n");
});

test("a partially applied paint disables mouse reports until its complete crop has arrived", () => {
  const engines = createRioScreenEngineFactory({ libraryPath: undefined, scrollback: undefined });
  using source = engines.create(grid);
  using terminal = engines.create(grid);
  source.feed(encoder.encode(`${CSI}?1000;1006happ`));
  terminal.feed(encoder.encode(`${CSI}?1000h`));
  const paint = paintViewport(
    {
      frame: source.frame(),
      cells: source.cells(),
      grid,
      cursor: source.cursor(),
      modes: source.modes(),
      inputModes: source.inputModes(),
    },
    grid,
  );
  const split = paint.bytes.indexOf(`${CSI}2;1H`);
  terminal.feed(encoder.encode(paint.bytes.slice(0, split)));
  terminal.feed(encoder.encode(`${CSI}?1000$p`));
  expect(decoder.decode(terminal.takeReplies())).toBe(`${CSI}?1000;2$y`);
  terminal.feed(encoder.encode(paint.bytes.slice(split)));
  terminal.feed(encoder.encode(`${CSI}?1000$p`));
  expect(decoder.decode(terminal.takeReplies())).toBe(`${CSI}?1000;1$y`);
  expect(terminal.frame()).toBe("app\n\n");
});
