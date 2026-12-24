import { expect, test } from "bun:test";
import {
  isBypassSettled,
  modeAnswered,
  modeCarried,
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

test("requesting bypass grants nothing until the program accepts or announces it", () => {
  const start = newModeRecord("default");
  const pending = modeRequested(start, ASKED, BYPASS);
  expect(isBypassSettled(pending)).toBe(false);
  expect(isBypassSettled(modeAnswered(pending, ASKED, false))).toBe(false);
  expect(isBypassSettled(modeAnswered(pending, ASKED, true))).toBe(true);
  expect(isBypassSettled(modeSaid(start, BYPASS))).toBe(true);
});

test("asking off a launched or accepted bypass immediately withdraws authority even on refusal", () => {
  const asked = modeRequested(newModeRecord("default"), ASKED, BYPASS);
  const accepted = modeAnswered(asked, ASKED, true);
  for (const start of [newModeRecord(BYPASS), accepted]) {
    const label = `launched in ${start.launched}`;
    expect(isBypassSettled(start), label).toBe(true);
    const pending = modeRequested(start, "off", "default");
    expect(isBypassSettled(pending), label).toBe(false);
    const refused = modeAnswered(pending, "off", false);
    expect(isBypassSettled(refused), label).toBe(false);
    expect(modeCarried(refused).carried, label).toBe("default");
    expect(isBypassSettled(modeAnswered(pending, "off", true)), label).toBe(false);
  }
});
