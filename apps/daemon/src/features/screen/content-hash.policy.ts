import type { ScreenHash } from "./screen.types.ts";

const FNV_OFFSET_BASIS = 0x81_1c_9d_c5;
const FNV_PRIME = 0x01_00_01_93;

/**
 * FNV-1a over a string's UTF-16 code units, as an unsigned 32-bit value. The same function the
 * screen engine runs natively over a frame (`packages/screen-engine/native/src/lib.rs`) and the
 * legacy ran over its own frames (`screen/Model.kt:23-30`), so a hash computed here and one read
 * from the engine are comparable.
 *
 * `Math.imul` is the multiply: a plain `*` on two 32-bit values exceeds the 53 bits a double holds
 * exactly, which would silently lose the low bits FNV depends on.
 */
export function contentHash(text: string): ScreenHash {
  let hash = FNV_OFFSET_BASIS;
  for (let index = 0; index < text.length; index += 1) {
    hash = Math.imul(hash ^ text.charCodeAt(index), FNV_PRIME);
  }
  return hash >>> 0;
}
