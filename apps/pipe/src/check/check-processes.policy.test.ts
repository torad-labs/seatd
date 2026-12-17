import { expect, test } from "bun:test";
import { descendantsOf, processRowsOf, stillRunning } from "./check-processes.policy.ts";

/*
 * A check ends every process it started, and only those. This protects that everything under the translator is
 * found at any depth, the agent's commands included, and that a pid the system has since given to another program
 * is never taken for one of the check's own.
 */

const TRANSLATOR_PID = 100;
const TABLE = [
  "    1     0 /sbin/init",
  "  100     1 seatd-pipe --acp --output-format stream-json",
  "  101   100 /bin/sh /tmp/seatd-check-x/bin/agy acp",
  "  102   101 agy acp",
  "  103   102 sleep 45",
  "  200     1 seatd-pipe --acp --output-format stream-json",
  "  201   200 agy acp",
  "",
].join("\n");

test("every process under the translator is found, at any depth, and none beside it", () => {
  const rows = processRowsOf(TABLE);

  expect(descendantsOf(rows, TRANSLATOR_PID).map((row) => ({ pid: row.pid, args: row.args }))).toEqual([
    { pid: 101, args: "/bin/sh /tmp/seatd-check-x/bin/agy acp" },
    { pid: 102, args: "agy acp" },
    { pid: 103, args: "sleep 45" },
  ]);
});

test("a process is still the check's own only while its pid runs the same command line", () => {
  const known = descendantsOf(processRowsOf(TABLE), TRANSLATOR_PID);
  const later = processRowsOf(["  102   1 agy acp", "  103   1 vim notes.txt"].join("\n"));

  expect(stillRunning(later, known)).toEqual([{ pid: 102, ppid: 101, args: "agy acp" }]);
});

test("a process with no arguments shown is still read", () => {
  expect(processRowsOf("  7   2\n")).toEqual([{ pid: 7, ppid: 2, args: "" }]);
});
