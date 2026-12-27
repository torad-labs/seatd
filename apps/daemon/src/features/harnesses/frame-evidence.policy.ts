import { dimAfter } from "./frame-style.policy.ts";

const SGR = /\[(?<parameters>[0-9;]*)m/uy;
const CONTROLS = {
  c0End: 32,
  del: 127,
  c1End: 159,
  bidiStart: 0x20_2a,
  bidiEnd: 0x20_2e,
  isolateStart: 0x20_66,
  isolateEnd: 0x20_69,
};

interface FrameEvidence {
  readonly text: string;
  readonly dim: readonly boolean[];
  readonly isStyled: boolean;
}

function isUnsupported(char: string): boolean {
  const code = char.charCodeAt(0);
  return (
    (code < CONTROLS.c0End && char !== "\n") ||
    (code >= CONTROLS.del && code <= CONTROLS.c1End) ||
    char === "�" ||
    (code >= CONTROLS.bidiStart && code <= CONTROLS.bidiEnd) ||
    (code >= CONTROLS.isolateStart && code <= CONTROLS.isolateEnd)
  );
}

function normalized(text: string, dim: readonly boolean[], isStyled: boolean): FrameEvidence {
  const rows: string[] = [];
  const styles: boolean[] = [];
  let start = 0;
  for (const row of text.split("\n")) {
    const kept = row.trimEnd();
    rows.push(kept);
    for (let offset = start; offset < start + kept.length; offset += 1) {
      styles.push(dim[offset] ?? false);
    }
    styles.push(false);
    start += row.length + 1;
  }
  return { text: rows.join("\n").trimEnd(), dim: styles, isStyled };
}

function styleAt(
  frame: string,
  position: { readonly index: number; readonly isDim: boolean },
): { readonly next: number; readonly isDim: boolean } | undefined {
  SGR.lastIndex = position.index + 1;
  const match = SGR.exec(frame);
  if (match === null) {
    return undefined;
  }
  const isDim = dimAfter(match.groups?.parameters ?? "", position.isDim);
  if (isDim === undefined) {
    return undefined;
  }
  return { next: SGR.lastIndex, isDim };
}

/** Frames are rendered text, not streams: refuse non-SGR escapes, incomplete sequences and hidden controls. */
export function frameEvidence(frame: string): FrameEvidence | undefined {
  const text: string[] = [];
  const dim: boolean[] = [];
  let isDim = false;
  let isStyled = false;
  for (let i = 0; i < frame.length; ) {
    const char = frame[i] ?? "";
    if (char === "\u001b") {
      const style = styleAt(frame, { index: i, isDim });
      if (style === undefined) {
        return undefined;
      }
      ({ isDim } = style);
      isStyled = true;
      i = style.next;
    } else if (char === "\r" && frame[i + 1] === "\n") {
      i += 1;
    } else {
      if (isUnsupported(char)) {
        return undefined;
      }
      text.push(char);
      dim.push(isDim);
      i += 1;
    }
  }
  return normalized(text.join(""), dim, isStyled);
}

export type { FrameEvidence };
