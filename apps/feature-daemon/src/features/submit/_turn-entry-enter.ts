import { PASTE_END, PASTE_START, seat, settle } from "./_submit-world.ts";
import { SETTLE_MS } from "./_turn-entry-fixtures.ts";
import type { ClaudeWorld } from "./_turn-entry-world.ts";
import type { TurnEntryOutcome } from "./turn-entry.service.ts";

/* One entry into a Claude-like box through the entry service, with the hooks it ran counted: what the service tests read. */

const CLAUDE_RULE = { maxChars: 800, maxNewlines: 2 };
const LINE_COUNT = 30;
const LINE_WIDTH = 99;

const ALPHABET_SIZE = 26;
const FIRST_LETTER = 97;
const STRIDE = 7;
const OFFSET = 3;

/** A line of `LINE_WIDTH` characters whose letters do not repeat from one line to the next, as words do not. */
function lineOf(index: number): string {
  const label = `line ${index + 1} `;
  const filler = Array.from({ length: LINE_WIDTH - label.length }, (_, at) =>
    String.fromCharCode(FIRST_LETTER + ((index * STRIDE + at * at + OFFSET) % ALPHABET_SIZE)),
  );
  return `${label}${filler.join("")}`;
}

/** A 3,000-character message of 30 lines, no line said twice. */
const LONG_TEXT = Array.from({ length: LINE_COUNT }, (_, index) => lineOf(index)).join("\n");

function pastedPieces(sent: readonly string[]): string[] {
  return sent
    .filter((keys) => keys.startsWith(PASTE_START))
    .map((keys) => keys.slice(PASTE_START.length, -PASTE_END.length));
}

interface Go {
  readonly text: string;
  readonly fold?: { readonly maxChars: number; readonly maxNewlines: number } | undefined;
  readonly hiddenPrefix?: string;
  readonly resumeAt?: number;
}

interface Entered {
  readonly outcome: TurnEntryOutcome;
  /** How many times the hook before an attempt's first key ran, and the hook before Enter. */
  readonly typingStarts: number;
  readonly enterStarts: number;
  /** The keys the seat had been sent when each hook last ran. */
  readonly sentAtTyping: readonly string[] | undefined;
  readonly sentAtEnter: readonly string[] | undefined;
}

/** One entry into the world's seat, counting how many times each hook ran and what had been sent by then. */
async function enterIn(world: ClaudeWorld, go: Go): Promise<Entered> {
  let typingStarts = 0;
  let enterStarts = 0;
  let sentAtTyping: readonly string[] | undefined;
  let sentAtEnter: readonly string[] | undefined;
  const outcome = await settle(
    world.clock,
    world.service.enterInHeldTurn(seat, {
      text: go.text,
      fold: go.fold ?? CLAUDE_RULE,
      settleMs: SETTLE_MS,
      hiddenPrefix: go.hiddenPrefix ?? "",
      resumeAt: go.resumeAt ?? 0,
      onTyping: (): void => {
        typingStarts += 1;
        sentAtTyping = [...world.keyboard.sent(seat)];
      },
      onEnter: (): void => {
        enterStarts += 1;
        sentAtEnter = [...world.keyboard.sent(seat)];
      },
    }),
  );
  return { outcome, typingStarts, enterStarts, sentAtTyping, sentAtEnter };
}

export type { Entered, Go };
export { CLAUDE_RULE, enterIn, LONG_TEXT, pastedPieces };
