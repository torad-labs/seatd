import type { FleetTask } from "@seatd/protocol/fleet";
import { isCommitArtifact } from "../cli/fleet-command.policy.ts";
import { displayArgument } from "../cli/help-examples.policy.ts";
import { toned } from "../style/paint.policy.ts";
import type { Block, Line } from "../style/rich-line.types.ts";
import { stateWord } from "../style/state-tone.policy.ts";
import { agoText, spanText } from "./age-text.policy.ts";
import { hint } from "./fleet-hint.policy.ts";
import { humanWait, INSPECT_AFTER_MS, usage } from "./fleet-usage.policy.ts";

const PRIORITIES = [
  "failed",
  "blocked",
  "replaced",
  "exited",
  "interrupted",
  "unavailable",
  "owner lost",
  "delivery issue",
  "review",
  "budget exhausted",
  "no update",
  "pending",
  "",
] as const;
type Attention = (typeof PRIORITIES)[number];

function exhausted(task: FleetTask): boolean {
  return task.tokens !== undefined && task.budgetTokens !== undefined && task.tokens >= task.budgetTokens;
}

function deliveryIssue(task: FleetTask): boolean {
  if (task.deliveryState === undefined) {
    return task.messageId !== undefined;
  }
  return !["confirmed", "queued", "actuating", "actuated"].includes(task.deliveryState);
}

function attention(task: FleetTask, hasOwner: boolean, now: number): Attention {
  const { recovery } = task;
  switch (task.state) {
    case "failed":
      return task.state;
    case "reported":
      return "review";
    case "verified":
    case "cancelled":
      return "";
    default:
      if (recovery !== undefined && recovery !== "survived" && recovery !== "reconnected") {
        return recovery;
      }
      if (!hasOwner) {
        return "owner lost";
      }
      if (task.state === "blocked" || task.state === "pending") {
        return task.state;
      }
      if (deliveryIssue(task)) {
        return "delivery issue";
      }
      if (exhausted(task)) {
        return "budget exhausted";
      }
      if (now - task.updatedAt >= INSPECT_AFTER_MS) {
        return "no update";
      }
      return "";
  }
}

function taskTone(state: FleetTask["state"], issue: Attention): "bad" | "warn" | "good" | "label" {
  if (state === "failed" || issue === "owner lost" || issue === "exited" || issue === "replaced") {
    return "bad";
  }
  if (issue !== "") {
    return "warn";
  }
  if (state === "verified" || state === "working") {
    return "good";
  }
  return "label";
}

function labelOf(task: FleetTask, issue: Attention): string {
  const label: string[] = [task.state];
  if (task.state === "verified") {
    if (task.check === undefined) {
      label.push("attested (manual or legacy)");
    } else {
      label.push("checked");
    }
  }
  if (task.recovery !== undefined) {
    label.push(`worker ${task.recovery}`);
  }
  if (issue !== "" && issue !== task.state && issue !== "budget exhausted" && issue !== task.recovery) {
    label.push(issue);
  }
  if (exhausted(task)) {
    if (task.tokens === task.budgetTokens) {
      label.push("budget exhausted");
    } else {
      label.push("over budget");
    }
  }
  return label.join(" / ");
}

function delivery(task: FleetTask): Block {
  if (task.messageId === undefined && task.deliveryState === undefined) {
    return [];
  }
  const state = task.deliveryState ?? "unknown";
  if (state === "confirmed" && task.messageId !== undefined) {
    return [["  delivery ", stateWord(state), "  ", toned("accent", task.messageId)]];
  }
  const lines: Line[] = [["  delivery ", stateWord(state)]];
  if (task.messageId !== undefined) {
    lines.push(["  ", hint(`seatd delivery-status ${displayArgument(task.messageId)}`)]);
  }
  return lines;
}

function receiptAdvice(task: FleetTask): Line {
  switch (task.deliveryState) {
    case "confirmed":
      return [toned("warn", "Delivered, not proof of completion. Check the result. Do not resend.")];
    case "queued":
    case "actuating":
      return [toned("warn", "The brief may still arrive. Do not resend.")];
    case "failed":
      return [toned("warn", "Inspect the delivery failure and check for prior work.")];
    default:
      if (task.deliveryState === undefined && task.messageId === undefined) {
        return [toned("warn", "No receipt. Check the original worker’s output for prior work.")];
      }
      return [toned("warn", "The worker may have acted. Check its output. Do not resend.")];
  }
}

function recoveryActions(task: FleetTask, attempt: string): Block {
  const lines: Line[] = [];
  if (task.recovery === "interrupted" || task.recovery === "unavailable") {
    lines.push(
      ["  Continuity unknown. Check again before assigning work."],
      ["  ", hint(`seatd fleet show ${attempt}`)],
    );
  } else if (task.recovery === "replaced") {
    lines.push(["  The new worker does not own this attempt."]);
  }
  if (task.state !== "pending") {
    lines.push(["  ", ...receiptAdvice(task)]);
  }
  return lines;
}

function reviewAction(task: FleetTask, attempt: string): Line {
  if (task.artifact !== undefined && isCommitArtifact(task.artifact)) {
    return ["  ", hint(`seatd fleet review ${attempt} --repo PATH`)];
  }
  return ["  Inspect the artifact against the criteria before verifying."];
}

function budgetAction(task: FleetTask, attempt: string): Block {
  if (exhausted(task) && task.state !== "verified") {
    return [["  ", hint(`seatd fleet approve-budget ${attempt} TOKENS`)]];
  }
  return [];
}

function actions(task: FleetTask, issue: Attention): Block {
  const attempt = `${displayArgument(task.id)} ${task.attempt}`;
  if (task.recovery !== undefined && task.recovery === issue) {
    return recoveryActions(task, attempt);
  }
  if (task.state === "pending") {
    return [];
  }
  if (task.state === "failed" || issue === "owner lost") {
    if (task.messageId !== undefined || task.deliveryState !== undefined) {
      return [["  ", ...receiptAdvice(task)]];
    }
    return [
      ["  Only after ruling out duplicate work:"],
      ...budgetAction(task, attempt),
      ["  ", hint(`seatd fleet retry ${attempt} SEAT`)],
    ];
  }
  const lines: Line[] = [...budgetAction(task, attempt)];
  if (task.state === "reported") {
    lines.push(reviewAction(task, attempt));
  } else if (issue === "delivery issue" || task.recovery !== undefined) {
    lines.push(["  ", ...receiptAdvice(task)]);
  }
  if (task.state === "blocked" || issue === "no update") {
    lines.push(["  ", hint(`seatd status ${displayArgument(task.seatId)}`)]);
  }
  return lines;
}

function evidence(task: FleetTask): Block {
  if (task.state === "verified" && task.check !== undefined) {
    return [
      ["  commit ", toned("accent", task.check.commit)],
      ["  sha256 ", toned("accent", task.check.digest)],
    ];
  }
  if (task.recovery === "reconnected") {
    if (task.deliverySeatId === undefined) {
      return [["  ", toned("dim", `pipe ${task.seatId}`)]];
    }
    return [["  ", toned("dim", `pipe ${task.deliverySeatId} → ${task.seatId}`)]];
  }
  if (task.recovery === "survived") {
    return [["  ", toned("dim", `holder kept ${task.seatId}`)]];
  }
  if (task.recovery !== undefined) {
    return [["  ", toned("dim", `original worker ${task.seatId}`)]];
  }
  return [];
}

function taskLines(
  task: FleetTask,
  options: { readonly issue: Attention; readonly now: number; readonly isArchive?: boolean },
): Block {
  const { issue, now } = options;
  const age = agoText({ at: task.updatedAt, now });
  const detail = [task.goal, `criteria ${task.criteria}`];
  if (task.parent !== undefined) {
    detail.push(`parent ${task.parent}`);
  }
  if (task.dependsOn.length > 0 && task.state !== "pending") {
    detail.push(`depends on ${task.dependsOn.join(", ")}`);
  }
  const outcome = [task.reason, task.artifact].filter((value) => value !== undefined);
  if (task.verifier !== undefined) {
    outcome.push(`by ${task.verifier}`);
  }
  let hints: Block = [];
  if (options.isArchive !== true) {
    hints = actions(task, issue);
  }
  const work = spanText({ at: 0, now: task.workingMs });
  const blocked = spanText({ at: 0, now: task.blockedMs });
  return [
    [
      toned(taskTone(task.state, issue), labelOf(task, issue)),
      "  ",
      toned("name", `${task.id}#${task.attempt}`),
      `  ${task.seat}`,
      ...outcome.map((value) => toned("accent", `  ${value}`)),
      toned("dim", `  updated ${age}`),
    ],
    ...evidence(task),
    ...pendingLines(task),
    ["  ", detail.join("  ")],
    ...delivery(task),
    ["  ", toned("dim", `${usage(task)}  ${humanWait(task.humanWaitMs)}`)],
    ["  ", toned("dim", `work ${work}  blocked ${blocked}  corrections ${task.corrections}`)],
    ...hints,
  ];
}

function pendingLines(task: FleetTask): Block {
  if (task.state !== "pending") {
    return [];
  }
  const waiting = task.pendingOn ?? task.dependsOn;
  return [
    ["  ", toned("warn", `awaiting verification: ${waiting.join(", ")}`)],
    ["  Review prerequisites: ", hint("seatd fleet list")],
  ];
}

export function taskWorklist(
  tasks: readonly FleetTask[],
  options: {
    readonly owners?: ReadonlySet<string>;
    readonly isAttention: boolean;
    readonly now: number;
    readonly isArchive?: boolean;
  },
): Block {
  const { owners, now, isAttention } = options;
  const ranked = tasks.map((task) => ({
    task,
    issue: attention(task, owners?.has(task.seatId) ?? true, now),
  }));
  ranked.sort((a, b) => PRIORITIES.indexOf(a.issue) - PRIORITIES.indexOf(b.issue));
  const lines: Line[] = [];
  for (const { issue, task } of ranked) {
    if (!isAttention || issue !== "") {
      lines.push(...taskLines(task, { ...options, issue }));
    }
  }
  return lines;
}
