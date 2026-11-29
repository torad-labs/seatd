import { describe, expect, test } from "bun:test";
import { accepts, type Row, refusal, runRows } from "./_verb-argument-rows.ts";
import { VERB_CAPABILITIES, VERB_TABLE } from "./verbs.ts";
import { WORK_LABEL_CAPABILITY } from "./work-label.ts";

/*
 * Behind `work-label`, `declare` and `start` carry a work label to store, or the asking to take it off, and `spawn`
 * carries one for its seat. The wire reads only whether each was sent and is of its type; whether a label is one is
 * the daemon's to judge.
 */

const A_NUMBER = 7;
const DECLARED = { seat: "builder-a", provider: "claude", workDir: "/srv/work" };

const declareRows: readonly Row[] = [
  {
    name: "a declare that names no work keeps the stored label, sending neither field",
    args: DECLARED,
    expected: accepts(expect.objectContaining({ work: undefined, clearWork: undefined })),
  },
  {
    name: "a work label is carried through as sent, even one the daemon will refuse",
    args: { ...DECLARED, work: "Not A Label" },
    expected: accepts(expect.objectContaining({ work: "Not A Label", clearWork: undefined })),
  },
  {
    name: "clearWork asks for the stored label to be taken off",
    args: { ...DECLARED, clearWork: true },
    expected: accepts(expect.objectContaining({ work: undefined, clearWork: true })),
  },
  {
    name: "a null work is not given, as every optional fleet field",
    args: { ...DECLARED, work: null },
    expected: accepts(expect.objectContaining({ work: undefined })),
  },
  {
    name: "a work that is not a string",
    args: { ...DECLARED, work: A_NUMBER },
    expected: refusal("work must be a string"),
  },
  {
    name: "a clearWork that is not a boolean",
    args: { ...DECLARED, clearWork: "yes" },
    expected: refusal("clearWork must be a boolean"),
  },
  {
    name: "a label and its clearing at once ask for two things",
    args: { ...DECLARED, work: "rel-2", clearWork: true },
    expected: refusal("work and clearWork are not sent together"),
  },
];

const startRows: readonly Row[] = [
  {
    name: "a start may label the seat's declaration",
    args: { seat: "builder-a", work: "rel-2" },
    expected: accepts(expect.objectContaining({ seat: "builder-a", work: "rel-2" })),
  },
  {
    name: "a start may take the label off",
    args: { seat: "builder-a", clearWork: true },
    expected: accepts(expect.objectContaining({ seat: "builder-a", work: undefined, clearWork: true })),
  },
  {
    name: "a start's label and its clearing at once",
    args: { seat: "builder-a", work: "rel-2", clearWork: true },
    expected: refusal("work and clearWork are not sent together"),
  },
];

const spawnRows: readonly Row[] = [
  {
    name: "a spawn's label is carried with its seat",
    args: { seat: "builder-a", provider: "claude", work: "spawned.x_1" },
    expected: accepts(expect.objectContaining({ work: "spawned.x_1" })),
  },
  {
    name: "a spawn with no label sends none",
    args: { seat: "builder-a", provider: "claude" },
    expected: accepts(expect.not.objectContaining({ work: expect.anything() })),
  },
  {
    name: "a spawn's work that is not a string",
    args: { seat: "builder-a", provider: "claude", work: A_NUMBER },
    expected: refusal("work must be a string"),
  },
];

describe("work labels on the wire", () => {
  describe("declare", () => {
    runRows(VERB_TABLE.declare.parseArguments, declareRows);
  });
  describe("start", () => {
    runRows(VERB_TABLE.start.parseArguments, startRows);
  });
  describe("spawn", () => {
    runRows(VERB_TABLE.spawn.parseArguments, spawnRows);
  });

  test("the hello lists work-label right after the screen-state the daemon listed last before it", () => {
    const after = VERB_CAPABILITIES.indexOf("screen-state");
    expect(VERB_CAPABILITIES.slice(after, after + 2)).toEqual(["screen-state", WORK_LABEL_CAPABILITY]);
  });
});
