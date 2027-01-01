import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import type { DoctorCheck } from "./doctor.policy.ts";

/*
 * `seatd doctor`'s lines about the installed `seatd-pipe`: whether running pipe sessions run the installed build, as
 * it says itself (`seatd-pipe --check --status --json`), and whether it can run a workflow's sessions. An answer
 * doctor cannot read is said as such, never taken for a pass.
 */

const LINE_NAME = "pipe-builds";
const STATUSES: readonly PipeLineStatus[] = ["ok", "warn"];
const STATUS_HINT = "run `seatd-pipe --check --status` to see it again";
const UNREAD_HINT = "install seatd-pipe from the same release as seatd";
/** What a `seatd-pipe` that says which build its sessions run lists in its usage. */
const STATUS_USAGE = "seatd-pipe --check --status";
/** What one that can run a workflow's sessions lists. */
const MANAGED_USAGE = "--managed-v2";

type PipeLineStatus = "ok" | "warn";

function lineOf(raw: unknown): DoctorCheck | undefined {
  if (!isObject(raw)) {
    return undefined;
  }
  const status = STATUSES.find((known) => known === raw.status);
  const { name, detail, remediation } = raw;
  if (name !== LINE_NAME || status === undefined || typeof detail !== "string") {
    return undefined;
  }
  let next: string | undefined;
  if (typeof remediation === "string") {
    next = remediation;
  } else if (status === "warn") {
    next = STATUS_HINT;
  }
  return { name, status, detail, remediation: next };
}

function unread(pipe: string, reason: string): readonly DoctorCheck[] {
  return [
    {
      name: LINE_NAME,
      status: "warn",
      detail: `${pipe} did not say which build its sessions run: ${reason}`,
      remediation: UNREAD_HINT,
    },
  ];
}

/** Whether a `seatd-pipe`'s usage (`--help`) offers its status. */
function isStatusOffered(usage: string): boolean {
  return usage.includes(STATUS_USAGE);
}

/** The one line for a `seatd-pipe` from before it had a status, which is never asked for it. */
function predatesStatus(pipe: string): readonly DoctorCheck[] {
  return unread(pipe, "it is from before it could say so");
}

/** One line when the usage of a `seatd-pipe` does not offer the sessions a workflow starts, and none when it does. */
function managedSessionLines(pipe: string, usage: string): readonly DoctorCheck[] {
  if (usage.includes(MANAGED_USAGE)) {
    return [];
  }
  return [
    {
      name: "workflow-sessions",
      status: "warn",
      detail: `${pipe} is from before workflow sessions, so no workflow can start an agent`,
      remediation: UNREAD_HINT,
    },
  ];
}

/** The lines in `seatd-pipe --check --status --json`'s output, or one warning saying why there are none. */
function pipeLinesOf(
  pipe: string,
  output: { readonly code: number; readonly text: string },
): readonly DoctorCheck[] {
  if (output.code !== 0) {
    return unread(pipe, `it exited ${output.code}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(output.text);
  } catch (error: unknown) {
    return unread(pipe, `its answer is not JSON (${String(error)})`);
  }
  if (!(isObject(parsed) && Array.isArray(parsed.checks) && parsed.checks.length > 0)) {
    return unread(pipe, "its answer names no checks");
  }
  const raw: readonly unknown[] = parsed.checks;
  const lines = raw.map(lineOf);
  if (lines.some((line) => line === undefined)) {
    return unread(pipe, "a line of its answer is not one doctor knows");
  }
  return lines.filter((line): line is DoctorCheck => line !== undefined);
}

export { isStatusOffered, managedSessionLines, pipeLinesOf, predatesStatus };
