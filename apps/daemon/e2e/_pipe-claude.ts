/*
 * A stand-in for Claude Code as Claude Desktop runs it, for the pipe-seat e2e tests: it keeps the record Claude
 * Code keeps under its pid (`<records>/<pid>.json`), reads one JSON line at a time from its standard input, writes
 * each user message to its transcript as Claude Code does, and answers each line on its standard output. It ends
 * when its input closes.
 *
 * A message line with a uuid is handled as Claude Code 2.1.328 handles one (read in its code and in real
 * transcripts, November 21, 2026): an idle session writes `enqueue`, `dequeue` and the user record under the line's
 * uuid, and runs a turn; a working one writes `enqueue` and queues it, and at the turn's next tool step writes a
 * `queued_command` attachment and a `remove` (absorbed_mid_turn) for each message waiting; when the turn ends the next
 * waiting message starts one. A message at priority `now` runs at once in place of the running turn. A
 * `cancel_async_message` request takes a queued message back with a bare `dequeue` and answers on standard output,
 * where seatd never reads. The `enqueue` names neither the message's words nor its uuid, as Claude Code 2.1.330
 * writes a prompt's (real transcripts, November 27, 2026). While a tool runs, a message at priority `now` waits for
 * it up to 5 s and then interrupts it, as Claude Code does (a tap on November 21, 2026 ran five seconds after its
 * re-send, on the Bash's interrupt); a `background_tasks` request for the tool moves it to the background, and the
 * message runs at once.
 * It says on standard output when it begins a message, and a `/compact` runs as a command of the session's own: its
 * record is written only when it is over (`endTurn`), as Claude Code 2.1.358 does (real transcripts and output,
 * December 25, 2026). A `stop_task` request for a background task is answered as the test said when it started it.
 * The test plays Desktop's part in the turn with `{"type":"stand_in","do":...}` lines: `startTurn`, `toolStep`,
 * `endTurn`, `runTool` with the tool use's `id` and `name`, and `runTask` with the task's `id` and what it does `onStop`:
 * `stop`, `refuse`, or `exit`, which ends the session with the request unanswered. `askTool` asks leave for a tool call,
 * under the `request`, `id`, `name` and `input` the line gives, as Claude Code asks Desktop; `withdrawAsk` takes the
 * request `request` back. Each line read is said on standard output with when.
 *
 *   _pipe-claude.ts <records folder> <transcript path> <session id>
 */

const [recordsDir, transcriptPath, sessionId] = Bun.argv.slice(2);
if (recordsDir === undefined || transcriptPath === undefined || sessionId === undefined) {
  process.exit(2);
}
await Bun.write(
  `${recordsDir}/${process.pid}.json`,
  JSON.stringify({ pid: process.pid, sessionId, cwd: process.cwd(), startedAt: Date.now() }),
);

type Line = Readonly<Record<string, unknown>>;

interface Queued {
  readonly uuid: string;
  readonly text: string;
}

/** How long Claude Code lets a running tool go on before a message at priority now interrupts it. */
const NOW_WAITS_FOR_TOOL_MS = 5000;

const queue: Queued[] = [];
let isWorking = false;
let isCancelIgnored = false;
let isSilent = false;
const tools = new Set<string>();
/** Each background task, and what the session does when asked to stop it. */
const tasks = new Map<string, unknown>();
/** The command of the session's own that runs now, whose record is not written yet. */
let ownCommand: Queued | undefined;
/** A message at priority now waiting for the running tools, and the timer that interrupts them. */
let nowWaiting: { readonly message: Queued; readonly timer: Timer } | undefined;
let appending: Promise<void> = Promise.resolve();

/** Appends records to the transcript by rewriting it whole: Bun has no append write, and Bun.write makes its folder. */
const appendNow = async (records: readonly Line[]): Promise<void> => {
  const text = records
    .map((record) => `${JSON.stringify({ ...record, sessionId, timestamp: new Date().toISOString() })}\n`)
    .join("");
  const file = Bun.file(transcriptPath);
  if (!(await file.exists())) {
    await Bun.write(transcriptPath, text);
    return;
  }
  await Bun.write(transcriptPath, `${await file.text()}${text}`);
};

/** One append after another, so a timer's records never cross a line's. */
const append = (records: readonly Line[]): Promise<void> => {
  if (isSilent) {
    return appending;
  }
  appending = appending.then(() => appendNow(records));
  return appending;
};

const toolResult = (id: string, text: string): Line =>
  JSON.parse(
    `{"type":"user","uuid":"${crypto.randomUUID()}","message":{"role":"user","content":[{"tool_use_id":"${id}","type":"tool_result","content":${JSON.stringify(text)}}]}}`,
  );

const isLine = (read: unknown): read is Line =>
  typeof read === "object" && read !== null && !Array.isArray(read);

const textOf = (read: Line): string => {
  const { message } = read;
  if (isLine(message) && typeof message.content === "string") {
    return message.content;
  }
  return "";
};

const userRecord = (message: Queued): Line => ({
  type: "user",
  uuid: message.uuid,
  message: { role: "user", content: message.text },
});

const startTurn = async (message: Queued): Promise<void> => {
  isWorking = true;
  const records: Line[] = [{ type: "queue-operation", operation: "dequeue" }];
  if (message.text === "/compact") {
    ownCommand = message;
  } else {
    records.push(userRecord(message));
  }
  await append(records);
  if (!isSilent) {
    process.stdout.write(
      `{"type":"command_lifecycle","command_uuid":"${message.uuid}","state":"started","session_id":"${sessionId}"}\n`,
    );
  }
};

/** The message sent now runs once no tool runs: the tools ended, were interrupted, or went to the background. */
const runNowMessage = async (): Promise<void> => {
  const waiting = nowWaiting;
  if (waiting === undefined || tools.size > 0) {
    return;
  }
  nowWaiting = undefined;
  clearTimeout(waiting.timer);
  await startTurn(waiting.message);
};

const interruptTools = async (): Promise<void> => {
  const interrupted = [...tools];
  tools.clear();
  await append(interrupted.map((id) => toolResult(id, "[Request interrupted by user for tool use]")));
  await runNowMessage();
};

const takeMessage = async (read: Line, uuid: string): Promise<void> => {
  const message = { uuid, text: textOf(read) };
  await append([{ type: "queue-operation", operation: "enqueue" }]);
  if (isWorking && read.priority !== "now") {
    queue.push(message);
    return;
  }
  if (read.priority === "now" && tools.size > 0) {
    nowWaiting = {
      message,
      timer: setTimeout(() => {
        void interruptTools().catch((error: unknown) => {
          process.stderr.write(`pipe-claude interruptTools failed: ${String(error)}\n`);
        });
      }, NOW_WAITS_FOR_TOOL_MS),
    };
    return;
  }
  await startTurn(message);
};

const runTool = async (read: Line): Promise<void> => {
  const id = String(read.id);
  tools.add(id);
  await append([
    JSON.parse(
      `{"type":"assistant","uuid":"${crypto.randomUUID()}","message":{"role":"assistant","content":[{"type":"tool_use","id":"${id}","name":${JSON.stringify(read.name)},"input":{}}]}}`,
    ),
  ]);
};

const backgroundTask = async (read: Line, id: unknown): Promise<void> => {
  const isRunning = typeof id === "string" && tools.delete(id);
  if (isRunning) {
    await append([toolResult(id, "Command was moved to the background.")]);
  }
  process.stdout.write(
    `{"type":"control_response","response":{"subtype":"success","request_id":${JSON.stringify(read.request_id)},"response":{"backgrounded":${isRunning}}}}\n`,
  );
  await runNowMessage();
};

const toolStep = async (): Promise<void> => {
  const taken = queue.splice(0);
  await append(
    taken.flatMap((message) => [
      {
        type: "attachment",
        uuid: crypto.randomUUID(),
        // As Claude Code writes it, field names and all.
        attachment: JSON.parse(
          `{"type":"queued_command","prompt":${JSON.stringify(message.text)},"source_uuid":"${message.uuid}","commandMode":"prompt"}`,
        ),
      },
      {
        type: "queue-operation",
        operation: "remove",
        reason: "absorbed_mid_turn",
        commandUuid: message.uuid,
        content: message.text,
      },
    ]),
  );
};

const endTurn = async (): Promise<void> => {
  if (ownCommand !== undefined) {
    const command = ownCommand;
    ownCommand = undefined;
    await append([userRecord(command)]);
  }
  const next = queue.shift();
  if (next === undefined) {
    isWorking = false;
    return;
  }
  await startTurn(next);
};

const cancel = async (read: Line): Promise<void> => {
  const { request } = read;
  let uuid: unknown;
  if (isLine(request)) {
    uuid = request.message_uuid;
  }
  const index = queue.findIndex((queued) => queued.uuid === uuid);
  if (!isCancelIgnored && index >= 0) {
    queue.splice(index, 1);
    await append([{ type: "queue-operation", operation: "dequeue" }]);
  }
  // Claude Code's answer goes to its standard output, which is Desktop's; seatd never reads it.
  process.stdout.write(
    `{"type":"control_response","response":{"subtype":"success","request_id":${JSON.stringify(read.request_id)},"response":{"cancelled":${index >= 0}}}}\n`,
  );
};

const stopTask = (read: Line, task: string): void => {
  const id = JSON.stringify(read.request_id);
  const onStop = tasks.get(task);
  if (onStop === "exit") {
    process.exit(0);
  }
  if (onStop === "refuse") {
    process.stdout.write(
      `{"type":"control_response","response":{"subtype":"error","request_id":${id},"error":"Task ${task} cannot be stopped"}}\n`,
    );
    return;
  }
  process.stdout.write(
    `{"type":"system","subtype":"task_notification","task_id":"${task}","status":"stopped"}\n{"type":"control_response","response":{"subtype":"success","request_id":${id},"response":{}}}\n`,
  );
};

const control = async (read: Line): Promise<void> => {
  const { request } = read;
  if (!isLine(request)) {
    return;
  }
  if (request.subtype === "cancel_async_message") {
    await cancel(read);
  } else if (request.subtype === "background_tasks") {
    await backgroundTask(read, request.tool_use_id);
  } else if (request.subtype === "stop_task") {
    stopTask(read, String(request.task_id));
  } else if (request.subtype === "interrupt" && !isSilent) {
    await endTurn();
  }
};

const standIn = async (read: Line): Promise<void> => {
  switch (read.do) {
    case "startTurn":
      isWorking = true;
      await append([
        {
          type: "user",
          uuid: crypto.randomUUID(),
          message: { role: "user", content: "Desktop's own message" },
        },
      ]);
      return;
    case "toolStep":
      await toolStep();
      return;
    case "endTurn":
      await endTurn();
      return;
    case "runTool":
      await runTool(read);
      return;
    case "runTask":
      tasks.set(String(read.id), read.onStop);
      return;
    case "askTool":
      process.stdout.write(
        `{"type":"control_request","request_id":${JSON.stringify(read.request)},"request":{"subtype":"can_use_tool","tool_name":${JSON.stringify(read.name)},"input":${JSON.stringify(read.input)},"tool_use_id":${JSON.stringify(read.id)}}}\n`,
      );
      return;
    case "withdrawAsk":
      process.stdout.write(
        `{"type":"control_cancel_request","request_id":${JSON.stringify(read.request)}}\n`,
      );
      return;
    case "ignoreCancel":
      isCancelIgnored = true;
      return;
    case "silent":
      isSilent = true;
      return;
    default:
      return;
  }
};

/** Does what Claude Code does with the line it read, and answers it. */
const answer = async (line: string): Promise<void> => {
  const at = Date.now();
  const read: unknown = JSON.parse(line);
  if (isLine(read) && read.type === "user" && typeof read.uuid === "string") {
    await takeMessage(read, read.uuid);
  } else if (isLine(read) && read.type === "user" && "message" in read) {
    await append([{ type: "user", message: read.message }]);
  } else if (isLine(read) && read.type === "control_request") {
    await control(read);
  } else if (isLine(read) && read.type === "stand_in") {
    await standIn(read);
  }
  process.stdout.write(`${JSON.stringify({ type: "read", line, at })}\n`);
};

for await (const line of console) {
  if (line.trim().length > 0) {
    await answer(line);
  }
}
