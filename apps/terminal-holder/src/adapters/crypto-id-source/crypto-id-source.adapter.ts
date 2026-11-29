import type { IdSource, TokenBytes } from "#kernel/id-source.port.ts";

const HEX_RADIX = 16;

function toLowerHex(bytes: Uint8Array): string {
  let hex = "";
  for (const byte of bytes) {
    hex += byte.toString(HEX_RADIX).padStart(2, "0");
  }
  return hex;
}

/** The real `IdSource`, over the platform CSPRNG: `crypto.randomUUID` and `crypto.getRandomValues`. */
export function createCryptoIdSource(): IdSource {
  return {
    uuid: () => crypto.randomUUID(),
    token: (bytes: TokenBytes) => toLowerHex(crypto.getRandomValues(new Uint8Array(bytes))),
  };
}
