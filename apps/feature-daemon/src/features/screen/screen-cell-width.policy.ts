/** A run of code points, both ends included. */
interface CodePointRange {
  readonly first: number;
  readonly last: number;
}

/**
 * The width rule, stated plainly: a code point in the East Asian wide or fullwidth ranges below
 * counts two terminal columns, everything else counts one. An approximation of UTS #11, not the
 * full table — it covers the CJK blocks, Hangul, the fullwidth forms and the emoji planes, and it
 * does not compose combining marks. The native engine answers the real widths in production; the
 * in-memory screen only needs to put wide glyphs and their spacers where the crop expects them.
 */
const WIDE_RANGES: readonly CodePointRange[] = [
  { first: 0x11_00, last: 0x11_5f },
  { first: 0x2e_80, last: 0x30_3e },
  { first: 0x30_40, last: 0xa4_cf },
  { first: 0xac_00, last: 0xd7_a3 },
  { first: 0xf9_00, last: 0xfa_ff },
  { first: 0xfe_30, last: 0xfe_4f },
  { first: 0xff_00, last: 0xff_60 },
  { first: 0xff_e0, last: 0xff_e6 },
  { first: 0x1_f3_00, last: 0x1_fa_ff },
  { first: 0x2_00_00, last: 0x3_ff_fd },
];

/** How many terminal columns one character takes: 2 inside a wide range, 1 anywhere else. */
export function cellWidth(character: string): 1 | 2 {
  const point = character.codePointAt(0) ?? 0;
  for (const { first, last } of WIDE_RANGES) {
    if (point >= first && point <= last) {
      return 2;
    }
  }
  return 1;
}
