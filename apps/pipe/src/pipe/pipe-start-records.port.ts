/*
 * Where `seatd-pipe` keeps what one launcher leaves for another about a `start_session` call
 * (`pipe-start-intent.policy.ts`): small named texts, private to the user, that outlive the launcher that wrote them.
 */

interface StartRecordStore {
  /** The names of every record kept. */
  names(): readonly string[];
  /** A record's text, when it is there and is one this user's launcher could have written. */
  read(name: string): string | undefined;
  /** Keeps `text` under `name`, in place of what was there, answering whether it stands written. */
  write(name: string, text: string): boolean;
  /** Removes a record, answering whether this call is the one that removed it: only one caller is ever told so. */
  remove(name: string): boolean;
  /** Calls `onChange` whenever a record is written or removed, until the answer is called; none where it cannot. */
  watch(onChange: () => void): (() => void) | undefined;
}

export type { StartRecordStore };
