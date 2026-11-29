/**
 * The only protocol version this package speaks. The hello carries it literally and a client
 * compares it literally (`server/SocketServer.kt:133`).
 */
export const PROTOCOL_VERSION_1 = 1;

export type ProtocolVersion = typeof PROTOCOL_VERSION_1;
