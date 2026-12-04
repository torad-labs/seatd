import { expect, test } from "bun:test";
import {
  commandGroupOf,
  type ProcessRow,
  processRowsOf,
  witnessedGroupOf,
} from "./acp-command-stop.policy.ts";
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
const SHELL_ELAPSED_SECONDS = 40;
const SHELL_ELAPSED_MS = 40_000;
const CHILD_OF_SHELL_PID = 301;
const SHARED_GROUP_PID = 500;
const NOW_MS = 1_000_000_000;
const TEN_MINUTES_MS = 600_000;
const FIVE_SECONDS_MS = 5000;
const HEREDOC = "cat <<EOF\nline one\nEOF";

const PS_TEXT = [
  "  100     1   100 1-02:03:04 S    seatd-pipe --acp",
  "  200   100   200    01:00:00 S    agy acp",
  "  300   200   300       00:40 S    bash -c sleep 241; echo after",
  "  301   300   300       00:40 S    sleep 241",
  "  400     1   400       00:40 S    bash -c sleep 241; echo after",
  "  500   200   200       00:05 S    bash -c bun test",
  "  600   200   600       10:00 S    bash -c cat <<EOF?line one?EOF",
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
    elapsedSeconds: SHELL_ELAPSED_SECONDS,
    isEnded: false,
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
  const twice = processRowsOf(`${PS_TEXT}\n  700   200   700 00:40 S    bash -c sleep 241; echo after`);
  expect(commandGroupOf(twice, PIPE_PID, "sleep 241; echo after")).toEqual({ kind: "ambiguous" });
});

test("a witnessed launch is signalled by its recorded process, whatever its command line has become", () => {
  // The shell replaced itself with `exec`, and a neighbour runs the very same command.
  const rows = processRowsOf(
    [
      "  100     1   100 01:00:00 S    seatd-pipe --acp",
      "  200   100   200 01:00:00 S    agy acp",
      "  300   200   300    00:40 S    sleep 598",
      "  700   200   700    00:40 S    sleep 598",
      "  500   200   200    00:40 S    sleep 598",
    ].join("\n"),
  );
  const launch = { rootPid: PIPE_PID, atMs: NOW_MS - SHELL_ELAPSED_MS, nowMs: NOW_MS };
  expect(witnessedGroupOf(rows, { ...launch, pid: SHELL_PID })).toEqual({ kind: "one", pgid: SHELL_PID });
  // A process that is gone, one outside this translator, and one sharing its parent's group are never signalled.
  expect(witnessedGroupOf(rows, { ...launch, pid: CHILD_OF_SHELL_PID })).toEqual({ kind: "none" });
  expect(witnessedGroupOf(rows, { ...launch, pid: SHELL_PID, rootPid: OTHER_ROOT_PID })).toEqual({
    kind: "none",
  });
  expect(witnessedGroupOf(rows, { ...launch, pid: SHARED_GROUP_PID })).toEqual({ kind: "none" });
});

test("a witnessed group whose processes have all exited is no longer running, unless something in it still runs", () => {
  // The shell exited and waits for agy to reap it, shown as Linux and as macOS show it.
  const launch = { rootPid: PIPE_PID, pid: SHELL_PID, atMs: NOW_MS - SHELL_ELAPSED_MS, nowMs: NOW_MS };
  const ended = [
    "  100     1   100 01:00:00 S    seatd-pipe --acp",
    "  200   100   200 01:00:00 S    agy acp",
    "  300   200   300    00:40 Z    [bash] <defunct>",
  ];
  expect(witnessedGroupOf(processRowsOf(ended.join("\n")), launch)).toEqual({ kind: "none" });
  const endedOnMacos = ended.with(2, "  300   200   300    00:40 Z    <defunct>");
  expect(witnessedGroupOf(processRowsOf(endedOnMacos.join("\n")), launch)).toEqual({ kind: "none" });
  // A command the shell left running in its group is still stopped with the group.
  const leftRunning = [...ended, "  301     1   300    00:40 S    sleep 598"];
  expect(witnessedGroupOf(processRowsOf(leftRunning.join("\n")), launch)).toEqual({
    kind: "one",
    pgid: SHELL_PID,
  });
});

test("a pid that went to a process begun after the launch was recorded is never signalled", () => {
  const rows = processRowsOf(
    ["  100     1   100 01:00:00 S    seatd-pipe --acp", "  300   100   300    00:05 S    sleep 598"].join(
      "\n",
    ),
  );
  const reused = { rootPid: PIPE_PID, pid: SHELL_PID, atMs: NOW_MS - TEN_MINUTES_MS, nowMs: NOW_MS };
  expect(witnessedGroupOf(rows, reused)).toEqual({ kind: "none" });
  expect(witnessedGroupOf(rows, { ...reused, atMs: NOW_MS - FIVE_SECONDS_MS })).toEqual({
    kind: "one",
    pgid: SHELL_PID,
  });
});

test.each([
  { separator: "\n", footer: "\nTask logs are available at: task-multiline.log" },
  { separator: "\r\n", footer: "\r\nTask logs are available at: task-multiline.log" },
  { separator: "\n", footer: "\r\nTask logs are available at: task-multiline.log" },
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

test("a footerless command keeps its final newline", () => {
  const command = "cat <<EOF\nok\nEOF\n";
  const content = `Tool is running as a background task with task id: sess/task-raw\nTask Description: ${command}`;
  expect(backgroundTaskFromText(content)?.description).toBe(command);
});

test.each([
  "Tool is running as a background task with task id: sess/task-9\nTask Description:sleep 600",
  "Tool is running as a background task with task id: sess/task-9\n\n  Task Description:\tsleep 600",
  "Tool is running as a background task with task id: sess/task-9 \r\nTask Description: sleep 600",
])("the command is read however agy spaces the label that names it (%j)", (content) => {
  expect(backgroundTaskFromText(content)).toEqual({ taskId: "sess/task-9", description: "sleep 600" });
});

test("a command that begins with blanks keeps them, so it still reads as the argv agy ran", () => {
  const content =
    "Tool is running as a background task with task id: sess/task-9\nTask Description:   sleep 9";
  expect(backgroundTaskFromText(content)?.description).toBe("  sleep 9");
});
