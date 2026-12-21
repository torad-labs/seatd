import type { InteractionFact, TurnEndedFact } from "../acp/acp-interaction.types.ts";
import { arrayField, numberField, recordField, stringField, wireObject } from "../acp/acp-json.policy.ts";
import type { JsonRecord, JsonValue } from "../acp/acp-json.types.ts";

/*
 * The driver witness: what the translator's interaction trace told during a check run, kept on the run's timeline as
 * records that hold no text. A reply is kept as its length, a digest of its whole text and a digest of each word in
 * it, each salted with the translator's own salt, so a judge can ask whether the reply said a word it knows, or was a
 * text it holds, and learn nothing else. The ids kept (inputs, turns) are Desktop's and the trace's, and hold no words.
 */

const WORD = /[\p{L}\p{N}]+/gu;

interface WitnessReply {
  readonly length: number;
  readonly digest: string;
  readonly words: readonly string[];
  readonly evidence: string;
}

/** One fact of the trace, as a judge reads it back. */
interface InteractionWitness {
  readonly salt: string;
  /** The session the trace is of. */
  readonly trace: string;
  readonly seq: number;
  readonly generation: number | undefined;
  readonly kind: InteractionFact["kind"];
  readonly status: string;
  readonly input: string | undefined;
  readonly turn: string | undefined;
  /** The input that opened the turn; null for a turn `agy` began on its own, undefined for a fact of no turn's. */
  readonly opener: string | null | undefined;
  /** What confirmed an input's entry, or a turn's opener's. */
  readonly evidence: string | undefined;
  /** The other inputs confirmed to have taken part in an ended turn. */
  readonly contributors: readonly string[];
  readonly outcome: string | undefined;
  readonly reply: WitnessReply | undefined;
}

function digestOf(salt: string, text: string): string {
  return new Bun.CryptoHasher("sha256").update(salt).update("\u0000").update(text).digest("hex");
}

/** Each word of `text`, as a judge and the witness both spell it: letters and digits, in lower case. */
function wordsOf(text: string): readonly string[] {
  return [...text.normalize("NFC").toLowerCase().matchAll(WORD)].map((match) => match[0]);
}

/** The digests a reply saying `phrase` keeps of its words: one for each. */
function wordDigestsOf(salt: string, phrase: string): readonly string[] {
  return wordsOf(phrase).map((word) => digestOf(salt, word));
}

function replyOf(fact: TurnEndedFact, salt: string): JsonRecord | undefined {
  if (fact.reply === undefined) {
    return undefined;
  }
  const { text, evidence } = fact.reply;
  const words = [...new Set(wordDigestsOf(salt, text))];
  return { length: text.length, digest: digestOf(salt, text), words, evidence };
}

function turnFieldsOf(
  fact: TurnEndedFact,
  salt: string,
): readonly (readonly [string, JsonValue | undefined])[] {
  return [
    ["evidence", fact.openerEvidence],
    ["contributors", fact.contributors.map((contributor) => contributor.input)],
    ["outcome", fact.outcome],
    ["reply", replyOf(fact, salt)],
  ];
}

function factFieldsOf(
  fact: InteractionFact,
  salt: string,
): readonly (readonly [string, JsonValue | undefined])[] {
  if (fact.kind === "input") {
    return [
      ["input", fact.input],
      ["turn", fact.turn],
      ["evidence", fact.evidence],
    ];
  }
  if (fact.kind === "turn" && fact.status === "ended") {
    return [["turn", fact.turn], ["opener", fact.opener], ...turnFieldsOf(fact, salt)];
  }
  if (fact.kind === "turn") {
    return [
      ["turn", fact.turn],
      ["opener", fact.opener],
    ];
  }
  if (fact.kind === "prompt" && fact.status === "settled") {
    return [
      ["turn", fact.turn],
      ["outcome", fact.outcome],
    ];
  }
  if (fact.kind === "prompt") {
    return [["turn", fact.turn]];
  }
  return [];
}

/** The record the witness keeps of `fact`: its place, its ids and its outcome, and of a reply only digests. */
function witnessRecordOf(fact: InteractionFact, salt: string): JsonRecord {
  return wireObject([
    ["salt", salt],
    ["trace", fact.source],
    ["seq", fact.seq],
    ["generation", fact.generation],
    ["kind", fact.kind],
    ["status", fact.status],
    ...factFieldsOf(fact, salt),
  ]);
}

const KINDS: readonly InteractionFact["kind"][] = ["generation", "input", "turn", "prompt"];

function witnessReplyOf(record: JsonRecord | undefined): WitnessReply | undefined {
  const length = numberField(record, "length");
  const digest = stringField(record, "digest");
  const evidence = stringField(record, "evidence");
  if (length === undefined || digest === undefined || evidence === undefined) {
    return undefined;
  }
  const words = arrayField(record, "words").filter((word): word is string => typeof word === "string");
  return { length, digest, words, evidence };
}

function openerOf(record: JsonRecord): string | null | undefined {
  if (record.opener === null) {
    return null;
  }
  return stringField(record, "opener");
}

/** A witness record read back; undefined for one that is not a whole record of the trace. */
function readWitness(record: JsonRecord): InteractionWitness | undefined {
  const salt = stringField(record, "salt");
  const trace = stringField(record, "trace");
  const seq = numberField(record, "seq");
  const kind = KINDS.find((known) => known === stringField(record, "kind"));
  const status = stringField(record, "status");
  if (
    salt === undefined ||
    trace === undefined ||
    seq === undefined ||
    kind === undefined ||
    status === undefined
  ) {
    return undefined;
  }
  return {
    salt,
    trace,
    seq,
    generation: numberField(record, "generation"),
    kind,
    status,
    input: stringField(record, "input"),
    turn: stringField(record, "turn"),
    opener: openerOf(record),
    evidence: stringField(record, "evidence"),
    contributors: arrayField(record, "contributors").filter(
      (input): input is string => typeof input === "string",
    ),
    outcome: stringField(record, "outcome"),
    reply: witnessReplyOf(recordField(record, "reply")),
  };
}

export type { InteractionWitness, WitnessReply };
export { digestOf, readWitness, witnessRecordOf, wordDigestsOf };
