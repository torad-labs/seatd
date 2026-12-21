import type { Delivery, ExactProcess } from "@seatd/host/process-signals.port";
import type { SelfCommand } from "@seatd/pipe-plan/local-plan";
import { expandHomePath } from "@seatd/pipe-plan/model-switch";
import { parseJsonRecordLine, recordField, stringField, wireObject } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import { appendFileTextSync } from "../adapters/host-files/append-file.adapter.ts";
import {
  makeFolderSync,
  realPathSync,
  writeExecutableSync,
  writeOwnTextSync,
} from "../adapters/host-files/check-files.adapter.ts";
import { hostSignals } from "../composition/platform.ts";
import type { AgentCheck } from "./check-data.types.ts";
import { type CheckEnv, variableOf } from "./check-env.policy.ts";
import { followWitness, WITNESS_FILE } from "./check-interaction.adapter.ts";
import { KEPT_TIMELINE_FILE } from "./check-kept.policy.ts";
import {
  CHECK_RUN_VARIABLE,
  RECORDER_SHIM,
  type RunFolders,
  translatorArgvOf,
  translatorEnvOf,
} from "./check-launch.policy.ts";
import { watchProcesses } from "./check-processes.adapter.ts";
import type { ProcessRow } from "./check-processes.policy.ts";
import { REAL_AGENT_VARIABLE, RECORD_FILE_VARIABLE, RECORDER_SOURCE } from "./check-recorder.adapter.ts";
import { scrubbedRecord, scrubbedText } from "./check-scrub.policy.ts";
import type { CheckSession } from "./check-session.port.ts";
import type { EndedNow } from "./check-table.adapter.ts";
import { type Tail, tailFile } from "./check-tail.adapter.ts";
import type { Observation } from "./check-timeline.types.ts";
import { CHECK_WORKSPACE_MARK, CHECK_WORKSPACE_MARK_TEXT } from "./check-workspace.policy.ts";

/*
 * A translator from this build, started as Desktop starts it, with the real agent recorded behind it. Desktop's side
 * is read from the translator's stdout; the agent's side from the recorder's wire record; what the agent read, from
 * its transcript once the conversation's id is known. Every line goes on one timeline, which is also appended to
 * the run's `timeline.jsonl`. Requests the translator makes of Desktop (a tool permission, an MCP message) are
 * answered as Desktop answers them in bypass mode. Closing ends the translator, then everything seen under it. The
 * agent can be ended as a person's kill ends it, through the recorder that started it: the life the recorder's pid
 * named when its line was read, and no other process.
 */

const POLL_MS = 200;
const CLOSE_GRACE_MS = 3000;
/** What ending the agent answers when no recorder of it was seen to name its pid. */
const NO_RECORDER = "not sent: no recorder of the agent was seen";

interface SessionStart {
  readonly self: SelfCommand;
  readonly check: AgentCheck;
  readonly folder: string;
  readonly env: CheckEnv;
  readonly realAgent: string;
}

interface RunningSession extends CheckSession {
  readonly exited: Promise<number>;
  /** The agent's conversation id, once the agent opened one. */
  conversation(): string | undefined;
  /** What the agent said its version is when the translator opened it. */
  agentVersion(): string | undefined;
  /** Ends everything the run started; answers what is still running after. */
  close(): Promise<readonly ProcessRow[]>;
  /** Ends every process of the run at once, without waiting on the event loop; answers what it left. */
  endNow(): EndedNow;
  /** The mark every process of the run carries in its environment, as `NAME=value`. */
  readonly mark: string;
}

interface Timeline {
  readonly seen: Observation[];
  readonly listeners: Set<() => void>;
  observe(observation: Observation): void;
  conversation(): string | undefined;
  agentVersion(): string | undefined;
}

function timelineIn(file: string): Timeline {
  const seen: Observation[] = [];
  const listeners = new Set<() => void>();
  let conversation: string | undefined;
  let version: string | undefined;
  /** The ids of the run's own `session/new` requests, whose answer names the conversation the run created. */
  const newRequests = new Set<string>();
  return {
    seen,
    listeners,
    observe: (observed: Observation): void => {
      const observation: Observation = { ...observed, record: scrubbedRecord(observed.record) };
      const { record } = observation;
      seen.push(observation);
      appendFileTextSync(file, `${JSON.stringify(observation)}\n`);
      const requestId = JSON.stringify(record.id ?? null);
      if (observation.source === "toAgent" && record.method === "session/new") {
        newRequests.add(requestId);
      }
      const result = recordField(record, "result");
      if (observation.source === "fromAgent" && newRequests.has(requestId)) {
        conversation ??= stringField(result, "sessionId");
      }
      version ??= stringField(recordField(result, "agentInfo"), "version");
      for (const listener of listeners) {
        listener();
      }
    },
    conversation: () => conversation,
    agentVersion: () => version,
  };
}

async function eachLine(stream: ReadableStream<Uint8Array>, onLine: (line: string) => void): Promise<void> {
  const decoder = new TextDecoder();
  let pending = "";
  for await (const chunk of stream) {
    pending += decoder.decode(chunk, { stream: true });
    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    lines.forEach(onLine);
  }
}

/** Desktop's answer to a request the translator makes of it, as Desktop gives it in bypass mode. */
function desktopAnswerOf(record: JsonRecord): JsonRecord {
  const request = recordField(record, "request");
  let response: JsonRecord = {};
  if (stringField(request, "subtype") === "can_use_tool") {
    response = { behavior: "allow", updatedInput: recordField(request, "input") ?? {} };
  }
  return {
    type: "control_response",
    response: { subtype: "success", ...wireObject([["request_id", record.request_id ?? null]]), response },
  };
}

function prepareFolders(start: SessionStart): RunFolders {
  const folders: RunFolders = {
    bin: `${start.folder}/bin`,
    work: `${start.folder}/work`,
    config: `${start.folder}/config`,
    wire: `${start.folder}/wire.jsonl`,
    witness: `${start.folder}/${WITNESS_FILE}`,
  };
  for (const place of [folders.bin, folders.work, folders.config]) {
    makeFolderSync(place);
  }
  writeExecutableSync(`${folders.bin}/${start.check.agent}`, RECORDER_SHIM);
  writeOwnTextSync(`${folders.work}/${CHECK_WORKSPACE_MARK}`, CHECK_WORKSPACE_MARK_TEXT);
  return folders;
}

function spawnTranslator(
  start: SessionStart,
  input: { readonly folders: RunFolders; readonly runMark: string },
): Bun.Subprocess<"pipe", "pipe", "pipe"> {
  const { folders } = input;
  return Bun.spawn([...translatorArgvOf(start.self, start.check)], {
    cwd: folders.work,
    env: translatorEnvOf(start.env, {
      folders,
      runMark: input.runMark,
      self: start.self,
      realAgent: start.realAgent,
      recordFileVariable: RECORD_FILE_VARIABLE,
      realAgentVariable: REAL_AGENT_VARIABLE,
    }),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
}

/**
 * Follows the agent's side: the wire record, then the transcript once the conversation is known. Each recorder that
 * starts an agent names its pid (`onRecorder`).
 */
function followAgent(
  start: SessionStart,
  input: { folders: RunFolders; timeline: Timeline; onRecorder(pid: number): void },
): Tail {
  const { timeline } = input;
  const wire = tailFile(input.folders.wire, (line) => {
    const entry = parseJsonRecordLine(line);
    if (entry?.source === RECORDER_SOURCE && typeof entry.pid === "number") {
      input.onRecorder(entry.pid);
      return;
    }
    const record = parseJsonRecordLine(stringField(entry, "line") ?? "");
    const source = stringField(entry, "source");
    const at = entry?.at;
    if (record !== undefined && (source === "toAgent" || source === "fromAgent") && typeof at === "number") {
      timeline.observe({ source, record, at });
    }
  });
  const witness = followWitness(input.folders.witness, timeline.observe);
  let transcript: Tail | undefined;
  const poll = async (): Promise<void> => {
    await wire.poll();
    await witness.poll();
    const conversation = timeline.conversation();
    if (transcript === undefined && conversation !== undefined) {
      const path = expandHomePath(
        start.check.transcript.replace("{session}", conversation),
        variableOf(start.env, "HOME") ?? "",
      );
      transcript = tailFile(path, (line) => {
        const record = parseJsonRecordLine(line);
        if (record !== undefined) {
          timeline.observe({ source: "transcript", record, at: Date.now() });
        }
      });
    }
    await transcript?.poll();
  };
  return { poll };
}

/** The recorder of the agent running now, by the life its pid named when its line was read, and its agent's end. */
function recorderOf(): { note(pid: number): void; endAgent(): Delivery | typeof NO_RECORDER } {
  let recorder: ExactProcess | undefined;
  return {
    note: (pid: number): void => {
      const life = hostSignals().lifeOf(pid);
      recorder = undefined;
      if (life.kind === "known") {
        recorder = life.value;
      }
    },
    endAgent: (): Delivery | typeof NO_RECORDER => {
      if (recorder === undefined) {
        return NO_RECORDER;
      }
      return hostSignals().signal(recorder, "SIGTERM");
    },
  };
}

function report(error: unknown): void {
  process.stderr.write(`seatd-pipe --check: ${String(error)}\n`);
}

function startSession(start: SessionStart): RunningSession {
  const folders = prepareFolders(start);
  const timeline = timelineIn(`${start.folder}/${KEPT_TIMELINE_FILE}`);
  const runMark = crypto.randomUUID();
  const child = spawnTranslator(start, { folders, runMark });
  const stderrKept = new Response(child.stderr).text().then((text) => {
    appendFileTextSync(`${start.folder}/translator-stderr.log`, scrubbedText(text));
  }, report);
  const write = (record: JsonRecord): void => {
    timeline.observe({ source: "desktopIn", record, at: Date.now() });
    child.stdin.write(`${JSON.stringify(record)}\n`);
    child.stdin.flush();
  };
  const reading = eachLine(child.stdout, (line) => {
    const record = parseJsonRecordLine(line);
    if (record !== undefined) {
      timeline.observe({ source: "desktopOut", record, at: Date.now() });
    }
    if (record?.type === "control_request") {
      write(desktopAnswerOf(record));
    }
  });
  const recorder = recorderOf();
  const agent = followAgent(start, { folders, timeline, onRecorder: recorder.note });
  const timer = setInterval(() => {
    agent.poll().then(() => undefined, report);
  }, POLL_MS);
  const mark = `${CHECK_RUN_VARIABLE}=${runMark}`;
  const processes = watchProcesses(child, {
    mark,
    agent: realPathSync(start.realAgent) ?? start.realAgent,
  });
  const close = async (): Promise<readonly ProcessRow[]> => {
    clearInterval(timer);
    await Promise.resolve(child.stdin.end());
    await Promise.race([child.exited, Bun.sleep(CLOSE_GRACE_MS)]);
    const left = await processes.endAll(child.exited);
    await Promise.all([reading.then(() => undefined, report), stderrKept, agent.poll()]);
    return left;
  };
  return {
    exited: child.exited,
    timeline: () => timeline.seen,
    write,
    watch: (listener: () => void): (() => void) => {
      timeline.listeners.add(listener);
      return (): void => {
        timeline.listeners.delete(listener);
      };
    },
    now: () => Date.now(),
    endAgent: recorder.endAgent,
    conversation: timeline.conversation,
    agentVersion: timeline.agentVersion,
    close,
    endNow: processes.endNow,
    mark,
  };
}

export type { RunningSession, SessionStart };
export { startSession };
