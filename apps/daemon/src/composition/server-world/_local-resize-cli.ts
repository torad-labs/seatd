import { Terminal } from "@xterm/xterm";
import { createRioScreenEngineFactory } from "#adapters/rio-screen/rio-screen.adapter.ts";
import type { ViewportPaint } from "#features/screen/screen.types.ts";
import type { ScreenEngine } from "#features/screen/screen-engine-factory.port.ts";
import { paintViewport } from "#features/screen/viewport.policy.ts";
import type { GridSize } from "#kernel/grid-size.ts";
import type { Attached } from "../../../../cli/src/session/_attach-fixture.ts";
import { createFakeTerminal, type FakeTerminal, until } from "../../../../cli/src/session/_fake-terminal.ts";

const CANONICAL = { cols: 80, rows: 24 };
const PREFIX_COLUMNS = 60;
const TARGET_COLUMN = 61;
const BARRIER = "\u001b[0m";
const encoder = new TextEncoder();

/** Actual rio-vt viewport paints entering a real xterm normal buffer at the native TTY edge. */
export class NativeResizeReceiver implements Disposable {
  readonly terminal: Terminal;
  readonly tty: FakeTerminal;
  readonly #canonical: GridSize;
  readonly #source: ScreenEngine;
  readonly #parsing = new Set<Promise<void>>();
  #paintWriteFloor = 0;

  constructor(
    options: {
      readonly canonical?: GridSize;
      readonly physical?: GridSize;
      readonly cursor?: { col: number; row: number };
    } = {},
  ) {
    this.#canonical = options.canonical ?? CANONICAL;
    const physical = options.physical ?? CANONICAL;
    const cursor = options.cursor ?? { col: CANONICAL.cols, row: 3 };
    this.terminal = new Terminal(physical);
    const engines = createRioScreenEngineFactory({ libraryPath: undefined, scrollback: undefined });
    this.#source = engines.create(this.#canonical);
    this.#source.feed(
      encoder.encode(
        `\u001b[?1000;1006h\u001b[1;1H${"A".repeat(PREFIX_COLUMNS)}TARGET\u001b[${cursor.row};${cursor.col}H`,
      ),
    );
    this.tty = createFakeTerminal({ size: physical, onOutput: (bytes: string): void => this.receive(bytes) });
    const { drained } = this.tty;
    this.tty.drained = async (): Promise<void> => {
      await drained();
      await Promise.all([...this.#parsing]);
    };
  }

  private receive(bytes: string): void {
    const parsed = new Promise<void>((resolve) => this.terminal.write(bytes, resolve));
    this.#parsing.add(parsed);
    void parsed.then(
      () => this.#parsing.delete(parsed),
      (error: unknown) => {
        this.#parsing.delete(parsed);
        reportError(error);
      },
    );
  }

  paint(viewport: { cols: number; rows: number }): ViewportPaint {
    return paintViewport(
      {
        grid: this.#canonical,
        frame: this.#source.frame(),
        cells: this.#source.cells(),
        cursor: this.#source.cursor(),
        modes: this.#source.modes(),
        inputModes: this.#source.inputModes(),
      },
      viewport,
      { shouldRestoreInputModes: true },
    );
  }

  queuePaint(attached: Attached, viewport: { cols: number; rows: number }): void {
    this.#paintWriteFloor = Math.max(this.#paintWriteFloor, this.tty.written.length) + 2;
    const paint = this.paint(viewport);
    attached.daemon.output(paint.bytes, undefined, {
      viewportPaint: "complete",
      viewportInput: paint.viewportInput,
    });
    attached.daemon.output(BARRIER);
  }

  async painted(): Promise<void> {
    await until(
      () => this.tty.written.length >= this.#paintWriteFloor && this.tty.written.at(-1) === BARRIER,
      "the completed paint and following output",
    );
    await this.tty.drained();
  }

  target(): { col: number; row: number } | undefined {
    for (let row = 0; row < this.terminal.rows; row += 1) {
      const col = this.terminal.buffer.active.getLine(row)?.translateToString(true).indexOf("TARGET") ?? -1;
      if (col >= 0) {
        return { col: col + 1, row: row + 1 };
      }
    }
    return undefined;
  }

  resize(viewport: { cols: number; rows: number }): void {
    this.terminal.resize(viewport.cols, viewport.rows);
    this.tty.resize(viewport);
  }

  [Symbol.dispose](): void {
    this.#source[Symbol.dispose]();
    this.terminal.dispose();
  }
}

export function mouseAt(target: { col: number; row: number }): string {
  return `\u001b[<0;${target.col};${target.row}M`;
}

export const CANONICAL_TARGET: { col: number; row: number } = { col: TARGET_COLUMN, row: 1 };
