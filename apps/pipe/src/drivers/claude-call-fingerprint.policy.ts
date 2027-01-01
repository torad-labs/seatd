import type { Fields } from "@seatd/protocol/pipe-interfaces.types";

/*
 * What a prompt's answer is held to. A program asks leave for one call: a tool, that call's id, and the input it
 * shows. A connector's own question has a message and a form in their place. The fingerprint is of all of them, so an
 * answer that names it can reach neither another call nor the same call with another input.
 */

interface AskedCall {
  readonly tool: string | undefined;
  /** The call's id as the program wrote it, whatever it wrote. */
  readonly call: unknown;
  readonly input: Fields;
  readonly message?: unknown;
  readonly form?: unknown;
}

function callFingerprintOf({ tool, call, input, message, form }: AskedCall): string {
  return Bun.CryptoHasher.hash("sha256", JSON.stringify([tool ?? "", call, input, message, form]), "hex");
}

export { callFingerprintOf };
