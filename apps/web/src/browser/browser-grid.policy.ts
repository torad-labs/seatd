/**
 * The daemon's viewport tier (kernel/grid-size.ts), copied at the browser boundary: the web app
 * cannot import daemon code, and every outgoing grid still passes the daemon's validator.
 */
const MIN_COLUMNS = 2;
const MIN_ROWS = 1;
const MAX_COLUMNS = 500;
const MAX_ROWS = 200;

function fitAxis(value: number, bounds: { min: number; max: number }): number {
  if (!Number.isFinite(value)) {
    return bounds.min;
  }
  return Math.max(bounds.min, Math.min(bounds.max, Math.floor(value)));
}

export function fitBrowserViewport(size: { readonly cols: number; readonly rows: number }): {
  cols: number;
  rows: number;
} {
  return {
    cols: fitAxis(size.cols, { min: MIN_COLUMNS, max: MAX_COLUMNS }),
    rows: fitAxis(size.rows, { min: MIN_ROWS, max: MAX_ROWS }),
  };
}
