import { OLD_ID } from "./_pipe-clear-scene.ts";
import type { FakeProcess, Host } from "./_pipe-host.ts";
import { until } from "./_pipe-scene.ts";
import { isPlainRecord } from "./pipe-child-seats.policy.ts";

/*
 * The question the launcher asks before a model switch or a clear ends what the running program still runs, as
 * Desktop reads and answers it, and how a program lists that work.
 */

const REQUEST_ID = /"request_id":"(?<id>[^"]+)"/u;

/** A task as a program lists it. */
interface ListedTask {
  readonly id: string;
  readonly words: string;
  readonly isAgent?: boolean;
}

interface ShownCard {
  readonly requestId: string;
  readonly question: string;
  readonly header: string;
  readonly labels: readonly string[];
}

function rowOf({ id, words, isAgent }: ListedTask): Readonly<Record<string, string>> {
  let type = "local_bash";
  if (isAgent === true) {
    type = "local_agent";
  }
  return Object.fromEntries([
    ["task_id", id],
    ["task_type", type],
    ["description", words],
  ]);
}

/** The program lists all it runs beside its turns now, and Desktop has read it. */
async function runs(
  session: { readonly first: FakeProcess | undefined; seen(): readonly string[] },
  tasks: readonly ListedTask[],
): Promise<void> {
  const uuid = crypto.randomUUID();
  const frame = Object.fromEntries<unknown>([
    ["type", "system"],
    ["subtype", "background_tasks_changed"],
    ["uuid", uuid],
    ["session_id", OLD_ID],
    ["tasks", tasks.map(rowOf)],
  ]);
  session.first?.say(JSON.stringify(frame));
  await until(() => session.seen().some((line) => line.includes(uuid)), "Desktop read what runs");
}

function recordIn(value: unknown, key: string): Readonly<Record<string, unknown>> {
  if (isPlainRecord(value) && isPlainRecord(value[key])) {
    return value[key];
  }
  return {};
}

/** Every question of the launcher's own Desktop was shown, in order. */
function cardsIn(seen: readonly string[]): readonly ShownCard[] {
  return seen
    .filter((line) => line.includes('"AskUserQuestion"'))
    .map((line) => {
      const frame: unknown = JSON.parse(line);
      const { questions } = recordIn(recordIn(frame, "request"), "input");
      const [asked] = [questions].flat();
      const { header, question, options } = Object.fromEntries(Object.entries(asked ?? {}));
      return {
        requestId: String(recordIn({ frame }, "frame").request_id),
        question: String(question),
        header: String(header),
        labels: [options].flat().map((option) => String(recordIn({ option }, "option").label)),
      };
    });
}

/** Whether Desktop was told to close the card. */
function isWithdrawn(seen: readonly string[], card: ShownCard): boolean {
  return seen.some(
    (line) => line.includes('"control_cancel_request"') && line.includes(`"${card.requestId}"`),
  );
}

/** Waits for the launcher's question number `count`, counted from one, and answers it as shown. */
async function untilAsked(seen: () => readonly string[], count = 1): Promise<ShownCard> {
  await until(() => cardsIn(seen()).length >= count, `question ${count} was shown`);
  const card = cardsIn(seen())[count - 1];
  if (card === undefined) {
    throw new Error("the question went");
  }
  return card;
}

/** The person picks `label` on the card in Desktop. */
function pick(host: Host, card: ShownCard, label: string): void {
  const updatedInput = { answers: { [card.question]: label } };
  host.send(
    `${JSON.stringify({
      type: "control_response",
      response: Object.fromEntries([
        ["subtype", "success"],
        ["request_id", card.requestId],
        ["response", { behavior: "allow", updatedInput }],
      ]),
    })}\n`,
  );
}

/** A plain program answers what the launcher asked it to learn what it has read; `count` such asks in all. */
async function answersReadCheck(program: FakeProcess | undefined, count = 1): Promise<void> {
  const asks = (): readonly string[] =>
    (program?.read?.join("") ?? "").split("\n").filter((line) => line.includes('"cancel_async_message"'));
  await until(() => asks().length >= count, "the program was asked what it has read");
  const requestId = REQUEST_ID.exec(asks()[count - 1] ?? "")?.groups?.id;
  program?.say(
    `{"type":"control_response","response":{"subtype":"success","request_id":"${requestId}","response":{"cancelled":false}}}`,
  );
}

export type { ListedTask, ShownCard };
export { answersReadCheck, cardsIn, isWithdrawn, pick, runs, untilAsked };
