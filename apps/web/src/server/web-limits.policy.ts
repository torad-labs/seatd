import { FRAME_HEADER_BYTES, MAX_FRAME_BYTES } from "@seatd/protocol/limits";

/**
 * A browser message carries one protocol frame whole, its length prefix and body, so the largest the gateway takes is
 * the largest frame the protocol allows. It follows the protocol's limit, and moves with it.
 */
export const MAX_BROWSER_MESSAGE_BYTES: number = MAX_FRAME_BYTES + FRAME_HEADER_BYTES;

/**
 * How much may wait to reach one browser: the gateway's own socket buffer ceiling and the bridge's check before it
 * sends are the one quantity, the browser socket's buffered bytes, so one number states both.
 */
export const MAX_BROWSER_OUTBOUND_BYTES = 524_288;
