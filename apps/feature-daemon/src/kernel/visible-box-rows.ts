import type { VisibleRows } from "./input-box.ts";

/** How many rows the box shows on a screen of `screenRows` rows: at least `minRows`. */
export function visibleBoxRows(rule: VisibleRows, screenRows: number): number {
  return Math.max(rule.minRows, Math.floor(screenRows / rule.screenDivisor) - rule.reservedRows);
}
