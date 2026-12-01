const SEPARATOR = "\n\n";
const OMITTED_TURNS = "[Turns omitted]";
const OMITTED_TEXT = "\n[… text omitted …]\n";
const WORD_TAIL = /\s\S*$/u;
const WHITESPACE = /\s/u;
const CUT_HIGH_SURROGATE = /[\uD800-\uDBFF]$/u;
const CUT_LOW_SURROGATE = /^[\uDC00-\uDFFF]/u;
const MAX_OMISSION_GAPS = 4;

function beforeBoundary(text: string, limit: number): string {
  const end = text.slice(0, limit + 1).search(WORD_TAIL);
  if (end < limit / 2) {
    return text.slice(0, limit).replace(CUT_HIGH_SURROGATE, "");
  }
  return text.slice(0, end).trimEnd();
}

function afterBoundary(text: string, limit: number): string {
  const tail = text.slice(-limit - 1);
  const start = tail.search(WHITESPACE);
  if (start < 0 || start > limit / 2) {
    return tail.slice(1).replace(CUT_LOW_SURROGATE, "");
  }
  return tail.slice(start).trimStart();
}

/** Preserve both ends of a long instruction without cutting a word or path at either edge. */
function clipHandoffText(text: string, limit: number): string {
  if (text.length <= limit) {
    return text;
  }
  if (limit <= OMITTED_TEXT.length) {
    return text.slice(0, Math.max(0, limit)).replace(CUT_HIGH_SURROGATE, "");
  }
  const head = Math.ceil((limit - OMITTED_TEXT.length) / 2);
  return beforeBoundary(text, head) + OMITTED_TEXT + afterBoundary(text, limit - OMITTED_TEXT.length - head);
}

function joinSelectedTurns(selected: ReadonlyMap<number, string>, lastTurn: number): string {
  let previous = -1;
  const parts: string[] = [];
  for (const [index, turn] of [...selected].sort(([a], [b]) => a - b)) {
    if (index > previous + 1) {
      parts.push(OMITTED_TURNS);
    }
    parts.push(turn);
    previous = index;
  }
  if (previous < lastTurn) {
    parts.push(OMITTED_TURNS);
  }
  return parts.join(SEPARATOR);
}

function keepLatestTurns(turns: readonly string[], selected: Map<number, string>, budget: number): void {
  let room = budget;
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    if (!selected.has(index)) {
      const turn = turns[index] ?? "";
      if (turn.length + SEPARATOR.length > room) {
        break;
      }
      selected.set(index, turn);
      room -= turn.length + SEPARATOR.length;
    }
  }
}

function keepUserTurns(
  turns: readonly string[],
  options: {
    readonly firstUser: number;
    readonly lastUser: number;
    readonly selected: Map<number, string>;
    readonly room: number;
  },
): number {
  const { firstUser, lastUser, selected, room } = options;
  const opening = turns[firstUser];
  if (opening === undefined) {
    return room;
  }
  const active = turns[lastUser];
  if (firstUser === lastUser || active === undefined) {
    const first = clipHandoffText(opening, room - SEPARATOR.length);
    selected.set(firstUser, first);
    return room - first.length - SEPARATOR.length;
  }
  const available = room - 2 * SEPARATOR.length;
  const first = clipHandoffText(opening, Math.max(Math.floor(available / 2), available - active.length));
  const last = clipHandoffText(active, available - first.length);
  selected.set(firstUser, first);
  selected.set(lastUser, last);
  return available - first.length - last.length;
}

/** Keep the opening brief and latest instruction, then spend the rest on recent complete turns. */
function fitHandoffTurns(turns: readonly string[], limit: number): string {
  const length = turns.reduce((total, turn) => total + turn.length + SEPARATOR.length, -SEPARATOR.length);
  if (length <= limit) {
    return turns.join(SEPARATOR);
  }
  const firstUser = turns.findIndex((turn) => turn.startsWith("User: "));
  const lastUser = turns.findLastIndex((turn) => turn.startsWith("User: "));
  // Reserve a marker for every possible gap around the two anchors and the recent tail.
  let room = limit - MAX_OMISSION_GAPS * (OMITTED_TURNS.length + SEPARATOR.length);
  if (room <= 0) {
    return clipHandoffText(turns.at(-1) ?? "", limit);
  }
  const selected = new Map<number, string>();
  room = keepUserTurns(turns, { firstUser, lastUser, selected, room });
  keepLatestTurns(turns, selected, room);
  if (selected.size === 0) {
    return clipHandoffText(turns.at(-1) ?? "", room);
  }
  return joinSelectedTurns(selected, turns.length - 1);
}

export { clipHandoffText, fitHandoffTurns };
