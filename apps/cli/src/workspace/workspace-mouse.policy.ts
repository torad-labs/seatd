import type { WorkspaceInputSnapshot, WorkspaceInputTarget } from "./workspace-input.types.ts";

const encoder = new TextEncoder();
const ESC = 27;
const CSI_BRACKET = 91;
const LEGACY_MOUSE = 77;
const CSI: readonly number[] = [ESC, CSI_BRACKET, LEGACY_MOUSE];
const OFFSET = 32;
const RELEASE = 3;
const BUTTON_FIELDS = 4;
const LEGACY_MAX = 223;
const UTF8_MAX = 2015;
const MOUSE = /^<(?<button>\d+);(?<col>\d+);(?<row>\d+)(?<end>[Mm])$/u;
function mouseBytes(
  text: string,
  snapshot: WorkspaceInputSnapshot,
): { readonly target: WorkspaceInputTarget; readonly bytes: Uint8Array } | undefined {
  const match = MOUSE.exec(text.slice(2))?.groups;
  if (match === undefined) {
    return undefined;
  }
  const x = Number(match.col) - 1;
  const y = Number(match.row) - 2; // Header occupies the first physical row.
  const target = snapshot.panes.find(
    ({ rect }) => x >= rect.x && y >= rect.y && x < rect.x + rect.cols && y < rect.y + rect.rows,
  );
  if (target === undefined || !target.isReady || target.viewport === undefined) {
    return undefined;
  }
  const col = x - target.rect.x + 1 + target.viewport.col;
  const row = y - target.rect.y + 1 + target.viewport.row;
  if (![col, row].every((value) => Number.isSafeInteger(value) && value > 0)) {
    return undefined;
  }
  const button = Number(match.button);
  const encoding = target.viewport.mouseEncoding;
  if (encoding === "sgr") {
    return { target, bytes: encoder.encode(`\u001b[<${button};${col};${row}${match.end}`) };
  }
  let limit = LEGACY_MAX;
  if (encoding === "utf8") {
    limit = UTF8_MAX;
  }
  if (col > limit || row > limit || button > LEGACY_MAX) {
    return undefined;
  }
  let code = button;
  if (match.end === "m") {
    code = button - (button % BUTTON_FIELDS) + RELEASE;
  }
  let bytes = Uint8Array.of(...CSI, code + OFFSET, col + OFFSET, row + OFFSET);
  if (encoding === "utf8") {
    bytes = encoder.encode(`\u001b[M${String.fromCodePoint(code + OFFSET, col + OFFSET, row + OFFSET)}`);
  }
  return { target, bytes };
}

export { mouseBytes };
