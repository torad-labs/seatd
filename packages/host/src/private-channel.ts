/** A key stays in the two endpoints. No key, plaintext or error detail goes into diagnostics. */
const IV_BYTES = 12;
const IV_TEXT_LENGTH = 16;
const KEY_BYTES = 32;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

export async function tokenDigest(token: string): Promise<string> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(token))).toBase64();
}

export function privateKeyText(): string {
  return crypto.getRandomValues(new Uint8Array(KEY_BYTES)).toBase64();
}

export function channelKey(text: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", Uint8Array.fromBase64(text), "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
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
  return iv.toBase64() + new Uint8Array(encrypted).toBase64();
}

export async function openMessage(
  key: CryptoKey,
  { context, sealed }: { readonly context: string; readonly sealed: string },
): Promise<string | undefined> {
  try {
    const iv = Uint8Array.fromBase64(sealed.slice(0, IV_TEXT_LENGTH));
    const opened = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData: encoder.encode(context) },
      key,
      Uint8Array.fromBase64(sealed.slice(IV_TEXT_LENGTH)),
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
