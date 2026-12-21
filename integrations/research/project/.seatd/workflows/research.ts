import { abort, activity, agent, back, branch, decide, decision, end, flow, human, implementation,
  session, skip, workflow } from "@seatd/workflow";
import { readerDigest, readerModules } from "./research-checks.ts";

// Only the trusted build sees the environment. Pin the checkout and protocol
// into the plan, never a session token, mutable "latest" pointer or a command.
const root = process.cwd();
const settings = {
  root, reader: readerDigest(root), readerModules, protocol: process.env.RESEARCH_PROTOCOL ?? "",
  state: process.env.XDG_STATE_HOME ?? process.env.HOME + "/.local/state",
};
const researcher = session("researcher", {
  adapter: "codex", argv: ["codex", "app-server"], cwd: root, workspace: "shared",
  interfaces: ["conversation@1", "prompt@1"], actions: ["input", "interrupt"],
});
const inspect = activity("snapshot", {
  effect: "read", run: implementation("./research-checks.ts", "snapshot"), deadline: "6h",
  reads: [
    { node: "snapshot", field: "settings", fallback: settings },
    { node: "turn", field: "$", fallback: {} },
    { node: "confirm", field: "$", fallback: {} },
  ],
  result: { settings: "object", facts: "object", binding: "object" },
});
const policy = decision("policy", {
  run: implementation("./research-policy.ts", "decide"),
  reads: [inspect.output.facts, { node: "policy", field: "memory", fallback: {} }],
  outcomes: ["wake", "quiet", "pause", "framing", "refused"],
  result: { memory: "object", reason: "string", brief: "string", channels: "array", wait_ids: "array" },
});
const framing = human("framing", {
  role: "research-lead", protects: [inspect.output.binding], deadline: "48h",
});
const confirm = activity("confirm", {
  effect: "read", run: implementation("./research-checks.ts", "confirm"), deadline: "30s",
  reads: [inspect.output.settings, inspect.output.binding, framing.output], requires: [framing.receipt],
  result: { valid: "boolean", approval: "string" },
});
const turn = agent("turn", {
  session: researcher, deadline: "2h", reads: [policy.output.brief],
  prompt: "Take one next research step in this checkout. Follow AGENTS.md and the canonical readiness checks. " +
    "Never author an approval or bypass a gate. Return done only when finished, next_step and evidence for " +
    "the next researcher, and channel (exact supervisor completion_channel if work is pending, else empty string). " +
    "Never launch a second copy of work already in flight.",
  result: { done: "boolean", next_step: "string", evidence: "string", channel: "string" },
});

const finalReceipt = activity("final-receipt", {
  effect: "read", run: implementation("./research-checks.ts", "finalReceipt"), deadline: "6h",
  reads: [inspect.output.settings, turn.output, confirm.output.or({}), inspect.output.binding],
  result: { ok: "boolean", channel: "string" },
});
const complete = branch({ read: turn.output.channel, equals: "", isNegated: false }, {
  yes: end(),
  no: flow(finalReceipt, branch(finalReceipt.output.ok, {
    yes: end(), no: abort("Terminal supervisor failed or framing changed"),
  })),
});

const retry = () => back(inspect, { max: 3, exhausted: abort("Recheck budget exhausted") });
const review = flow(framing, branch(framing.passed, {
  yes: flow(confirm, branch(confirm.output.valid, { yes: retry(), no: abort("Stale or missing approval") })),
  no: abort("Framing rejected"),
}));
const pause = decide({
  id: "paused", reads: [policy.output.reason], deadline: "24h",
  answers: { continue: retry(), abort: abort("Stopped at pause") },
});
const research = flow(
  inspect, policy,
  branch(policy.outcome.is("refused"), { yes: abort("Framing refused"), no: skip() }),
  branch(policy.outcome.is("framing"), { yes: review, no: skip() }),
  branch(policy.outcome.is("wake"), { yes: skip(), no: pause }),
  turn,
  branch(turn.output.done, {
    yes: complete, no: back(inspect, { max: 8, exhausted: abort("Turn budget exhausted; check handoff") }),
  }),
);

const sample = {
  agent: { state: "idle", pending_messages: 0 }, progress: "p", waits: [], in_flight: [], receipts_since_wake: [],
};
function recorded(approval: string, reason: string) {
  const experiment = { id: "test/001-example", protocol_path: "example", approval, human_decision_pending: true };
  return [
    { node: "snapshot", outcome: "accepted", output: { settings, facts: { ...sample, experiment }, binding: {} } },
    { node: "policy", outcome: approval === "refused" ? "refused" : "framing",
      output: { memory: {}, reason, brief: "", channels: [], wait_ids: [] } },
  ];
}
const pending = recorded("missing", "Framing approval required");
const wake = [
  { node: "snapshot", outcome: "accepted", output: { settings, facts: sample, binding: {} } },
  { node: "policy", outcome: "wake", output: { memory: { woke_at_progress: "p", stalled: 0 },
    reason: "idle with nothing in flight", brief: "[research loop] idle with nothing in flight", channels: [], wait_ids: [] } },
];
const approved = (approved: boolean) => ({
  node: "framing", role: "research-lead", outcome: approved ? "approved" : "rejected", output: { approved },
});
const checked = (valid: boolean) => ({ node: "confirm", outcome: "accepted", output: { valid, approval: "receipt" } });
const finished = { node: "turn", outcome: "accepted", output: { done: true, next_step: "", evidence: "", channel: "" } };
const first = ["snapshot", "policy"];
const channel = "research-room-0123456789abcdef";
const outstanding = { ...finished, output: { ...finished.output, channel } };
const landed = (ok: boolean) => ({ node: "final-receipt", outcome: "accepted", output: { ok, channel } });
export default workflow("research", research, { cases: [
  { name: "rejected", facts: [...pending, approved(false)], effects: first, terminal: "abort" },
  { name: "stale", facts: [...pending, approved(true), checked(false)],
    effects: [...first, "confirm"], terminal: "abort" },
  { name: "approved", facts: [...pending, approved(true), checked(true), ...wake, finished],
    effects: [...first, "confirm", ...first, "turn"], terminal: "end" },
  { name: "delegated", facts: [...wake, finished], effects: [...first, "turn"], terminal: "end" },
  { name: "terminal-receipt", facts: [...wake, outstanding, landed(true)],
    effects: [...first, "turn", "final-receipt"], terminal: "end" },
  { name: "terminal-failure", facts: [...wake, outstanding, landed(false)],
    effects: [...first, "turn", "final-receipt"], terminal: "abort" },
  { name: "refused", facts: recorded("refused", "Framing refused"), effects: first, terminal: "abort" },
] });
