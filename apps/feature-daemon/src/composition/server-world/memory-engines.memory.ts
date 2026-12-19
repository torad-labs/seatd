import type { CellStyle, SnapshotCell, SnapshotRow } from "#features/screen/screen.types.ts";
import { DEFAULT_CELL_STYLE } from "#features/screen/screen.types.ts";
import { createMemoryScreenEngineFactory } from "#features/screen/screen-engine-factory.memory.ts";
import type { ScreenEngine, ScreenEngineFactory } from "#features/screen/screen-engine-factory.port.ts";
import type { GridSize } from "#kernel/grid-size.ts";

/** What the test has told the engines to do: the faults to give, and whether to report styled cells. */
interface EngineFaults {
  readsBeforeFailure: number;
  failuresLeft: number;
  isStyled: boolean;
  isFrameBroken: boolean;
}

const BOLD_CELL: CellStyle = { ...DEFAULT_CELL_STYLE, isBold: true, isDefault: false };

/** Every other column that holds a printed character reads back bold. */
function styledCell(cell: SnapshotCell, col: number): SnapshotCell {
  if (col % 2 === 1 && cell.chars !== " ") {
    return { ...cell, style: BOLD_CELL };
  }
  return cell;
}

function styled(rows: SnapshotRow[]): SnapshotRow[] {
  return rows.map((row: SnapshotRow): SnapshotRow => row.map(styledCell));
}

function readCells(engine: ScreenEngine, faults: EngineFaults): SnapshotRow[] {
  if (faults.failuresLeft > 0) {
    if (faults.readsBeforeFailure > 0) {
      faults.readsBeforeFailure -= 1;
    } else {
      faults.failuresLeft -= 1;
      throw new Error("memory: the screen library failed to read the cells");
    }
  }
  const rows = engine.cells();
  if (faults.isStyled) {
    return styled(rows);
  }
  return rows;
}

function readFrame(engine: ScreenEngine, faults: EngineFaults): string {
  if (faults.isFrameBroken) {
    throw new Error("memory: the screen library failed to render the frame");
  }
  return engine.frame();
}

/** The engine the service holds: the real memory engine, behind the faults the test has set. */
function faultingEngine(engine: ScreenEngine, faults: EngineFaults): ScreenEngine {
  return {
    feed: (bytes: Uint8Array) => engine.feed(bytes),
    hash: () => engine.hash(),
    frame: () => readFrame(engine, faults),
    capture: (lines: number) => engine.capture(lines),
    cells: () => readCells(engine, faults),
    pen: () => engine.pen(),
    takeReplies: () => engine.takeReplies(),
    resize: (next: GridSize) => engine.resize(next),
    cursor: () => engine.cursor(),
    modes: () => engine.modes(),
    inputModes: () => engine.inputModes(),
    checkpointState: () => engine.checkpointState(),
    syncDeadlineMs: () => engine.syncDeadlineMs(),
    tick: () => engine.tick(),
    [Symbol.dispose]: () => engine[Symbol.dispose](),
  };
}

/** The native screen library, as the memory engine stands for it, with the faults and reports the FFI can give. */
export interface MemoryEngines extends ScreenEngineFactory {
  /**
   * After `after` more cell reads succeed, the next `count` throw, as the native library failing
   * under a paint. Only a paint reads cells.
   */
  failCellReads(options: { readonly count: number; readonly after: number }): void;
  /** Every later frame read throws, as the native library failing to render the grid, until `repairFrameReads`. */
  breakFrameReads(): void;
  repairFrameReads(): void;
  /**
   * From now on every other printed cell reads back bold, as the native engine reports a screen a
   * program styled cell by cell. The memory engine parses no styling, so this is how a paint gets
   * the weight a styled screen has.
   */
  styleAlternateCells(): void;
}

export function createMemoryEngines(): MemoryEngines {
  const inner = createMemoryScreenEngineFactory();
  const faults: EngineFaults = {
    readsBeforeFailure: 0,
    failuresLeft: 0,
    isStyled: false,
    isFrameBroken: false,
  };
  return {
    create: (size: GridSize) => faultingEngine(inner.create(size), faults),
    failCellReads: (options: { readonly count: number; readonly after: number }): void => {
      faults.readsBeforeFailure = options.after;
      faults.failuresLeft = options.count;
    },
    breakFrameReads: (): void => {
      faults.isFrameBroken = true;
    },
    repairFrameReads: (): void => {
      faults.isFrameBroken = false;
    },
    styleAlternateCells: (): void => {
      faults.isStyled = true;
    },
  };
}
