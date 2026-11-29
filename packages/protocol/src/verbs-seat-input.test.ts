import { describe } from "bun:test";
import { accepts, refusal, runRows } from "./_verb-argument-rows.ts";
import { VERB_TABLE } from "./verbs.ts";

/** The longest label value, and one past it, written out so this test pins the limit. */
const MAX_LABEL_LENGTH = 1024;
const ONE_PAST_MAX_LABEL_LENGTH = 1025;
/** A label sent as a number. */
const A_NUMBER = 41;

describe("write", () => {
  runRows(VERB_TABLE.write.parseArguments, [
    { name: "an absent seat", args: {}, expected: refusal("missing seat") },
    { name: "absent bytes", args: { seat: "builder-a" }, expected: refusal("missing bytes") },
    {
      name: "bytes that are not a string",
      args: { seat: "builder-a", bytes: 7 },
      expected: refusal("missing bytes"),
    },
    {
      name: "no encoding means the bytes are UTF-8 text",
      args: { seat: "builder-a", bytes: "ls\r" },
      expected: accepts({ seat: "builder-a", bytes: "ls\r", encoding: undefined }),
    },
    {
      name: "empty bytes are a legal write",
      args: { seat: "builder-a", bytes: "" },
      expected: accepts({ seat: "builder-a", bytes: "", encoding: undefined }),
    },
    {
      name: "latin1",
      args: { seat: "builder-a", bytes: "\u001bø", enc: "latin1" },
      expected: accepts({ seat: "builder-a", bytes: "\u001bø", encoding: "latin1" }),
    },
    {
      name: "base64",
      args: { seat: "builder-a", bytes: "AP8bfw==", enc: "base64" },
      expected: accepts({ seat: "builder-a", bytes: "AP8bfw==", encoding: "base64" }),
    },
    {
      name: "an encoding this protocol does not carry",
      args: { seat: "builder-a", bytes: "ls", enc: "rot13" },
      expected: refusal("unsupported write encoding: rot13"),
    },
    {
      name: "an encoding that is not a string reads as absent, as the legacy's cast does",
      args: { seat: "builder-a", bytes: "ls", enc: 7 },
      expected: accepts({ seat: "builder-a", bytes: "ls", encoding: undefined }),
    },
  ]);
});

describe("submit", () => {
  runRows(VERB_TABLE.submit.parseArguments, [
    { name: "an absent seat", args: {}, expected: refusal("missing seat") },
    { name: "absent text", args: { seat: "builder-a" }, expected: refusal("missing text") },
    {
      name: "a seat and its text",
      args: { seat: "builder-a", text: "run the tests" },
      expected: accepts({ seat: "builder-a", text: "run the tests" }),
    },
  ]);
});

describe("readScreen", () => {
  runRows(VERB_TABLE.readScreen.parseArguments, [
    { name: "an absent seat", args: {}, expected: refusal("missing seat") },
    {
      name: "a seat alone asks for the whole screen",
      args: { seat: "builder-a" },
      expected: accepts({ seat: "builder-a", sinceHash: undefined }),
    },
    {
      name: "a hash asks for the screen only if it changed",
      args: { seat: "builder-a", sinceHash: "abc" },
      expected: accepts({ seat: "builder-a", sinceHash: "abc" }),
    },
    {
      name: "a hash that is not a string reads as absent",
      args: { seat: "builder-a", sinceHash: 7 },
      expected: accepts({ seat: "builder-a", sinceHash: undefined }),
    },
  ]);
});

describe("resize", () => {
  runRows(VERB_TABLE.resize.parseArguments, [
    { name: "an absent seat", args: {}, expected: refusal("missing seat") },
    {
      name: "a canonical resize carries its grid unchecked, for the one validator that owns it",
      args: { seat: "builder-a", cols: 120, rows: 40 },
      expected: accepts({
        seat: "builder-a",
        isViewportResize: false,
        grid: { cols: 120, rows: 40 },
      }),
    },
    {
      name: "a viewport resize is selected by a real boolean true",
      args: { seat: "builder-a", cols: 80, rows: 24, viewport: true },
      expected: accepts({ seat: "builder-a", isViewportResize: true, grid: { cols: 80, rows: 24 } }),
    },
    {
      name: "the string true does not select the viewport arm",
      args: { seat: "builder-a", cols: 80, rows: 24, viewport: "true" },
      expected: accepts({ seat: "builder-a", isViewportResize: false, grid: { cols: 80, rows: 24 } }),
    },
    {
      name: "a one does not select the viewport arm either",
      args: { seat: "builder-a", cols: 80, rows: 24, viewport: 1 },
      expected: accepts({ seat: "builder-a", isViewportResize: false, grid: { cols: 80, rows: 24 } }),
    },
    {
      name: "a false viewport is the canonical arm",
      args: { seat: "builder-a", cols: 80, rows: 24, viewport: false },
      expected: accepts({ seat: "builder-a", isViewportResize: false, grid: { cols: 80, rows: 24 } }),
    },
    {
      name: "a grid that is absent is handed over absent, so the grid validator names the axis",
      args: { seat: "builder-a" },
      expected: accepts({
        seat: "builder-a",
        isViewportResize: false,
        grid: { cols: undefined, rows: undefined },
      }),
    },
    {
      name: "a grid that is nonsense is handed over as it arrived",
      args: { seat: "builder-a", cols: "80", rows: Number.POSITIVE_INFINITY },
      expected: accepts({
        seat: "builder-a",
        isViewportResize: false,
        grid: { cols: "80", rows: Number.POSITIVE_INFINITY },
      }),
    },
  ]);
});

describe("signal", () => {
  runRows(VERB_TABLE.signal.parseArguments, [
    { name: "an absent seat", args: {}, expected: refusal("missing seat") },
    { name: "an absent signal", args: { seat: "builder-a" }, expected: refusal("missing sig") },
    {
      name: "a seat and a signal name",
      args: { seat: "builder-a", sig: "SIGINT" },
      expected: accepts({ seat: "builder-a", sig: "SIGINT" }),
    },
  ]);
});

describe("kill", () => {
  const labelRefusal = refusal("episodeLabel must be a string of 1 to 1024 characters");
  runRows(VERB_TABLE.kill.parseArguments, [
    { name: "an absent seat", args: {}, expected: refusal("missing seat") },
    {
      name: "a seat alone is the plain kill",
      args: { seat: "builder-a" },
      expected: accepts({ seat: "builder-a", episodeLabel: undefined }),
    },
    {
      name: "a seat and the label its generation was spawned under",
      args: { seat: "builder-a", episodeLabel: "ep-41" },
      expected: accepts({ seat: "builder-a", episodeLabel: "ep-41" }),
    },
    {
      name: "a label of 1024 characters is the longest",
      args: { seat: "builder-a", episodeLabel: "e".repeat(MAX_LABEL_LENGTH) },
      expected: accepts({ seat: "builder-a", episodeLabel: "e".repeat(MAX_LABEL_LENGTH) }),
    },
    {
      name: "an empty label is refused",
      args: { seat: "builder-a", episodeLabel: "" },
      expected: labelRefusal,
    },
    {
      name: "a label of 1025 characters is refused, as a label in `labels` is",
      args: { seat: "builder-a", episodeLabel: "e".repeat(ONE_PAST_MAX_LABEL_LENGTH) },
      expected: labelRefusal,
    },
    {
      name: "a numeric label is refused",
      args: { seat: "builder-a", episodeLabel: A_NUMBER },
      expected: labelRefusal,
    },
    {
      name: "a null label is refused, never read as no label",
      args: { seat: "builder-a", episodeLabel: null },
      expected: labelRefusal,
    },
    {
      name: "an object label is refused",
      args: { seat: "builder-a", episodeLabel: { label: "ep-41" } },
      expected: labelRefusal,
    },
    {
      name: "a list label is refused",
      args: { seat: "builder-a", episodeLabel: ["ep-41"] },
      expected: labelRefusal,
    },
    {
      name: "a missing seat is refused before the label is read",
      args: { episodeLabel: "" },
      expected: refusal("missing seat"),
    },
  ]);
});
