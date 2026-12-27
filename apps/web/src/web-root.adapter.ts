import { resolveRuntimeRoot } from "@seatd/client/root-finder";
import { describeRootRefusal } from "@seatd/protocol/root-folder";
import type { Environment } from "@seatd/protocol/variable-names";

/** The root the gateway serves: the one ordering the CLI places a root by, a refusal reported in its words. */
export async function webRoot(root: string | undefined, env: Environment = Bun.env): Promise<string> {
  const placed = await resolveRuntimeRoot({ rootFlag: root, env });
  if (!placed.ok) {
    throw new Error(describeRootRefusal(placed.error));
  }
  return placed.value;
}
