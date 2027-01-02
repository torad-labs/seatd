import { closeSync } from "node:fs";

/*
 * The one descriptor a launcher may be started with beside its standard three, for the program alone (`--channel`).
 * The launcher reads and writes nothing on it. It holds it from its own start to the program's, then closes it.
 */

/** Its number, in the launcher and in the program. */
const INHERITED_CHANNEL = 3;

function closeInheritedChannel(): void {
  closeSync(INHERITED_CHANNEL);
}

export { closeInheritedChannel, INHERITED_CHANNEL };
