import { describe } from "bun:test";
import { accepts, refusal, runRows } from "./_verb-result-rows.ts";
import {
  readDeclareResult,
  readRecoverResult,
  readStartResult,
  readUndeclareResult,
} from "./verb-results-lifecycle.ts";
import { readAttachAck, readSubscribeAck } from "./verb-results-streams.ts";

/** A seat token is 64 characters. */
const TOKEN_LENGTH = 64;
/** A warning that is not a string, which the reader refuses. */
const A_NON_STRING = 7;

describe("attach", () => {
  runRows(readAttachAck, [
    {
      name: "a raw attach learns the encodings it may write with",
      result: { attached: true, seat: "builder-a", writeEnc: ["latin1", "base64"] },
      expected: accepts({
        isAttached: true,
        seat: "builder-a",
        writeEncodings: ["latin1", "base64"],
      }),
    },
    {
      name: "a viewport attach also learns the canonical grid it looks through",
      result: {
        attached: true,
        seat: "builder-a",
        writeEnc: ["latin1", "base64"],
        viewport: { cols: 80, rows: 24, canonicalCols: 120, canonicalRows: 40 },
      },
      expected: accepts({
        isAttached: true,
        seat: "builder-a",
        writeEncodings: ["latin1", "base64"],
        viewport: { cols: 80, rows: 24, canonicalCols: 120, canonicalRows: 40 },
      }),
    },
    {
      name: "an older daemon that omits the canonical grid reports the asked-for one",
      result: {
        attached: true,
        seat: "builder-a",
        writeEnc: ["latin1"],
        viewport: { cols: 80, rows: 24 },
      },
      expected: accepts({
        isAttached: true,
        seat: "builder-a",
        writeEncodings: ["latin1"],
        viewport: { cols: 80, rows: 24, canonicalCols: 80, canonicalRows: 24 },
      }),
    },
    {
      name: "an encoding this build does not know is dropped rather than carried",
      result: { attached: true, seat: "builder-a", writeEnc: ["latin1", "rot13"] },
      expected: accepts({ isAttached: true, seat: "builder-a", writeEncodings: ["latin1"] }),
    },
    {
      name: "a reply that does not say it attached",
      result: { seat: "builder-a" },
      expected: refusal("reply has no attached"),
    },
  ]);
});

describe("subscribe", () => {
  runRows(readSubscribeAck, [
    {
      name: "a subscription to a seat",
      result: { subscribed: true, seat: "builder-a" },
      expected: accepts({ isSubscribed: true, seat: "builder-a" }),
    },
    {
      name: "a reply that does not say it subscribed",
      result: { seat: "builder-a" },
      expected: refusal("reply has no subscribed"),
    },
  ]);
});

describe("declare and undeclare", () => {
  runRows(readDeclareResult, [
    {
      name: "a first declaration is not an update",
      result: { seat: "builder-a", updated: false },
      expected: accepts({ seat: "builder-a", isUpdated: false }),
    },
    {
      name: "a re-declaration is an update",
      result: { seat: "builder-a", updated: true },
      expected: accepts({ seat: "builder-a", isUpdated: true }),
    },
    { name: "a reply with no seat", result: { updated: true }, expected: refusal("reply has no seat") },
    {
      name: "a reply that does not say whether it updated",
      result: { seat: "builder-a" },
      expected: refusal("reply has no updated"),
    },
    {
      name: "a reply that is not an object",
      result: "ok",
      expected: refusal("reply result is not an object"),
    },
  ]);
  runRows(readUndeclareResult, [
    {
      name: "a removed declaration",
      result: { seat: "builder-a", removed: true },
      expected: accepts({ seat: "builder-a", isRemoved: true }),
    },
    { name: "a reply with no seat", result: { removed: true }, expected: refusal("reply has no seat") },
    {
      name: "a reply that does not say whether it removed",
      result: { seat: "builder-a" },
      expected: refusal("reply has no removed"),
    },
  ]);
});

describe("start, resume and restart", () => {
  const spawned = { seat: "builder-a", pid: 4242, token: "a".repeat(TOKEN_LENGTH) };
  const started = { ...spawned, wakeSent: true, warnings: [] };
  runRows(readStartResult, [
    {
      name: "a start reads with its wake and no warnings",
      result: started,
      expected: accepts({ ...spawned, extensionFields: [], isWakeSent: true, warnings: [] }),
    },
    {
      name: "an extension's fields come after the wake and the warnings, and those two are not among them",
      result: { ...started, probeId: "p-1" },
      expected: accepts({
        ...spawned,
        extensionFields: [["probeId", "p-1"]],
        isWakeSent: true,
        warnings: [],
      }),
    },
    {
      name: "a wake that could not be written is reported as such, and the start still stands",
      result: { ...started, wakeSent: false },
      expected: accepts({ ...spawned, extensionFields: [], isWakeSent: false, warnings: [] }),
    },
    {
      name: "warnings are carried through, in order",
      result: { ...started, warnings: ["discardedSessionIdWarning", "second"] },
      expected: accepts({
        ...spawned,
        extensionFields: [],
        isWakeSent: true,
        warnings: ["discardedSessionIdWarning", "second"],
      }),
    },
    {
      name: "a warning that is not a string is a reply this build cannot read",
      result: { ...started, warnings: ["fine", A_NON_STRING] },
      expected: refusal("reply warnings holds a non-string"),
    },
    {
      name: "spawn's shape alone is not a start: the daemon always says whether it woke the seat",
      result: spawned,
      expected: refusal("reply has no wakeSent"),
    },
    {
      name: "a wake that is not a boolean is a reply this build cannot read",
      result: { ...started, wakeSent: "yes" },
      expected: refusal("reply has no wakeSent"),
    },
    {
      name: "a start with no warnings list, which the daemon always sends",
      result: { ...spawned, wakeSent: true },
      expected: refusal("reply has no warnings"),
    },
    {
      name: "warnings that are not a list",
      result: { ...started, warnings: "discardedSessionIdWarning" },
      expected: refusal("reply has no warnings"),
    },
    {
      name: "a pid that is not a number",
      result: { ...started, pid: "4242" },
      expected: refusal("reply has no pid"),
    },
    { name: "a reply with no pid", result: { seat: "builder-a" }, expected: refusal("reply has no pid") },
    {
      name: "a reply with no token",
      result: { seat: "builder-a", pid: 1 },
      expected: refusal("reply has no token"),
    },
  ]);
});

describe("recover", () => {
  runRows(readRecoverResult, [
    {
      name: "seats recovered and seats that failed are reported side by side",
      result: {
        recovered: [{ seat: "builder-a", pid: 10, wakeSent: true }],
        failed: [{ seat: "builder-b", reason: "provider untrusted" }],
      },
      expected: accepts({
        recovered: [{ seat: "builder-a", pid: 10, isWakeSent: true }],
        failed: [{ seat: "builder-b", reason: "provider untrusted" }],
      }),
    },
    {
      name: "each recovered seat says whether its wake was sent",
      result: {
        recovered: [
          { seat: "builder-a", pid: 10, wakeSent: true },
          { seat: "prompt", pid: 11, wakeSent: false },
        ],
        failed: [],
      },
      expected: accepts({
        recovered: [
          { seat: "builder-a", pid: 10, isWakeSent: true },
          { seat: "prompt", pid: 11, isWakeSent: false },
        ],
        failed: [],
      }),
    },
    {
      name: "a recovered seat whose start warned carries its warnings, beside one with none",
      result: {
        recovered: [
          { seat: "builder-a", pid: 10, wakeSent: true, warnings: ["sessionNotRecordedWarning"] },
          { seat: "builder-b", pid: 11, wakeSent: true },
        ],
        failed: [],
      },
      expected: accepts({
        recovered: [
          { seat: "builder-a", pid: 10, isWakeSent: true, warnings: ["sessionNotRecordedWarning"] },
          { seat: "builder-b", pid: 11, isWakeSent: true },
        ],
        failed: [],
      }),
    },
    {
      name: "a recovered row whose warnings are not strings",
      result: { recovered: [{ seat: "builder-a", pid: 10, wakeSent: true, warnings: [1] }], failed: [] },
      expected: refusal("reply warnings holds a non-string"),
    },
    {
      name: "a recovered row that does not say whether its wake was sent, which the daemon always does",
      result: { recovered: [{ seat: "older", pid: 12 }], failed: [] },
      expected: refusal("reply has no wakeSent"),
    },
    {
      name: "nothing to recover is two empty lists",
      result: { recovered: [], failed: [] },
      expected: accepts({ recovered: [], failed: [] }),
    },
    {
      name: "a reply with no recovered list",
      result: { failed: [] },
      expected: refusal("reply has no recovered"),
    },
    {
      name: "a reply with no failed list",
      result: { recovered: [] },
      expected: refusal("reply has no failed"),
    },
    {
      name: "a recovered row with no pid",
      result: { recovered: [{ seat: "builder-a", wakeSent: true }], failed: [] },
      expected: refusal("reply has no pid"),
    },
    {
      name: "a failed row with no reason",
      result: { recovered: [], failed: [{ seat: "builder-b" }] },
      expected: refusal("reply has no reason"),
    },
  ]);
});
