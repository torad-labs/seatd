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
const PASTE_END_PARAM = "201";
/** An open sequence whose first parameter is `201` and complete, so only its final byte is left to see. */
const PARAM_ENDED = PASTE_END_PARAM.length + 1;

function isIgnoredInEscapeOrCsi(code: number): boolean {
  if (code >= DEL_CODE) {
    return true;
  }
  return code <= C0_MAX && code !== CAN_CODE && code !== SUB_CODE && code !== ESC_CODE;
}

/**
 * Where `code` takes an open CSI sequence that has read `matched` digits of the paste end's parameter, leading zeros
 * aside; undefined once it can no longer be that marker.
 */
function advanced(matched: number, code: number): number | undefined {
  if (code < CSI_BODY_MIN || code > CSI_BODY_MAX) {
    return undefined;
  }
  if (matched === PARAM_ENDED) {
    return PARAM_ENDED;
  }
  if (code < DIGIT_ZERO || code > DIGIT_NINE) {
    if (matched === PASTE_END_PARAM.length) {
      return PARAM_ENDED;
    }
    return undefined;
  }
  if (code === PASTE_END_PARAM.charCodeAt(matched)) {
    return matched + 1;
  }
  if (matched === 0 && code === DIGIT_ZERO) {
    return 0;
  }
  return undefined;
}

function advancedAll(open: ReadonlySet<number>, code: number): Set<number> {
  const next = new Set<number>();
  for (const matched of open) {
    const now = advanced(matched, code);
    if (now !== undefined) {
      next.add(now);
    }
  }
  return next;
}

/**
 * Whether `text` contains any VT-parser representation of the `CSI 201 ~` bracketed-paste end marker, read in one pass:
 * an 8-bit CSI is ignored inside a sequence and may start one of its own, so every sequence that may be open is
 * followed at once, by how much of the parameter it has.
 */
function hasPasteEndMarker(text: string): boolean {
  let open = new Set<number>();
  let isEscaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === CSI_8BIT_CODE) {
      open.add(0);
    } else if (!isIgnoredInEscapeOrCsi(code)) {
      if (code === TILDE_CODE && (open.has(PASTE_END_PARAM.length) || open.has(PARAM_ENDED))) {
        return true;
      }
      if (open.size > 0) {
        open = advancedAll(open, code);
      }
      if (isEscaped && code === LEFT_BRACKET) {
        open.add(0);
      }
      isEscaped = code === ESC_CODE;
    }
  }
  return false;
}

export { hasPasteEndMarker };
