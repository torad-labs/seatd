import { expect, test } from "bun:test";
import { commandGroupOf, type ProcessRow, processRowsOf } from "./acp-command-stop.policy.ts";
import { backgroundTaskFromText, parseWakeupStepsFromChunk } from "./acp-wakeup.policy.ts";

/*
 * Which process group a stop signals: the one shell `agy` runs the command in, only under this process, only when that
 * shell leads its own group, matched by its exact argv so a multi-line command is found, and never when two shells
 * run the same command.
 */

const PIPE_PID = 100;
const SHELL_PID = 300;
const AGY_PID = 200;
const HEREDOC_PID = 600;
const OTHER_ROOT_PID = 999;
const HEREDOC = "cat <<EOF\nline one\nEOF";

const PS_TEXT = [
  "  100     1   100 seatd-pipe --acp",
  "  200   100   200 agy acp",
  "  300   200   300 bash -c sleep 241; echo after",
  "  301   300   300 sleep 241",
  "  400     1   400 bash -c sleep 241; echo after",
  "  500   200   200 bash -c bun test",
  "  600   200   600 bash -c cat <<EOF?line one?EOF",
].join("\n");

function withArgv(rows: readonly ProcessRow[], pid: number, argv: readonly string[]): readonly ProcessRow[] {
  return rows.map((row) => {
    if (row.pid !== pid) {
      return row;
    }
    return { ...row, argv };
  });
}

test("the shell running the command under this process is chosen, never another session's", () => {
  const rows = processRowsOf(PS_TEXT);
  expect(rows[2]).toEqual({
    pid: SHELL_PID,
    ppid: AGY_PID,
    pgid: SHELL_PID,
    args: "bash -c sleep 241; echo after",
  });
  expect(commandGroupOf(rows, PIPE_PID, "sleep 241; echo after")).toEqual({ kind: "one", pgid: SHELL_PID });
  expect(commandGroupOf(rows, OTHER_ROOT_PID, "sleep 241; echo after")).toEqual({ kind: "none" });
});

test("a multi-line command is found by its exact argv, and by ps's line when argv cannot be read", () => {
  const rows = processRowsOf(PS_TEXT);
  expect(commandGroupOf(rows, PIPE_PID, HEREDOC)).toEqual({ kind: "one", pgid: HEREDOC_PID });
  const exact = withArgv(rows, HEREDOC_PID, ["bash", "-c", HEREDOC]);
  expect(commandGroupOf(exact, PIPE_PID, HEREDOC)).toEqual({ kind: "one", pgid: HEREDOC_PID });
  expect(commandGroupOf(exact, PIPE_PID, "cat <<EOF line one EOF")).toEqual({ kind: "none" });
});

test("a shell sharing its parent's group, a command nobody runs, or two shells alike are never signalled", () => {
  const rows = processRowsOf(PS_TEXT);
  expect(commandGroupOf(rows, PIPE_PID, "bun test")).toEqual({ kind: "none" });
  expect(commandGroupOf(rows, PIPE_PID, "make")).toEqual({ kind: "none" });
  const twice = processRowsOf(`${PS_TEXT}\n  700   200   700 bash -c sleep 241; echo after`);
  expect(commandGroupOf(twice, PIPE_PID, "sleep 241; echo after")).toEqual({ kind: "ambiguous" });
});

test.each([
  { separator: "\n", footer: "\nTask logs are available at: task-multiline.log" },
  { separator: "\r\n", footer: "\r\nTask logs are available at: task-multiline.log" },
  { separator: "\n", footer: "" },
])("keeps a background command whole for Stop Task (%j)", ({ separator, footer }) => {
  const command = "sleep 592\nprintf 'done\\n'";
  const content = [
    "Tool is running as a background task with task id: sess/task-multiline",
    `Task Description: ${command}${footer}`,
  ].join(separator);
  const record = JSON.stringify({ type: "GENERIC", source: "MODEL", status: "RUNNING", content });

  expect(backgroundTaskFromText(content)).toEqual({ taskId: "sess/task-multiline", description: command });
  expect(parseWakeupStepsFromChunk(record)).toMatchObject([
    { kind: "tool_result", backgroundTaskId: "sess/task-multiline", backgroundDescription: command },
  ]);
});
