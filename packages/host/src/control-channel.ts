/** A per-socket nonce and an implicit monotone frame index bind a tag to one exact request. */
interface FrameSequence {
  tag(bytes: Uint8Array): Uint8Array;
  accepts(bytes: Uint8Array, proof: Uint8Array): boolean;
}

const CONTROL_TAG_BYTES = 32;

function sequence(token: string, { challenge, pid }: { challenge: Uint8Array; pid: number }): FrameSequence {
  let index = 0;
  const tag = (bytes: Uint8Array): Uint8Array => {
    index += 1;
    return new Bun.CryptoHasher("sha256", token)
      .update(`seatd/control/1:${pid}:`)
      .update(challenge)
      .update(`:${index}:`)
      .update(bytes)
      .digest();
  };
  return {
    tag,
    accepts(bytes: Uint8Array, proof: Uint8Array): boolean {
      if (proof.length !== CONTROL_TAG_BYTES) {
        return false;
      }
      const expected = tag(bytes);
      let differences = 0;
      for (const [offset, byte] of expected.entries()) {
        differences += Number(proof[offset] !== byte);
      }
      return differences === 0;
    },
  };
}

export { CONTROL_TAG_BYTES, type FrameSequence, sequence };
