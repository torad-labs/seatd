/*
 * The session model's record of one configuration request `agy` was asked (`answerConfig`), kept apart from the rest
 * of the trace's events because the model notes on it later whether its answer reached the translator.
 */

/** `agy` was asked to set `option` (`model` or `thought_level`) to `value`, and took it or refused in these words. */
interface ConfigEvent {
  readonly kind: "config";
  readonly launch: number;
  readonly option: string;
  readonly value: string;
  readonly refusal: string | undefined;
  /**
   * Whether `agy` holds its answer (a change made while its open is slow): true until the translator reads it, and
   * still true when `agy` ended without giving it, so the translator never had what it said.
   */
  isHeld?: boolean;
}

export type { ConfigEvent };
