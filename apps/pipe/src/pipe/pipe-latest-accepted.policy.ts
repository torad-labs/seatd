/*
 * One setting of a pipe seat's session, as the program accepts it. Asking for a value is not the program taking it: the
 * program answers each change, may refuse it, and may be replaced before it answers. The value that holds is the one
 * asked last among those accepted, in whatever order the answers come.
 */

interface LatestAccepted<Value> {
  /** The value that holds; none until one was launched with or accepted. */
  current(): Value | undefined;
  /** `value` was asked now. Gives what its acceptance does: says whether `value` holds, or a later one already did. */
  ask(value: Value): () => boolean;
}

function createLatestAccepted<Value>(launched?: Value): LatestAccepted<Value> {
  let held = launched;
  let heldAt = 0;
  let asked = 0;
  return {
    current: (): Value | undefined => held,
    ask: (value: Value): (() => boolean) => {
      asked += 1;
      const at = asked;
      return (): boolean => {
        if (at < heldAt) {
          return false;
        }
        held = value;
        heldAt = at;
        return true;
      };
    },
  };
}

export type { LatestAccepted };
export { createLatestAccepted };
