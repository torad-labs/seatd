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
const PARAM_ENDED: number = PASTE_END_PARAM.length + 1;

function isIgnoredInEscapeOrCsi(code: number): boolean {
  if (code >= DEL_CODE) {
    return true;
  }
  return code <= C0_MAX && code !== CAN_CODE && code !== SUB_CODE && code !== ESC_CODE;
}

/**
 * Where `code` takes the open CSI sequences, each by how many digits of the paste end's parameter it has read, leading
 * zeros aside. One that can no longer be that marker is left out.
 */
function advancedAll(open: Set<number>, code: number): Set<number> {
  if (open.size === 0) {
    return open;
  }
  const next = new Set<number>();
  if (code < CSI_BODY_MIN || code > CSI_BODY_MAX) {
    return next;
  }
  const isDigit = code >= DIGIT_ZERO && code <= DIGIT_NINE;
  for (const matched of open) {
    if (matched === PARAM_ENDED || (matched === PASTE_END_PARAM.length && !isDigit)) {
      next.add(PARAM_ENDED);
    } else if (code === PASTE_END_PARAM.charCodeAt(matched)) {
      next.add(matched + 1);
    } else if (matched === 0 && code === DIGIT_ZERO) {
      next.add(0);
    }
  }
  return next;
}

/** Whether `code` ends one of the open sequences as the paste end's marker. */
function isEnding(open: ReadonlySet<number>, code: number): boolean {
  return code === TILDE_CODE && (open.has(PASTE_END_PARAM.length) || open.has(PARAM_ENDED));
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
      if (isEnding(open, code)) {
        return true;
      }
      open = advancedAll(open, code);
      if (isEscaped && code === LEFT_BRACKET) {
        open.add(0);
      }
      isEscaped = code === ESC_CODE;
    }
  }
  return false;
}

export { hasPasteEndMarker };
