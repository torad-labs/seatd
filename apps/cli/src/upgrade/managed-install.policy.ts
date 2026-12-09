/*
 * An install folder another program installed and updates, marked by that program with `.managed-by`: line 1 names
 * the program, line 2 the command that updates this seatd. `seatd upgrade` leaves such a folder to its program, in
 * every mode, as a package manager's build with self-update turned off: replacing the build behind the program's back
 * could let the program's next update put an older build back over a database a newer daemon already migrated. The
 * marker is another program's words, so they are printed bounded and with control and format characters taken out.
 */

/** The longest of a marker's two lines that is printed. */
const MOST_CHARACTERS = 200;
/** Control and invisible format characters, which could move a terminal's cursor or reorder what a person reads. */
const UNPRINTABLE = /[\p{Cc}\p{Cf}]/gu;
const INSTALL_DOCS =
  "https://github.com/torad-labs/seatd/blob/main/docs/deployment.md#installing-seatd-on-its-own";

/** Who manages the folder and how it updates seatd, each only when the marker said it legibly. */
interface ManagedBy {
  readonly name?: string | undefined;
  readonly command?: string | undefined;
}

function printable(line: string | undefined): string | undefined {
  const cleaned = (line ?? "").replace(UNPRINTABLE, "").trim().slice(0, MOST_CHARACTERS);
  if (cleaned === "") {
    return undefined;
  }
  return cleaned;
}

/** The marker's two lines, made safe to print; an empty or unreadable marker names nobody but still manages. */
function managedByOf(text: string | undefined): ManagedBy {
  const [name, command] = (text ?? "").split("\n");
  return { name: printable(name), command: printable(command) };
}

/** What a person reads when `seatd upgrade` leaves the folder to its program, and where to read how to install alone. */
function managedRefusal(managed: ManagedBy): { readonly reason: string; readonly hint: string } {
  let reason = "this seatd's folder is marked as installed and updated by another program (.managed-by)";
  if (managed.name !== undefined) {
    reason = `this seatd is installed and updated by ${managed.name}`;
  }
  if (managed.command !== undefined) {
    reason = `${reason}; update it with \`${managed.command}\``;
  }
  return {
    reason: `${reason}; nothing was replaced`,
    hint: `to update seatd yourself, install it on its own: ${INSTALL_DOCS}`,
  };
}

export type { ManagedBy };
export { managedByOf, managedRefusal };
