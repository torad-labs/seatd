import type { AbsolutePath } from "#kernel/absolute-path.ts";
import type { ProfilesFileRead } from "./harness-profiles-file.port.ts";

/*
 * Splice's harness map as the daemon looks at it (docs/harness-profiles.md, "Desktop model switches from Splice's
 * harness map"): when it composes a pipe seat's plan, a look at the file, and a read only when the look says the file
 * changed since the last one. Both answer at once, since a plan is composed in one turn, and neither throws.
 */

/** What one look at the file found: its `stamp` changes whenever its bytes may have. */
export type MapFileLook =
  | { readonly kind: "absent" }
  | { readonly kind: "unreadable"; readonly reason: string }
  | { readonly kind: "present"; readonly stamp: string };

export interface HarnessMapFiles {
  look(path: AbsolutePath): MapFileLook;
  read(path: AbsolutePath): ProfilesFileRead;
}
