import type { IdSource, TokenBytes } from "./id-source.port.ts";

/** The real `IdSource`, over the platform CSPRNG: `crypto.randomUUID` and `crypto.getRandomValues`. */
export function createCryptoIdSource(): IdSource {
  return {
    uuid: () => crypto.randomUUID(),
    token: (bytes: TokenBytes) => crypto.getRandomValues(new Uint8Array(bytes)).toHex(),
  };
}
