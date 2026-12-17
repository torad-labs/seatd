import { ownBuildIdentity } from "@seatd/protocol/build-identity";
import { BRIDGE_VERSION } from "../acp/acp-client-info.policy.ts";
import { parseJsonRecordLine } from "../acp/acp-json.policy.ts";
import { appendFileTextSync } from "../adapters/host-files/append-file.adapter.ts";
import {
  fileIdentitySync,
  folderNamesSync,
  linkTargetSync,
  readTextSync,
  realPathSync,
} from "../adapters/host-files/check-files.adapter.ts";
import { replacePrivateFileSync } from "../adapters/host-files/replace-file.adapter.ts";
import { fileMarkJson, fileMarkOf, readRecordLine, recordLineOf } from "./check-record.policy.ts";
import type { BuildMark, CheckRecord, FileMark } from "./check-record.types.ts";
import type { ErrorsLog, RunningPipe } from "./check-status.policy.ts";

/*
 * What a check reads of the host it runs on: this build, the agent's file on PATH, the records kept under the seatd
 * root, and, where the system shows it (Linux's /proc), which file each running `seatd-pipe` runs.
 */

const COMPILED_MODULE_ROOT = "/$bunfs/";
const RECORDS_FOLDER = "agent-checks";
const PROC = "/proc";
const PIPE_NAME = "seatd-pipe";
const MULTICALL_NAME = "seatd";
const MULTICALL_APPLET = "pipe";

/** The commit scripts/build.ts compiled this program from, as its build identity names it; absent from source. */
function commitOf(): string | undefined {
  const build = ownBuildIdentity(Bun.version);
  if (build.kind === "source" || build.commit === null) {
    return undefined;
  }
  return build.commit;
}

/** This build: its version, its commit, and, compiled, the file it runs from. */
function thisBuild(): BuildMark {
  let file: FileMark | undefined;
  if (import.meta.dir.startsWith(COMPILED_MODULE_ROOT)) {
    file = fileIdentitySync(process.execPath);
  }
  return { version: BRIDGE_VERSION, commit: commitOf(), file };
}

/** The agent's file as the translator would find it on `path`. */
function agentFileOn(agent: string, path: string | undefined): FileMark | undefined {
  const found = Bun.which(agent, Object.fromEntries([["PATH", path ?? ""]]));
  if (found === null) {
    return undefined;
  }
  return fileIdentitySync(found);
}

function recordsFileOf(root: string, harness: string): string {
  return `${root}/${RECORDS_FOLDER}/${harness}.jsonl`;
}

function readRecords(root: string, harness: string): readonly CheckRecord[] {
  const text = readTextSync(recordsFileOf(root, harness)) ?? "";
  const records: CheckRecord[] = [];
  for (const line of text.split("\n")) {
    const raw = parseJsonRecordLine(line);
    if (raw !== undefined) {
      const record = readRecordLine(raw);
      if (record !== undefined) {
        records.push(record);
      }
    }
  }
  return records;
}

function appendRecord(root: string, record: CheckRecord): string {
  const file = recordsFileOf(root, record.harness);
  appendFileTextSync(file, recordLineOf(record));
  return file;
}

/** Where a check started by a session (`--trigger agentChange`) appends its output, and its errors. */
function triggerLogsOf(root: string, harness: string): { readonly output: string; readonly errors: string } {
  const logs = `${root}/${RECORDS_FOLDER}/${harness}-agentChange`;
  return { output: `${logs}.log`, errors: `${logs}-errors.log` };
}

/** The errors log of a check a session started and when it last changed, when it holds anything. */
function triggerErrorsIn(root: string, harness: string): ErrorsLog | undefined {
  const { errors } = triggerLogsOf(root, harness);
  const found = fileIdentitySync(errors);
  if (found === undefined || found.size === 0) {
    return undefined;
  }
  return { file: errors, changedMs: found.mtimeMs };
}

function attemptFileOf(root: string, harness: string): string {
  return `${root}/${RECORDS_FOLDER}/${harness}.attempt`;
}

/** The agent file a triggered check was last started for, so a second session start does not start another. */
function readAttempt(root: string, harness: string): FileMark | undefined {
  return fileMarkOf(parseJsonRecordLine(readTextSync(attemptFileOf(root, harness)) ?? ""));
}

function writeAttempt(root: string, input: { readonly harness: string; readonly agentFile: FileMark }): void {
  replacePrivateFileSync(
    attemptFileOf(root, input.harness),
    `${JSON.stringify(fileMarkJson(input.agentFile))}\n`,
  );
}

function isPipeCommand(cmdline: string): boolean {
  const [program, applet] = cmdline.split("\0");
  const name = program?.slice(program.lastIndexOf("/") + 1);
  return name === PIPE_NAME || (name === MULTICALL_NAME && applet === MULTICALL_APPLET);
}

/** The real path of the file this build runs from, compiled; undefined from source. */
function installedPath(build: BuildMark): string | undefined {
  if (build.file === undefined) {
    return undefined;
  }
  return realPathSync(build.file.path);
}

/** Every other running `seatd-pipe` and the path of the file it runs, or undefined where the system shows none. */
function runningPipes(): readonly RunningPipe[] | undefined {
  if (linkTargetSync(`${PROC}/self/exe`) === undefined) {
    return undefined;
  }
  const pipes: RunningPipe[] = [];
  for (const name of folderNamesSync(PROC) ?? []) {
    const pid = Number(name);
    const cmdline = readTextSync(`${PROC}/${name}/cmdline`);
    if (Number.isSafeInteger(pid) && pid !== process.pid && cmdline !== undefined && isPipeCommand(cmdline)) {
      pipes.push({ pid, exe: linkTargetSync(`${PROC}/${name}/exe`) });
    }
  }
  return pipes;
}

export {
  agentFileOn,
  appendRecord,
  installedPath,
  readAttempt,
  readRecords,
  recordsFileOf,
  runningPipes,
  thisBuild,
  triggerErrorsIn,
  triggerLogsOf,
  writeAttempt,
};
