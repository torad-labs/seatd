/* The session model's record of one model or effort `agy` was asked for. */

/** `agy` was asked for `value`, and took it or refused in these words. */
interface ConfigEvent {
  readonly kind: "config";
  readonly launch: number;
  readonly option: "model" | "effort";
  readonly value: string;
  readonly refusal: string | undefined;
}

export type { ConfigEvent };
