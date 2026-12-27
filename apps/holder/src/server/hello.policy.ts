import type { HelloMessage } from "@seatd/holder-protocol/holder-messages.types";

/*
 * Whether a controller's `hello` is let in (doc 20 section 4): it must speak the holder's protocol and carry the
 * contents of `holder.token`. Like the host token, the token keeps out a program that does not know it, not one that
 * runs as the same user and reads the file. It is still compared in a time that does not depend on where it differs.
 */

function _isSameToken(expected: string, presented: string): boolean {
  const length = Math.max(expected.length, presented.length);
  let mismatches = 0;
  for (let index = 0; index < length; index += 1) {
    // Past the end of the shorter token `charCodeAt` gives NaN, which equals nothing, so it counts as a mismatch.
    mismatches += Number(expected.charCodeAt(index) !== presented.charCodeAt(index));
  }
  return mismatches === 0;
}

/** What a controller offered in its `hello` and what the holder advertises in its `welcome`. */
export interface CapabilityTerms {
  readonly offered: readonly string[];
  readonly advertised: readonly string[];
}

/** Whether a capability is in use on a connection: only when the controller offered it and the holder advertises it. */
export function isNegotiated(terms: CapabilityTerms, capability: string): boolean {
  return terms.offered.includes(capability) && terms.advertised.includes(capability);
}

/** What the holder expects of every `hello`. */
export interface HelloTerms {
  readonly token: string;
  readonly protocol: number;
}

/** Why the controller is refused, as `refused` says it, or undefined when it is let in. */
export function helloRefusal(terms: HelloTerms, hello: HelloMessage): string | undefined {
  if (hello.protocol !== terms.protocol) {
    return `the holder speaks protocol ${terms.protocol}, and the controller asked for ${hello.protocol}`;
  }
  if (!_isSameToken(terms.token, hello.token)) {
    return "the token is not the one in holder.token";
  }
  return undefined;
}
