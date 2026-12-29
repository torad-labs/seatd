/** A list read from its front: the entries before `head` are done with, and wait only to be compacted away. */
export interface FrontList<Entry> {
  entries: Entry[];
  head: number;
}

/** Drops the entries before `head` once `threshold` of them sit there and they are half the list. */
export function compactFront<Entry>(list: FrontList<Entry>, threshold: number): void {
  if (list.head >= threshold && list.head * 2 >= list.entries.length) {
    list.entries = list.entries.slice(list.head);
    list.head = 0;
  }
}
