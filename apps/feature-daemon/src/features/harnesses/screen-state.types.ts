import type { ScreenVerdict } from "#kernel/screen-verdict.ts";

export interface ScreenStateRule {
  readonly state: ScreenVerdict;
  /** Must consume a complete suffix. A named input capture identifies the composer, when present. */
  readonly pattern: RegExp;
  /** Any matching prefix line makes this suffix insufficient evidence of rest. */
  readonly rejectBefore: RegExp | undefined;
  /** Positive rest evidence must account for the entire prefix before the matched UI. */
  readonly restContext: RegExp | undefined;
  readonly isEmptyRequired: boolean;
  readonly selection: ScreenSelection | undefined;
  readonly numbers: readonly ScreenNumberRange[];
}

export interface ScreenSelection {
  readonly pattern: RegExp;
  readonly selectedCapture: string;
  readonly ordinalCapture: string;
  readonly first: number;
}

export interface ScreenNumberRange {
  readonly capture: string;
  readonly min: number;
  readonly maxCapture: string | undefined;
}

export interface ScreenStateRules {
  readonly placeholder: RegExp;
  /** Whole-prefix evidence for rules without their own stricter rest context. */
  readonly defaultContext: RegExp | undefined;
  /**
   * A composer holding typed text where the harness then hides the footer its rules need, compiled with the `d` and
   * `g` flags. Submit reads it only when it ends the frame, and never as an empty composer. No verdict comes from it.
   */
  readonly typedComposer: RegExp | undefined;
  /** What the composer shows in place of a long paste, when the harness folds one. */
  readonly echoPattern: RegExp | undefined;
  readonly rules: readonly ScreenStateRule[];
}
