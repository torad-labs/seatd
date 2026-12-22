import type { DoctorCheck } from "./doctor.policy.ts";

/*
 * `seatd doctor`'s agent lines, as the installed `seatd-pipe` says them (`seatd-pipe --check --status --json`): for
 * each agent check, whether the agent as installed passed on that build, failed, or was never checked on it; and
 * whether running pipe sessions run the installed build; and what is wrong with the check data, when anything is.
 * The pipe owns what is known of an agent; doctor only shows it. An answer doctor cannot read is said as such, never taken for a pass.
 */

const LINE_NAMES: readonly AgentCheckName[] = ["agent-check", "pipe-builds", "check-data"];
const STATUSES: readonly AgentCheckStatus[] = ["ok", "warn"];
const STATUS_HINT = "run `seatd-pipe --check --status` for what each agent check found";
const UNREAD_HINT = "install seatd-pipe from the same release as seatd, so the two read the same records";
/** What a `seatd-pipe` that has agent checks lists in its usage. */
const STATUS_USAGE = "seatd-pipe --check --status";
/** What one that can run a workflow's sessions lists. */
const MANAGED_USAGE = "--managed-v2";

type AgentCheckName = "agent-check" | "pipe-builds" | "check-data";
type AgentCheckStatus = "ok" | "warn";

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function lineOf(raw: unknown): DoctorCheck | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const name = LINE_NAMES.find((known) => known === raw.name);
  const status = STATUSES.find((known) => known === raw.status);
  const { detail, remediation } = raw;
  if (name === undefined || status === undefined) {
    return undefined;
  }
  if (typeof detail !== "string") {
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
      name: "agent-check",
      status: "warn",
      detail: `${pipe} did not say what its agent checks found: ${reason}`,
      remediation: UNREAD_HINT,
    },
  ];
}

/** Whether a `seatd-pipe`'s usage (`--help`) offers the agent checks' status. */
function isStatusOffered(usage: string): boolean {
  return usage.includes(STATUS_USAGE);
}

/** The one line for a `seatd-pipe` from before agent checks, which is never asked for them. */
function predatesChecks(pipe: string): readonly DoctorCheck[] {
  return [
    {
      name: "agent-check",
      status: "warn",
      detail: `${pipe} predates agent checks, so what its agents were checked for is unknown`,
      remediation: UNREAD_HINT,
    },
  ];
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
function agentLinesOf(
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
  if (!(isRecord(parsed) && Array.isArray(parsed.checks))) {
    return unread(pipe, "its answer names no checks");
  }
  const raw: readonly unknown[] = parsed.checks;
  if (raw.length === 0) {
    return unread(pipe, "its answer names no checks");
  }
  const lines = raw.map(lineOf);
  if (lines.some((line) => line === undefined)) {
    return unread(pipe, "a line of its answer is not one doctor knows");
  }
  return lines.filter((line): line is DoctorCheck => line !== undefined);
}

export type { AgentCheckName };
export { agentLinesOf, isStatusOffered, managedSessionLines, predatesChecks };
