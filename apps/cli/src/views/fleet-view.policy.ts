import type { FleetSeat, readFleetReply } from "@seatd/protocol/fleet";
import type { FleetIntervention } from "@seatd/protocol/fleet-fields";
import { displayArgument } from "../cli/help-examples.policy.ts";
import { cellSafe } from "../style/cells.policy.ts";
import { toned } from "../style/paint.policy.ts";
import type { Block, Line, Tone } from "../style/rich-line.types.ts";
import { agoText, spanText } from "./age-text.policy.ts";
import { hint, scoped } from "./fleet-hint.policy.ts";
import { taskWorklist } from "./fleet-task-view.policy.ts";
import { dollars, humanWait, INSPECT_AFTER_MS, usage } from "./fleet-usage.policy.ts";

function observation(seat: FleetSeat, now: number): Line {
  let observed = "?";
  if (seat.observedAt !== null) {
    observed = agoText({ at: seat.observedAt, now });
  }
  const reading = [`observed ${observed}`];
  if (seat.source !== undefined) {
    reading.push(`source ${seat.source}`);
  }
  if (seat.uncertainty !== undefined) {
    reading.push(`uncertainty ${seat.uncertainty}`);
  }
  return ["  ", toned("dim", reading.join("  "))];
}

function seatLines(seat: FleetSeat, now: number): Block {
  let tone: Tone = "good";
  if (seat.process === "exited") {
    tone = "bad";
  } else if (seat.process !== "running" || seat.activity === "waiting") {
    tone = "warn";
  }
  return [
    [
      toned("name", seat.seat),
      "  ",
      toned(tone, seat.process),
      `  ${seat.activity}`,
      toned("dim", `  ${seat.id}`),
    ],
    observation(seat, now),
    ["  ", toned("dim", `${usage(seat)}  context ${seat.contextTokens ?? "?"}`)],
    [
      "  ",
      toned(
        "dim",
        `questions ${seat.questions ?? "?"}  approvals ${seat.approvals ?? "?"}  ${humanWait(seat.humanWaitMs)}`,
      ),
    ],
  ];
}

function isFresh(seat: FleetSeat, now: number): boolean {
  return seat.observedAt !== null && now - seat.observedAt < INSPECT_AFTER_MS;
}

function coverage(seats: readonly FleetSeat[], now: number): Line {
  const running = seats.filter((seat) => seat.process === "running");
  if (running.length === 0) {
    return [toned("dim", "No running seats.")];
  }
  const metered = running.filter((seat) => seat.isMetered).length;
  const fresh = running.filter((seat) => isFresh(seat, now)).length;
  const freshness = spanText({ at: 0, now: INSPECT_AFTER_MS });
  return [
    toned("label", "Running seats  "),
    `metered ${metered}/${running.length}  fresh ${fresh}/${running.length} (<${freshness})`,
  ];
}

function summary({ tasks, seats }: Snapshot): Block {
  const verified = tasks.filter((task) => task.state === "verified");
  const checked = verified.filter((task) => task.check !== undefined).length;
  const lines: Line[] = [
    [
      toned(
        "heading",
        `${seats.length} seats  ${tasks.length} tasks  ${checked} checked  ${verified.length - checked} attested`,
      ),
    ],
  ];
  const priced = tasks.filter((task) => task.costUsd !== undefined);
  let perResult = "?";
  if (checked > 0 && priced.length === tasks.length) {
    const total = priced.reduce((sum, task) => sum + (task.costUsd ?? 0), 0);
    perResult = dollars(total / checked);
  }
  lines.push([`Observed $/checked ${perResult}  cost coverage ${priced.length}/${tasks.length} tasks`]);
  const unsuccessful = tasks.filter((task) => task.state === "failed" || task.state === "cancelled");
  if (unsuccessful.length > 0) {
    const work = unsuccessful.reduce((sum, task) => sum + task.workingMs, 0);
    const cost = unsuccessful.reduce((sum, task) => sum + (task.costUsd ?? 0), 0);
    const measured = unsuccessful.filter((task) => task.costUsd !== undefined).length;
    let amount = "?";
    if (measured > 0) {
      amount = dollars(cost);
    }
    lines.push([
      toned("warn", `failed or cancelled ${unsuccessful.length}`),
      `  work ${spanText({ at: 0, now: work })}  observed $${amount} (${measured}/${unsuccessful.length} priced)`,
    ]);
  }
  return lines;
}

function history(entries: readonly FleetIntervention[], now: number): Block {
  if (entries.length === 0) {
    return [];
  }
  const lines: Line[] = [[toned("heading", "Recent decisions"), "  observed counts, not outcomes"]];
  for (const entry of entries.toReversed()) {
    const { kind, seat, id, questions, approvals, at } = entry;
    lines.push([
      toned("dim", agoText({ at, now })),
      `  ${kind}  ${seat}  ${id}  questions ${questions}  approvals ${approvals}`,
    ]);
  }
  return lines;
}

function humanRequests(seat: FleetSeat): Block {
  const lines: Line[] = [];
  const wait = toned("dim", `  ${humanWait(seat.humanWaitMs)}`);
  const target = displayArgument(seat.id);
  if ((seat.approvals ?? 0) > 0) {
    lines.push(
      [toned("warn", `approvals ${seat.approvals}`), "  ", toned("name", seat.seat), wait],
      ["  ", toned("accent", "Review permissions in Desktop.")],
    );
  }
  if (seat.questions !== null && seat.questions > 0) {
    let select = "";
    if (seat.questions > 1) {
      select = " --tool-use ID";
    }
    lines.push(
      [toned("warn", `questions ${seat.questions}`), "  ", toned("name", seat.seat), wait],
      ["  ", hint(`seatd answer ${target}${select} --answers JSON`)],
    );
  }
  if (lines.length > 0) {
    lines.push(["  ", hint(`seatd status ${target}`)]);
    if (seat.hostSession !== undefined) {
      lines.push(["  Desktop  ", toned("name", seat.hostSession)]);
    }
  }
  return lines;
}

function worklist(reply: Snapshot, options: { readonly now: number; readonly isAttention: boolean }): Block {
  const { now, isAttention } = options;
  const live = reply.seats.filter((seat) => seat.process === "running");
  const owners = new Set(live.map((seat) => seat.id));
  const lines: Line[] = live.flatMap(humanRequests);
  lines.push(...taskWorklist(reply.tasks, { now, isAttention, owners }));
  for (const seat of reply.seats) {
    if (seat.process === "running" && seat.observedAt !== null && !isFresh(seat, now)) {
      const target = seat.id;
      lines.push(
        [toned("warn", "stale observation"), "  ", toned("name", seat.seat)],
        ["  ", hint(`seatd status ${displayArgument(target)}`)],
      );
      if (isAttention) {
        lines.push(observation(seat, now));
      }
    }
    if (!isAttention) {
      lines.push(...seatLines(seat, now));
    }
  }
  if (isAttention && lines.length === 0) {
    lines.push(["No items need attention. ", hint("seatd fleet list")]);
  }
  return lines;
}

export type Reply = Extract<ReturnType<typeof readFleetReply>, { ok: true }>["value"];
export type Snapshot = Extract<Reply, { cursor: string }>;

export function isSnapshot(reply: Reply): reply is Snapshot {
  return typeof reply.cursor === "string";
}

export function fleetLines(
  reply: Reply,
  options: {
    readonly now: number;
    readonly isAttention: boolean;
    readonly isArchive?: boolean;
    readonly root?: string;
  },
): readonly (Line | string)[] {
  if (!isSnapshot(reply)) {
    const rows = taskWorklist([reply.task], { ...options, isAttention: false });
    if (options.isArchive === true) {
      return [[toned("heading", "Archived")], ...rows.map((line) => scoped(line, options.root))];
    }
    return rows.map((line) => scoped(line, options.root));
  }
  const lines: Line[] = [...summary(reply), coverage(reply.seats, options.now)];
  if (reply.isReset) {
    lines.push([toned("warn", "Cursor reset; showing a fresh snapshot.")]);
  }
  lines.push(...worklist(reply, options));
  if (!options.isAttention && reply.interventions !== undefined) {
    lines.push(...history(reply.interventions, options.now));
  }
  for (const change of reply.events) {
    const age = agoText({ at: change.at, now: options.now });
    lines.push([toned("dim", `#${change.seq}  ${change.kind}  ${change.id}  ${age}`)]);
  }
  if (reply.seats.length + reply.tasks.length > 0) {
    lines.push(["Inspect: ", hint("seatd status SEAT")]);
  }
  // A cursor is copied into the next watch. Do not let a narrow terminal elide its final digits.
  return [...lines.map((line) => scoped(line, options.root)), `cursor ${cellSafe(reply.cursor)}`];
}
