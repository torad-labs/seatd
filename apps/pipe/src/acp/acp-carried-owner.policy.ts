import { type FolderOwner, ownerTextOf } from "./acp-carried-records.policy.ts";

/*
 * The one proof that a runtime folder is still the folder its holder knows (`acp-carried-folders.adapter.ts`): its
 * owner record, read now, is the very record the holder last wrote of it. Every field is compared: the connection it
 * was made for, where its launches were recorded, and whose its commands are, which is the session and the launcher
 * the holder wrote when it made the folder or took it over. A record that agrees in one field, or in all but one, is
 * another record: nothing says how it came to differ, so nothing it says is believed.
 *
 * It is asked before anything of the folder is removed and before anything is signalled through it: a folder that
 * records no row, a row whose command was seen gone, and a Stop each prove nothing of whose the records are.
 */

/** A folder's owner record as it was read: the owner it names, that there is none, or that it is not known. */
type OwnerRead =
  | { readonly kind: "owner"; readonly owner: FolderOwner }
  | { readonly kind: "absent" }
  | { readonly kind: "unknown" };

/** Whether what was read of a folder's owner record is the record its holder wrote, whole. */
function isOwnerAsWritten(read: OwnerRead, written: FolderOwner): boolean {
  return read.kind === "owner" && ownerTextOf(read.owner) === ownerTextOf(written);
}

export type { OwnerRead };
export { isOwnerAsWritten };
