import { describe, expect, test } from "bun:test";
import { helloCapabilities } from "./capabilities.ts";
import { encodeFrame } from "./frame-codec.ts";
import { MAX_FRAME_BYTES } from "./limits.ts";
import {
  MAX_SEAT_TAG_KEY_LENGTH,
  MAX_SEAT_TAG_VALUE_LENGTH,
  MAX_SEAT_TAGS,
  MAX_SEAT_TAGS_BYTES,
  parseSeatClassification,
  parseSeatTagEntries,
  parseSeatTagEntry,
  parseSeatTags,
  readSeatClassificationFields,
  SEAT_CLASSIFICATION_CAPABILITY,
  seatTagsByteLength,
  writeSeatClassificationFields,
} from "./seat-classification.ts";
import { parsePipeSpawn, pipeSpawnArgumentsOf } from "./verb-pipe-seat.ts";
import { readListResult } from "./verb-results-roster.ts";
import { readStatusResult } from "./verb-results-status.ts";
import { readSeatInfoResult } from "./verb-seat-info.ts";
import { VERB_CAPABILITIES } from "./verbs.ts";
import { parseSpawn } from "./verbs-spawn-labels.ts";

const FULL_STATUS = {
  seat: "worker-a",
  process: { pid: 100, hasExited: false, exitCode: null, signal: null },
  processSource: "process",
  screen: null,
  screenSource: "none",
  episode: null,
  episodeSource: "none",
  declaration: null,
  declarationSource: "none",
  lastAssistant: { text: "No status available for worker-a.", source: "none" },
};

const FULL_SEAT_INFO = {
  seat: "worker-a",
  state: "live",
  pid: 100,
  exitCode: null,
  signal: null,
  viewers: 0,
  foreground: null,
  remainsOnExit: false,
  outputLog: null,
};

/** 64 live default seats + 64 exited = 128; at ceiling `SEATD_MAX_SEATS=256` + 64 exited = 320. */
const CEILING_SEATS_WITH_EXITS = 320;
const EMOJI_FIT_COUNT = 35;
const EMOJI_AT_CAP_COUNT = 62;
const ESCAPE_FIT_COUNT = 120;
const ESCAPE_OVER_COUNT = 125;
const SAMPLE_PID = 10_000;

describe("seat-classification capability", () => {
  test("is advertised in VERB_CAPABILITIES and helloCapabilities", () => {
    expect(VERB_CAPABILITIES).toContain(SEAT_CLASSIFICATION_CAPABILITY);
    expect(helloCapabilities(VERB_CAPABILITIES)).toContain(SEAT_CLASSIFICATION_CAPABILITY);
  });
});

describe("tag validation", () => {
  test("accepts bounded keys, values containing '=', unicode code points, and __proto__ safely", () => {
    expect(parseSeatTagEntry("url=https://example.test?a=1")).toEqual({
      ok: true,
      value: ["url", "https://example.test?a=1"],
    });
    const maxKey = "k".repeat(MAX_SEAT_TAG_KEY_LENGTH);
    const emojiValue = "😀".repeat(EMOJI_FIT_COUNT);
    const parsed = parseSeatTagEntries([`${maxKey}=${emojiValue}`, "run=1", "run=2", "__proto__=safe"]);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    expect(Object.getPrototypeOf(parsed.value)).toBe(Object.prototype);
    expect(Object.entries(parsed.value)).toEqual([
      [maxKey, emojiValue],
      ["run", "2"],
      ["__proto__", "safe"],
    ]);
    expect(seatTagsByteLength(parsed.value)).toBeLessThanOrEqual(MAX_SEAT_TAGS_BYTES);
  });

  test("enforces count limit while allowing duplicate key overrides at the cap", () => {
    const atCap = Array.from({ length: MAX_SEAT_TAGS }, (_, index) => `k${index}=v`);
    expect(parseSeatTagEntries(atCap).ok).toBe(true);
    expect(parseSeatTagEntries([...atCap, "k0=updated"]).ok).toBe(true);
    expect(parseSeatTagEntries([...atCap, "overflow=v"]).ok).toBe(false);
    const mapAtCap = Object.fromEntries(
      Array.from({ length: MAX_SEAT_TAGS }, (_, index) => [`k${index}`, "v"]),
    );
    expect(parseSeatTags(mapAtCap).ok).toBe(true);
    expect(parseSeatTags({ ...mapAtCap, overflow: "v" }).ok).toBe(false);
  });

  test.each([
    ["missing equals", "run123"],
    ["empty key", "=value"],
    ["empty value", "run="],
    ["key with space", "bad key=value"],
    ["key too long", `${"k".repeat(MAX_SEAT_TAG_KEY_LENGTH + 1)}=v`],
    ["value too long", `k=${"v".repeat(MAX_SEAT_TAG_VALUE_LENGTH + 1)}`],
    ["control character in value", "k=line1\nline2"],
    ["NUL in value", "k=a\u0000b"],
    ["lone surrogate in value", "k=\ud800"],
  ])("refuses %s", (_label, entry) => {
    expect(parseSeatTagEntry(entry).ok).toBe(false);
  });
});

describe("tag serialized byte cap", () => {
  test("enforces serialized UTF-8 byte cap including 4-byte UTF-8 and JSON escaping", () => {
    const fittingEscapes = `${"\\".repeat(ESCAPE_FIT_COUNT)}`;
    expect(parseSeatTagEntries([`k=${fittingEscapes}`]).ok).toBe(true);
    const overflowingEscapes = `${"\\".repeat(ESCAPE_OVER_COUNT)}`;
    expect(parseSeatTagEntries([`k=${overflowingEscapes}`]).ok).toBe(false);
    expect(parseSeatTags({ k: overflowingEscapes }).ok).toBe(false);

    const fourByteOverflow = "😀".repeat(MAX_SEAT_TAG_VALUE_LENGTH);
    expect(parseSeatTagEntries([`k=${fourByteOverflow}`]).ok).toBe(false);
    expect(parseSeatTagEntries([`k=${fourByteOverflow}`, "k=ok"]).ok).toBe(true);
    expect(parseSeatTags({ k: fourByteOverflow }).ok).toBe(false);

    const maxTags = { k: "😀".repeat(EMOJI_AT_CAP_COUNT) };
    expect(parseSeatTags(maxTags).ok).toBe(true);
    expect(seatTagsByteLength(maxTags)).toBeLessThanOrEqual(MAX_SEAT_TAGS_BYTES);
    const seats = Array.from({ length: CEILING_SEATS_WITH_EXITS }, (_, index) => ({
      seat: `worker-${index}`,
      pid: SAMPLE_PID + index,
      exited: false,
      workDir: "/srv/seatd/projects/example",
      group: "campaign-nightly",
      activity: "working",
      requester: "seat:lead",
      id: `seat_${index + 1}`,
      kind: "worker",
      ephemeral: true,
      tags: maxTags,
    }));
    const encoded = encodeFrame({ ok: true, result: { seats } });
    if (!encoded.ok) {
      throw new Error(`expected 320-row roster to fit in frame, got ${encoded.error.byteLength} bytes`);
    }
    expect(encoded.value.byteLength).toBeLessThanOrEqual(MAX_FRAME_BYTES);
  });
});

describe("spawn and pipeSpawn classification parsing", () => {
  test("round-trips kind, ephemeral, and tags on spawn and pipeSpawn", () => {
    const tags = { run: "r-42", "task/role": "reviewer" };
    const spawnParsed = parseSpawn({
      seat: "w1",
      provider: "/bin/sh",
      kind: "worker",
      ephemeral: true,
      tags,
    });
    expect(spawnParsed).toMatchObject({ ok: true, value: { kind: "worker", isEphemeral: true, tags } });

    const args = pipeSpawnArgumentsOf({
      seat: "w1",
      provider: "/bin/sh",
      workDir: "/tmp",
      extraArgs: [],
      adopt: undefined,
      hostSession: undefined,
      kind: "worker",
      isEphemeral: true,
      tags,
    });
    expect(args).toMatchObject({ kind: "worker", ephemeral: true, tags });
    expect(parsePipeSpawn(args)).toMatchObject({
      ok: true,
      value: { kind: "worker", isEphemeral: true, tags },
    });
  });

  test("omits unset classification fields and refuses invalid types or values", () => {
    const plain = pipeSpawnArgumentsOf({
      seat: "i1",
      provider: "/bin/sh",
      workDir: "/tmp",
      extraArgs: [],
      adopt: undefined,
      hostSession: undefined,
    });
    expect(plain).not.toHaveProperty("kind");
    expect(plain).not.toHaveProperty("ephemeral");
    expect(plain).not.toHaveProperty("tags");
    expect(parseSeatClassification({ kind: "batch" }).ok).toBe(false);
    expect(parseSeatClassification({ ephemeral: "yes" }).ok).toBe(false);
    expect(parseSeatClassification({ tags: ["a=b"] }).ok).toBe(false);
    expect(parseSeatClassification({ tags: { a: 1 } }).ok).toBe(false);
  });
});

describe("read/write helpers on list, status, and seatInfo", () => {
  test("writes defaults when omitted and reads forward-compatible values", () => {
    expect(writeSeatClassificationFields({})).toEqual({ kind: "interactive", ephemeral: false, tags: {} });
    expect(readSeatClassificationFields({ kind: "future-kind", ephemeral: true, tags: { a: "1" } })).toEqual({
      ok: true,
      value: { kind: "unknown", isEphemeral: true, tags: { a: "1" } },
    });
    expect(readSeatClassificationFields({ kind: 7 }).ok).toBe(false);
    expect(readSeatClassificationFields({ ephemeral: 1 }).ok).toBe(false);
    expect(readSeatClassificationFields({ tags: { a: "" } }).ok).toBe(false);
  });

  test("surfaces classification on list, status, and seatInfo while leaving older replies intact", () => {
    const fields = { kind: "worker", ephemeral: true, tags: { run: "r-7" } };
    const listed = readListResult({
      seats: [{ seat: "worker-a", pid: 100, exited: false, ...fields }],
    });
    expect(listed).toMatchObject({
      ok: true,
      value: { seats: [{ seat: "worker-a", kind: "worker", isEphemeral: true, tags: { run: "r-7" } }] },
    });
    const status = readStatusResult({ ...FULL_STATUS, ...fields });
    expect(status).toMatchObject({
      ok: true,
      value: { kind: "worker", isEphemeral: true, tags: { run: "r-7" } },
    });
    const seatInfo = readSeatInfoResult({ ...FULL_SEAT_INFO, ...fields });
    expect(seatInfo).toMatchObject({
      ok: true,
      value: { kind: "worker", isEphemeral: true, tags: { run: "r-7" } },
    });
    const olderStatus = readStatusResult(FULL_STATUS);
    expect(olderStatus.ok && "kind" in olderStatus.value).toBe(false);
  });
});
