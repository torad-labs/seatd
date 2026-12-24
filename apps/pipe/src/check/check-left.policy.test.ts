import { expect, test } from "bun:test";
import { unreadWhy } from "./check-left.policy.ts";

/*
 * What a forced end that could not read the process table says. This protects that it always says the translator
 * was ended through its own handle, names the processes it killed unconfirmed, and, when it knew nothing else of the
 * run, says so rather than naming an empty list.
 */

const UNREAD = "the process table could not be read; the translator was ended through its own handle";

test("an unread process table reports only what the last completed sample can establish", () => {
  expect(unreadWhy({ left: [], hasReading: false })).toBe(
    `${UNREAD}, and no reading of the table had finished, so whatever else of the run may still run is not known`,
  );
  expect(unreadWhy({ left: [], hasReading: true })).toBe(
    `${UNREAD}, and the last reading showed nothing else of the run running`,
  );
  const left = [
    { pid: 41, ppid: 1, args: "agy --print=" },
    { pid: 42, ppid: 41, args: "sleep 45" },
  ];

  expect(unreadWhy({ left, hasReading: true })).toBe(
    `${UNREAD}, and process(es) 41, 42, which the last reading showed running, were killed but are not confirmed ended`,
  );
});
