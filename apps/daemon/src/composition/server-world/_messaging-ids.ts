import type { IdSource, TokenBytes } from "#kernel/id-source.port.ts";

/** The first part of every uuid the machine draws, its last part counting up. */
const UUID_PREFIX = "10000000-0000-4000-8000-";
const UUID_COUNTER_DIGITS = 12;
const HEX_RADIX = 16;
const HEX_DIGITS_PER_BYTE = 2;

/** The machine's randomness: a counter, so no id is ever drawn twice, across a restart too. */
export function createCountingIds(): IdSource {
  let drawn = 0;
  return {
    uuid: (): string => {
      drawn += 1;
      return `${UUID_PREFIX}${drawn.toString(HEX_RADIX).padStart(UUID_COUNTER_DIGITS, "0")}`;
    },
    token: (bytes: TokenBytes): string => {
      drawn += 1;
      return drawn.toString(HEX_RADIX).padStart(bytes * HEX_DIGITS_PER_BYTE, "0");
    },
  };
}
