import { expect, test } from "bun:test";
import fc from "fast-check";
import type { JsonRecord } from "./acp.types.ts";
import { createPromptReads, type PromptReads, withPromptSent, withRead } from "./acp-prompt-reads.policy.ts";

/*
 * The rule of `acp-prompt-reads.policy.ts`, held over schedules no list of examples reaches: a read is called a
 * prompt's only when it is that prompt's read. `agy` is driven as the schedule says. It is given prompts whose texts
 * collide, reads them in any order or never (one it turned away), and writes each read whole, cut short or in a shape
 * the bridge does not know. The bridge sees what `agy` wrote later, after more prompts were given, or not at all.
 */

const OPEN = "<USER_REQUEST>";
const CLOSE = "</USER_REQUEST>";
const NOTE =
  "<ADDITIONAL_METADATA>\nThe current local time is: 2026-11-27T10:00:00-06:00.\n</ADDITIONAL_METADATA>";
const REPORT = "Also write a report";

interface Step {
  readonly content: string | undefined;
  readonly isTruncated: boolean;
}

function text(words: string): JsonRecord {
  return { type: "text", text: words };
}

/** The step `agy` writes when it reads a prompt whose text is `body`. */
function stepOf(body: string): Step {
  return { content: `${OPEN}\n${body}\n${CLOSE}\n${NOTE}`, isTruncated: false };
}

// Most messages say one of two things, so two outstanding prompts often hold the same text.
const COMMON_WORDS = ["ok", "1"] as const;
const RARE_WORDS = ["ok\n", REPORT, `${OPEN}\n`, `\n${CLOSE}`] as const;
// A read of nothing the bridge gave: one holds the short messages' words inside it, as most longer text does.
const STRAY_WORDS = ["a stray read", "Step 1 of 12 is ok"] as const;
const MESSAGES = 6;
const SHAPES = ["whole", "bare", "cut", "garbled"] as const;
type Shape = (typeof SHAPES)[number];
const COMMON_WEIGHT = 4;
// Giving and reading are what make two prompts with one text outstanding at once, so a schedule is mostly those.
const SEND_WEIGHT = 3;
const READ_WEIGHT = 3;
const SCHEDULES = 1000;

interface Message {
  readonly texts: readonly string[];
  readonly hasImage: boolean;
}

type Action =
  | { readonly kind: "send"; readonly message: number }
  | { readonly kind: "read"; readonly pick: number; readonly shape: Shape; readonly isSeen: boolean }
  | { readonly kind: "stray"; readonly words: string }
  | { readonly kind: "look"; readonly steps: number };

const messageArb: fc.Arbitrary<Message> = fc.record({
  texts: fc.oneof(
    { weight: COMMON_WEIGHT, arbitrary: fc.constantFrom(...COMMON_WORDS).map((words) => [words]) },
    { weight: 1, arbitrary: fc.array(fc.constantFrom(...RARE_WORDS), { minLength: 1, maxLength: 3 }) },
  ),
  hasImage: fc.boolean(),
});

const actionArb: fc.Arbitrary<Action> = fc.oneof(
  {
    weight: SEND_WEIGHT,
    arbitrary: fc.record({ kind: fc.constant("send" as const), message: fc.nat({ max: MESSAGES - 1 }) }),
  },
  {
    weight: READ_WEIGHT,
    arbitrary: fc.record({
      kind: fc.constant("read" as const),
      pick: fc.nat(),
      shape: fc.constantFrom(...SHAPES),
      isSeen: fc.boolean(),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({ kind: fc.constant("stray" as const), words: fc.constantFrom(...STRAY_WORDS) }),
  },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("look" as const), steps: fc.nat({ max: 3 }) }) },
);

function promptOf(message: Message): JsonRecord[] {
  const blocks = message.texts.map(text);
  if (message.hasImage) {
    blocks.push({ type: "image", mimeType: "image/png", data: "aGk=" });
  }
  return blocks;
}

/** What `agy` writes for a prompt it read, in each way the bridge has seen or must survive. */
function writtenAs(body: string, shape: Shape): Step {
  if (shape === "whole") {
    return stepOf(body);
  }
  if (shape === "bare") {
    return { content: `${OPEN}\n${body}\n${CLOSE}`, isTruncated: false };
  }
  if (shape === "cut") {
    return { content: `${OPEN}\n${body.slice(0, 2)}`, isTruncated: true };
  }
  return stepOf(`${body} [1 image]`);
}

/** A step in `agy`'s transcript the bridge has not looked at yet, and the prompt it is the read of, if any. */
interface Written {
  readonly step: Step;
  readonly owner: string | undefined;
}

/** `agy` itself, as a schedule drives it, and every read the bridge called the wrong prompt's. */
interface Run {
  reads: PromptReads;
  /** The prompts `agy` holds and has not read: it may read any of them next, or never. */
  readonly unread: Map<string, string>;
  readonly read: Set<string>;
  readonly unseen: Written[];
  readonly misjudged: string[];
}

function send(run: Run, messages: readonly Message[], index: number): void {
  const uuid = `m-${index}`;
  const message = messages[index];
  // A message is given again only after `agy` turned it away unread, which is also when the earlier attempt dies.
  if (message !== undefined && !run.read.has(uuid)) {
    run.unread.set(uuid, message.texts.join(""));
    run.reads = withPromptSent(run.reads, uuid, promptOf(message));
  }
}

/** `agy` reads one of the prompts it holds and writes the step; the bridge sees it at a later look, or never. */
function readOne(run: Run, action: Extract<Action, { readonly kind: "read" }>): void {
  const unread = [...run.unread.entries()];
  const picked = unread[action.pick % Math.max(1, unread.length)];
  if (picked === undefined) {
    return;
  }
  const [uuid, body] = picked;
  run.unread.delete(uuid);
  run.read.add(uuid);
  if (action.isSeen) {
    run.unseen.push({ step: writtenAs(body, action.shape), owner: uuid });
  }
}

/** The bridge looks at the transcript and takes in the next steps `agy` wrote, in the order it wrote them. */
function look(run: Run, steps: number): void {
  for (const written of run.unseen.splice(0, steps)) {
    const seen = withRead(run.reads, written.step);
    run.reads = seen.reads;
    if (seen.read !== undefined && seen.read !== written.owner) {
      run.misjudged.push(
        `the read of ${written.owner ?? "nothing given"} was called the read of ${seen.read}`,
      );
    }
  }
}

/** Every read the bridge calls the wrong prompt's over a schedule, with a last look at all `agy` wrote. */
function misjudgedOver(messages: readonly Message[], actions: readonly Action[]): readonly string[] {
  const run: Run = {
    reads: createPromptReads(),
    unread: new Map(),
    read: new Set(),
    unseen: [],
    misjudged: [],
  };
  for (const action of actions) {
    if (action.kind === "send") {
      send(run, messages, action.message);
    } else if (action.kind === "read") {
      readOne(run, action);
    } else if (action.kind === "stray") {
      run.unseen.push({ step: stepOf(action.words), owner: undefined });
    } else {
      look(run, action.steps);
    }
  }
  look(run, run.unseen.length);
  return run.misjudged;
}

test("over any schedule, a read is called a prompt's only when it is that prompt's read", () => {
  fc.assert(
    fc.property(
      fc.array(messageArb, { minLength: MESSAGES, maxLength: MESSAGES }),
      fc.array(actionArb, { maxLength: 40 }),
      (messages, actions) => {
        expect(misjudgedOver(messages, actions)).toEqual([]);
      },
    ),
    { numRuns: SCHEDULES },
  );
});

/** Reads the prompts in the order picked, each written whole: each prompt read, beside the one its read matched. */
function matchedInOrder(
  bodies: readonly string[],
  order: readonly number[],
): readonly (readonly [string, string | undefined])[] {
  let reads = createPromptReads();
  for (const [index, body] of bodies.entries()) {
    reads = withPromptSent(reads, `m-${index}`, [text(body)]);
  }
  const unread = bodies.map((body, index) => ({ uuid: `m-${index}`, body }));
  const matched: (readonly [string, string | undefined])[] = [];
  for (const pick of order) {
    const [next] = unread.splice(pick % Math.max(1, unread.length), 1);
    if (next !== undefined) {
      const seen = withRead(reads, stepOf(next.body));
      ({ reads } = seen);
      matched.push([next.uuid, seen.read]);
    }
  }
  return matched;
}

test("when every prompt's text differs and agy writes each read whole, every read is matched to its prompt", () => {
  fc.assert(
    fc.property(
      fc.uniqueArray(fc.string({ minLength: 1, maxLength: 40 }), { minLength: 1, maxLength: 8 }),
      fc.array(fc.nat(), { maxLength: 8 }),
      (bodies, order) => {
        expect(matchedInOrder(bodies, order).filter(([given, read]) => given !== read)).toEqual([]);
      },
    ),
  );
});
