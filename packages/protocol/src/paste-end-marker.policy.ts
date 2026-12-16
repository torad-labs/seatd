/*
 * VT-state-machine-aware detector for the bracketed-paste END marker (`CSI 201 ~`).
 *
 * Under the DEC/ANSI Paul Williams parser (`rio-vt`, `xterm`, `vte`/`crossterm`), C0 controls other than
 * CAN (`0x18`), SUB (`0x1A`), and ESC (`0x1B`), plus DEL (`0x7F`), execute or are ignored in-place inside
 * `Escape` and `CSI` without leaving the sequence, and trailing CSI parameters/subparameters/intermediates
 * (`;`, `:`, `0x20..0x2F`) still dispatch final `~` with primary parameter `201`.
 */

const CAN_CODE = 0x18;
const SUB_CODE = 0x1a;
const ESC_CODE = 0x1b;
const C0_MAX = 0x1f;
const CSI_BODY_MIN = 0x20;
const CSI_BODY_MAX = 0x3f;
const DIGIT_ZERO = 0x30;
const DIGIT_NINE = 0x39;
const LEFT_BRACKET = 0x5b;
const TILDE_CODE = 0x7e;
const DEL_CODE = 0x7f;
const CSI_8BIT_CODE = 0x9b;
const PASTE_END_PARAM = 201;
const PARAM_CLAMP = 1000;

function isIgnoredInEscapeOrCsi(code: number): boolean {
  if (code >= DEL_CODE) {
    return true;
  }
  return code <= C0_MAX && code !== CAN_CODE && code !== SUB_CODE && code !== ESC_CODE;
}

function skipControls(text: string, from: number): number {
  let cursor = from;
  while (cursor < text.length && isIgnoredInEscapeOrCsi(text.charCodeAt(cursor))) {
    cursor += 1;
  }
  return cursor;
}

function csiBodyStartAt(text: string, index: number): number {
  const code = text.charCodeAt(index);
  if (code === CSI_8BIT_CODE) {
    return index + 1;
  }
  if (code !== ESC_CODE) {
    return -1;
  }
  const afterEsc = skipControls(text, index + 1);
  if (afterEsc < text.length && text.charCodeAt(afterEsc) === LEFT_BRACKET) {
    return afterEsc + 1;
  }
  return -1;
}

function isPasteEndCsiBody(text: string, start: number): boolean {
  let cursor = skipControls(text, start);
  let param = 0;
  let hasDigit = false;
  while (cursor < text.length) {
    const code = text.charCodeAt(cursor);
    if (code >= DIGIT_ZERO && code <= DIGIT_NINE) {
      hasDigit = true;
      param = Math.min(PARAM_CLAMP, param * 10 + (code - DIGIT_ZERO));
      cursor = skipControls(text, cursor + 1);
    } else {
      break;
    }
  }
  if (!hasDigit || param !== PASTE_END_PARAM) {
    return false;
  }
  while (cursor < text.length) {
    const code = text.charCodeAt(cursor);
    if (isIgnoredInEscapeOrCsi(code) || (code >= CSI_BODY_MIN && code <= CSI_BODY_MAX)) {
      cursor += 1;
    } else {
      return code === TILDE_CODE;
    }
  }
  return false;
}

/** Whether `text` contains any VT-parser representation of the `CSI 201 ~` bracketed-paste end marker. */
function hasPasteEndMarker(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const bodyStart = csiBodyStartAt(text, index);
    if (bodyStart !== -1 && isPasteEndCsiBody(text, bodyStart)) {
      return true;
    }
  }
  return false;
}

export { hasPasteEndMarker };
