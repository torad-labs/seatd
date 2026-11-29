import { runHolderEntry } from "./holder-entry.ts";

/*
 * `seatd-holder`, the terminal holder (docs/architecture.md).
 */

const ARGV_OFFSET = 2;

await runHolderEntry(Bun.argv.slice(ARGV_OFFSET));
