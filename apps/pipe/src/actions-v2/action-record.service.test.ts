import { expect, test } from "bun:test";
import type { ActionReceipt, PipeAction } from "@seatd/protocol/pipe-actions.types";
import { launch, pipe } from "./_actions.ts";
import { digest, fingerprint } from "./action-fingerprint.service.ts";
import type { Ledger } from "./action-ledger.machine.ts";
import { memoryJournal } from "./action-ledger.memory.ts";
import type { ActionDriver } from "./action-server.port.ts";
import { ActionServer } from "./action-server.service.ts";

/* What the ledger and the pipe's record keep of an answer, and what a retry of one still gets after a restart. */

const PIN = "pin-4821";
const ready = { ...launch, status: "ready" } as const;
const CARD = { native: "7", prompt: "card", call: "ask" };
const question: PipeAction = {
  source: pipe.source,
  sender: "desk",
  id: "answer",
  class: "control",
  kind: "answer_question",
  expectedGeneration: 1,
  targetEntity: { kind: "prompt", id: "card" },
  payload: { ...CARD, answers: { pin: PIN } },
};

/** A receiver on a journal, with everything written down, and the answers its program was given. */
function receiver({
  asksNoSecret,
  journal = memoryJournal<Ledger>(),
}: Pick<ActionDriver, "asksNoSecret"> & { readonly journal?: ReturnType<typeof memoryJournal<Ledger>> }): {
  readonly server: ActionServer;
  readonly given: PipeAction[];
  /** The ledger as it stood when each receipt was published. */
  readonly ledgers: Ledger[];
  send(action: PipeAction, token?: string): ReturnType<ActionServer["socket"]>;
  written(): string;
} {
  const given: PipeAction[] = [];
  const published: unknown[] = [];
  const ledgers: Ledger[] = [];
  const load = (): Ledger | undefined => journal.load()?.value;
  const driver: ActionDriver = {
    ...(asksNoSecret !== undefined && { asksNoSecret }),
    entity: () => ({ kind: "prompt", id: "card", state: "open", promptType: "question" }),
    activity: () => ({ generation: 1, active: [] }),
    actuate(action: PipeAction): ReturnType<ActionDriver["actuate"]> {
      given.push(action);
      return Promise.resolve({ outcome: "uncertain" });
    },
  };
  const server = new ActionServer(ready, {
    journal,
    driver,
    publish(receipt: ActionReceipt, admitted?: PipeAction): void {
      published.push([receipt, admitted]);
      ledgers.push(...[load()].filter((ledger) => ledger !== undefined));
    },
    fault(cause: unknown): never {
      throw cause;
    },
  });
  return {
    server,
    given,
    ledgers,
    send: (action: PipeAction, token = server.ownerToken) => server.socket({ token, action }),
    written: () => JSON.stringify([published, ledgers, load()]),
  };
}

/** What a reader of the record could test a guess of the answer against. */
function guessesOf(action: PipeAction): readonly string[] {
  return [PIN, fingerprint(action), digest(action.payload)];
}

test("an answer is written down only for a prompt known to have asked for nothing secret, and never a digest of it", () => {
  const asksNoSecret = (prompt: string): boolean => prompt === "card";
  const { targetEntity, ...untargeted } = question;
  const withheld: readonly [string, Pick<ActionDriver, "asksNoSecret">, PipeAction][] = [
    ["a prompt that asks for a secret", { asksNoSecret: () => false }, question],
    ["a driver that cannot tell", {}, question],
    [
      "the native id for the prompt",
      { asksNoSecret },
      { ...question, targetEntity: { kind: "prompt", id: "7" } },
    ],
    ["no target", { asksNoSecret }, untargeted],
    [
      "another prompt than the answer says",
      { asksNoSecret },
      { ...question, payload: { ...CARD, prompt: "other", answers: { pin: PIN } } },
    ],
    ["the wrong kind of answer", { asksNoSecret: () => false }, { ...question, kind: "answer_prompt" }],
    [
      "the adapter's name for an answer",
      { asksNoSecret: () => false },
      { ...question, class: "ordinary", kind: "question" },
    ],
    [
      "a kind there is none of",
      { asksNoSecret: () => false },
      { ...question, class: "ordinary", kind: "answer" },
    ],
    ["a misspelled field", { asksNoSecret: () => false }, { ...question, payload: { ...CARD, answer: PIN } }],
    [
      "answers that are no fields",
      { asksNoSecret: () => false },
      { ...question, payload: { ...CARD, answers: PIN } },
    ],
    ["no object at all", { asksNoSecret }, { ...question, payload: PIN }],
  ];
  for (const [what, driver, action] of withheld) {
    const { send, written } = receiver(driver);
    send(action);
    expect(written(), what).toContain("[secret]");
    for (const guess of guessesOf(action)) {
      expect(written(), what).not.toContain(guess);
    }
  }
  const { send, written } = receiver({ asksNoSecret });
  send(question);
  expect(written()).toContain(PIN);
});

test("what a delegate was granted to answer is in no record either", () => {
  const { server, send, written, given } = receiver({ asksNoSecret: () => false });
  const action = { ...question, sender: "guest", expectedChild: pipe.child };
  const token = server.preapprove(server.ownerToken, action);
  expect(send(action, token)).toMatchObject({ outcome: "accepted" });
  expect(given).toEqual([action]);
  for (const guess of guessesOf(action)) {
    expect(written()).not.toContain(guess);
  }
});

test("a retry after a restart gets the first receipt and gives nothing twice, whatever the program is known to ask", () => {
  for (const before of [true, false]) {
    for (const after of [true, false]) {
      const journal = memoryJournal<Ledger>();
      const first = receiver({ journal, asksNoSecret: () => before });
      expect(first.send(question)).toMatchObject({ outcome: "accepted" });
      expect(first.given).toEqual([question]);
      const second = receiver({ journal, asksNoSecret: () => after });
      expect(second.send(question)).toMatchObject({ outcome: "uncertain" });
      const other = { ...question, payload: { ...CARD, native: "8", answers: { pin: PIN } } };
      expect(second.send(other)).toMatchObject({ reason: "id_conflict" });
      expect(second.given).toEqual([]);
    }
  }
});

test("another secret under the same id is not given: the first one's receipt is the answer", () => {
  const { send, given } = receiver({ asksNoSecret: () => false });
  send(question);
  const again = {
    ...question,
    payload: { ...CARD, answers: { pin: "pin-0000" } },
  };
  expect(send(again)).toMatchObject({ outcome: "uncertain" });
  expect(given).toEqual([question]);
});

test("an answer withheld from the record and not given before a crash is refused, never given as it was written", () => {
  const { send, ledgers } = receiver({ asksNoSecret: () => false });
  send(question);
  const [admitted] = ledgers;
  if (admitted === undefined) {
    throw new Error("nothing was written");
  }
  expect(admitted.rows.map(({ receipt }) => receipt.outcome)).toEqual(["accepted"]);
  const journal = memoryJournal<Ledger>();
  journal.commit(0, admitted);
  const recovered = receiver({ journal, asksNoSecret: () => false });
  expect(recovered.given).toEqual([]);
  expect(recovered.send(question)).toMatchObject({
    outcome: "refused",
    detail: "the answer was not kept; give it again",
  });
  expect(recovered.send({ ...question, id: "again" })).toMatchObject({ outcome: "accepted" });
  expect(recovered.given).toMatchObject([{ id: "again", payload: { answers: { pin: PIN } } }]);
});
