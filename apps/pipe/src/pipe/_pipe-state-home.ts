import { type End, ownFolder } from "../acp/_acp-owned-processes.ts";

/*
 * `seatd-pipe` keeps the stream of each program it runs under `XDG_STATE_HOME`, else `HOME`. A launcher given neither,
 * or a path too long for its sockets, keeps it in `/tmp/seatd-pipes-<uid>`, which every run on the machine shares and
 * nothing empties. A test that starts one gives it a state folder of its own, short enough to be used.
 */

/** Enough of a UUID to name a folder no other test has, and short enough for the socket paths under it. */
const NAME_LENGTH = 8;

interface StateHome {
  readonly folder: string;
  /** Removes the folder and the streams in it; call it once the launcher has ended. */
  readonly remove: End;
}

function ownStateHome(): StateHome {
  const folder = `/tmp/seatd-st-${crypto.randomUUID().slice(0, NAME_LENGTH)}`;
  return { folder, remove: ownFolder(folder) };
}

export type { StateHome };
export { ownStateHome };
