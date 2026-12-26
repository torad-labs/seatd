/** A key stays in the two endpoints. No key, plaintext or error detail goes into diagnostics. */
const CHUNK_BYTES = 8192;
const IV_BYTES = 12;
const IV_TEXT_LENGTH = 16;
const KEY_BYTES = 32;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (let start = 0; start < bytes.length; start += CHUNK_BYTES) {
    binary += String.fromCharCode(...bytes.subarray(start, start + CHUNK_BYTES));
  }
  return btoa(binary);
}

function bytesOf(text: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(text), (byte: string): number => byte.charCodeAt(0));
}

export async function tokenDigest(token: string): Promise<string> {
  return base64(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(token))));
}

export function privateKeyText(): string {
  return base64(crypto.getRandomValues(new Uint8Array(KEY_BYTES)));
}

export function channelKey(text: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", bytesOf(text), "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function sealMessage(
  key: CryptoKey,
  { context, text }: { readonly context: string; readonly text: string },
): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: encoder.encode(context) },
    key,
    encoder.encode(text),
  );
  return base64(iv) + base64(new Uint8Array(encrypted));
}

export async function openMessage(
  key: CryptoKey,
  { context, sealed }: { readonly context: string; readonly sealed: string },
): Promise<string | undefined> {
  try {
    const iv = bytesOf(sealed.slice(0, IV_TEXT_LENGTH));
    const opened = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData: encoder.encode(context) },
      key,
      bytesOf(sealed.slice(IV_TEXT_LENGTH)),
    );
    return decoder.decode(opened);
  } catch (error) {
    if (!(error instanceof Error)) {
      throw error;
    }
    // Malformed base64, wrong key, altered associated data and invalid UTF-8 all fail authentication.
    return undefined;
  }
}
