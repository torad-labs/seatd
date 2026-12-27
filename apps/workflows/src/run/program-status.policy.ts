import type { Cut } from "./reactions.types.ts";

type ProgramStatus =
  | { readonly status: "running" | "closed" }
  | { readonly status: "ready"; readonly cancel: true }
  | { readonly status: "parked"; readonly owner: string; readonly reason: string; readonly resume: readonly string[]; readonly cancel: true };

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
  return { status: cut.phase === "closed" ? "closed" : "running" } as const;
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

export { idleWindow, programStatus };
