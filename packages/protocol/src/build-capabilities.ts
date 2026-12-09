import { helloCapabilities } from "./capabilities.ts";
import { VERB_CAPABILITIES } from "./verbs.ts";

/**
 * The hello's capabilities of a daemon built from this tree, in the hello's order: the port's, then the table's.
 * No extension ships (`SEATD_EXTENSIONS` refuses to start a daemon), so this is the whole list such a daemon
 * advertises. The daemon builds its hello from it, and `seatd version --json` reports it with no daemon running, so
 * a dependent can tell what a build serves before starting it.
 */
export const BUILD_HELLO_CAPABILITIES: readonly string[] = helloCapabilities(VERB_CAPABILITIES);
