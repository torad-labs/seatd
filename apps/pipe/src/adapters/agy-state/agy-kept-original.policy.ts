import { unpinnedBridgeServersOf } from "./agy-pinned-servers.policy.ts";

/**
 * Whether `saved`, found where a conversation's original is kept, can put that conversation back: it holds a
 * launcher's bridge servers, and without them it is the metadata the row is about to be rewritten to. An empty or cut
 * off file, one holding no bridge server, and another conversation's metadata are not.
 */
function isOriginalOf(saved: Uint8Array, rewritten: Uint8Array): boolean {
  const unpinned = unpinnedBridgeServersOf(saved);
  return (
    unpinned.kind === "unpinned" &&
    unpinned.metadata.length === rewritten.length &&
    unpinned.metadata.every((byte, index) => byte === rewritten[index])
  );
}

export { isOriginalOf };
