import { expect, test } from "bun:test";
import {
  descendantsOf,
  type ProcessRow,
  processRowsOf,
  runAgentsOf,
  stillRunning,
  treeOf,
} from "./check-processes.policy.ts";

/*
 * A check ends every process it started, and only those. This protects that everything under the translator is
 * found at any depth, the agent's commands included, that a pid the system has since given to another program
 * is never taken for one of the check's own, nor what runs under the translator's pid once another program has it,
 * and that a process of the agent's program its recorder did not start, such as a server the agent started for
 * itself that other sessions share, is never taken for the run's agent.
 */

const TRANSLATOR_PID = 100;
const TABLE = [
  "    1     0 /sbin/init",
  "  100     1 seatd-pipe --agy --output-format stream-json",
  "  101   100 /bin/sh /tmp/seatd-check-x/bin/agy --print=",
  "  102   101 agy --print=",
  "  103   102 sleep 45",
  "  200     1 seatd-pipe --agy --output-format stream-json",
  "  201   200 agy --print=",
  "",
].join("\n");

test("every process under the translator is found, at any depth, and none beside it", () => {
  const rows = processRowsOf(TABLE);

  expect(descendantsOf(rows, TRANSLATOR_PID).map((row) => ({ pid: row.pid, args: row.args }))).toEqual([
    { pid: 101, args: "/bin/sh /tmp/seatd-check-x/bin/agy --print=" },
    { pid: 102, args: "agy --print=" },
    { pid: 103, args: "sleep 45" },
  ]);
});

test("a process is still the check's own only while its pid runs the same command line", () => {
  const known = descendantsOf(processRowsOf(TABLE), TRANSLATOR_PID);
  const later = processRowsOf(["  102   1 agy --print=", "  103   1 vim notes.txt"].join("\n"));

  expect(stillRunning(later, known)).toEqual([{ pid: 102, ppid: 101, args: "agy --print=" }]);
});

test("a process with no arguments shown is still read", () => {
  expect(processRowsOf("  7   2\n")).toEqual([{ pid: 7, ppid: 2, args: "" }]);
});

test("the run's agent is the agent process its recorder started; one the agent started for itself is not", () => {
  const rows = processRowsOf(
    [
      "  100     1 seatd-pipe --agy --output-format stream-json",
      "  101   100 /usr/bin/seatd-pipe --check-record --print=",
      "  102   101 /opt/agy/agy --print=",
      "  103   102 /opt/agy/agy server start",
      "  104     1 /opt/agy/agy server",
      "  105   102 sleep 45",
    ].join("\n"),
  );

  const agents = runAgentsOf(rows, {
    recorderWord: "--check-record",
    isAgent: (row: ProcessRow): boolean => row.args.startsWith("/opt/agy/agy "),
  });

  expect(agents.map((row) => row.args)).toEqual(["/opt/agy/agy --print="]);
});

test("what runs under the translator's pid is the run's only while that pid is still the translator, same parent", () => {
  const translator: ProcessRow = {
    pid: TRANSLATOR_PID,
    ppid: 1,
    args: "seatd-pipe --agy --output-format stream-json",
  };
  const reused = processRowsOf(
    ["  100     1 /usr/bin/python3 server.py", "  104   100 /usr/bin/python3 worker.py"].join("\n"),
  );

  const rows = processRowsOf(TABLE);

  expect(treeOf(rows, translator)).toEqual([translator, ...descendantsOf(rows, TRANSLATOR_PID)]);
  const anotherCheck = processRowsOf(
    ["  100   900 seatd-pipe --agy --output-format stream-json", "  101   100 agy --print="].join("\n"),
  );

  expect(treeOf(reused, translator)).toEqual([]);
  expect(treeOf(anotherCheck, translator)).toEqual([]);
});
