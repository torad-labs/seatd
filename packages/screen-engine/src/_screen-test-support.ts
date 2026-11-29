// What the integration tests of the screen engine share.
const FNV_OFFSET_BASIS = 0x81_1c_9d_c5;
const FNV_PRIME = 0x01_00_01_93;

/** The slowest tests replay whole recordings, spawn a process or wait out a deadline. */
export const TEST_TIMEOUT_MS = 30_000;
export const encoder: TextEncoder = new TextEncoder();
export const decoder: TextDecoder = new TextDecoder();

/** An SGR sequence with these parameters, so a test names what it sets without spelling the escape out. */
export const sgr = (parameters: string): string => `\x1b[${parameters}m`;

// The legacy contentHash: FNV-1a over the UTF-16 code units of the frame.
export const fnv1a = (text: string): number => {
  let hash = FNV_OFFSET_BASIS;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, FNV_PRIME);
  }
  return hash >>> 0;
};
