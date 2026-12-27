import type { Admission, Cut, Entry } from "./reactions.types.ts";

type ProgramStatus =
  | { readonly status: "running" | "closed" }
  | { readonly status: "ready"; readonly cancel: true }
  | {
      readonly status: "parked";
      readonly owner: string;
      readonly reason: string;
      readonly resume: readonly string[];
      readonly cancel: true;
    };

function programStatus(cut: Cut): ProgramStatus {
  if (cut.phase === "choosing" && cut.mode === "attended" && cut.choice) {
    return {
      status: "parked",
      owner: cut.choice.role,
      reason: cut.choice.decision,
      resume: cut.choice.options,
      cancel: true,
    } as const;
  }
  if (cut.phase === "waiting" && cut.mode === "service") {
    return { status: "ready", cancel: true } as const;
  }
  if (cut.phase === "closed") {
    return { status: "closed" };
  }
  return { status: "running" };
}

// Only idle time is unbounded. New work gets a fresh finite action window.
// An attached child remains subject to its independent absolute link timer.
function idleWindow(cut: Cut): Cut {
  const { status } = programStatus(cut);
  if (status === "parked" || status === "ready") {
    return { ...cut, deadline: Number.MAX_SAFE_INTEGER };
  }
  return cut;
}

function terminal(event: string): "uncertain" | "expired" | "failure" {
  if (event === "check.unknown") {
    return "uncertain";
  }
  if (event === "check.expired") {
    return "expired";
  }
  return "failure";
}

function resumeWindow(admission: Admission, before: Cut, step: Omit<Entry, "cut">): Cut {
  if (
    before.deadline === Number.MAX_SAFE_INTEGER &&
    (before.mode === "service" || before.mode === "attended") &&
    step.input.kind !== "invalidate"
  ) {
    return { ...before, deadline: step.at + admission.objective.timeoutMs };
  }
  return before;
}

export { idleWindow, programStatus, resumeWindow, terminal };
