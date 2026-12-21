import { describe, expect, test } from "bun:test";
import {
  isBypassSettled,
  type ModeRecord,
  modeAnswered,
  modeRequested,
  modeSaid,
  newModeRecord,
} from "./pipe-mode-record.policy.ts";

/*
 * Whether the session is settled in bypass permissions mode: the one question the start gate asks of the record
 * (`pipe-start-answers.service.ts`), since a session's `start_session` calls are applied at its own word only while
 * it is. A mode Desktop only asked for is not a mode the program took.
 */

const BYPASS = "bypassPermissions";
const ASKED = "a";

interface Row {
  readonly name: string;
  readonly launched: string;
  record(record: ModeRecord): ModeRecord;
  readonly isSettled: boolean;
}

const asked =
  (mode: string) =>
  (record: ModeRecord): ModeRecord =>
    modeRequested(record, ASKED, mode);
const answered =
  (mode: string, isAccepted: boolean) =>
  (record: ModeRecord): ModeRecord =>
    modeAnswered(modeRequested(record, ASKED, mode), ASKED, isAccepted);

const ROWS: readonly Row[] = [
  {
    name: "launched in it, with nothing asked since",
    launched: BYPASS,
    record: (record: ModeRecord): ModeRecord => record,
    isSettled: true,
  },
  {
    name: "moved into it with the program's acceptance",
    launched: "default",
    record: answered(BYPASS, true),
    isSettled: true,
  },
  {
    name: "said to be in it by the program",
    launched: "default",
    record: (record: ModeRecord): ModeRecord => modeSaid(record, BYPASS),
    isSettled: true,
  },
  { name: "only asked for", launched: "default", record: asked(BYPASS), isSettled: false },
  { name: "asked for and refused", launched: "default", record: answered(BYPASS, false), isSettled: false },
  {
    name: "launched in it and asked off it, with no answer yet",
    launched: BYPASS,
    record: asked("default"),
    isSettled: false,
  },
  {
    name: "launched in it and asked off it, refused: the restriction is still kept",
    launched: BYPASS,
    record: answered("default", false),
    isSettled: false,
  },
  {
    name: "launched in it and asked off it, accepted",
    launched: BYPASS,
    record: answered("default", true),
    isSettled: false,
  },
];

describe("a session is settled in bypass permissions mode when it was", () => {
  test.each(ROWS)("$name", (row) => {
    expect(isBypassSettled(row.record(newModeRecord(row.launched)))).toBe(row.isSettled);
  });
});
