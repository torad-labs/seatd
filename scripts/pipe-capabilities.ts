// Existing declarative dictionaries and dependency-free constants. A new
// cache (including a factory call, IIFE or seeded object) needs review.
const tables = new Set([
  "BUILT_IN_PROFILES",
  "REFUSALS",
  // AGY's own name for each of Claude Code's rules about files.
  "FILE_RULES",
  "wireNames",
  "failureSources",
  "descriptions",
  "omitted",
  "controls",
  "defaultTerminal",
  "limits",
  "terminalSize",
  "initNames",
  "initFields",
  "outgoing",
  "requestIntents",
  "ANSWER_KINDS",
  "TARGET_ENTITY_KINDS",
  "incoming",
  "systems",
  "nested",
  "envelopes",
  "capabilities",
  "routing",
  "desktopKeys",
  "encoder",
  "CREDENTIAL_KEYS",
  "UNASKED",
  "carried",
  "surfaceKeys",
  "PIPE_ARGS",
  "HOOK_EVENTS",
]);
const history = new Set([
  "recipients",
  "stop",
  "question",
  "refs",
  "inputIds",
  "outputIds",
  "stopReplies",
  "has",
  "first",
  "cursor",
  "transcriptWatch",
  "visibleCount",
  "hasRecipient",
  "witnessed",
  "isAtIdle",
  "isReceived",
  "hasDeparted",
  "stream",
  "tasks",
  "shell",
  "launches",
  "children",
  "debug",
  "stopRequest",
  "awaiting",
  "replies",
]);
const routing = new Set([
  "sendInput",
  "writable",
  "dispatchTerminal",
  "requestModel",
  "submit",
  "usesEditor",
  "bindOperations",
  "dispatch",
  "read",
  "attempt",
  "deliver",
  "handoff",
]);
// Readiness is allowed to ask about the physical writer and editor only.
// No new predicate can silently move a conversation decision into a helper.
const transportProperties = new Set([
  "kind",
  "term",
  "screen",
  "frame",
  "isStopped",
  "isClosing",
  "keyboard",
  "ui",
  "write",
  "stage",
  "done",
  "draft",
]);
const transportCalls = new Set([
  "includes",
  // Whether the screen, halfway through a drawing, lacks the question an answer is typed at. It looks at the one open
  // question's address, which goes when the question does, and holds back nothing but that answer.
  "isBeingDrawn",
  "waitForChange",
  "spaced",
  "pickerEditor",
  "frame",
  "usesEditor",
  "writable",
  "view",
]);

// Each command boundary may delegate only to these operations. A new
// predicate, including an imported or renamed one, must change this contract.
const delegates: ReadonlyMap<string, string> = new Map([
  ["read", "desktopCommand combineLookup send translator.read"],
  ["dispatch", "dispatchTerminal"],
  [
    "dispatchTerminal",
    "begin connection.screen.frame answerTerminal inspectTerminal requestModel requestEnd connection.sendInput control",
  ],
  [
    "requestModel",
    "pickerEditor connection.keyboard.usesEditor pickFor connection.keyboard.typeLine connection.observe",
  ],
  [
    "sendInput",
    // withTypedSkill reads one skill file as the line is sent, and keeps nothing (agy-terminal-context.adapter.ts).
    "this.keyboard.submit withFiles withTypedSkill this.routes.reviewPrompt command.parts.join safePaste Promise.withResolvers digest io.release io.observe typeInput type review.then",
  ],
  ["submit", "sendInput"],
  ["deliver", "adapter.dispatch journal.write tell"],
  ["attempt", "journal.write includes tell handoff"],
  [
    "handoff",
    // A message that waits to be written listens for a Stop, which takes it back. Writing it, or a Stop, ends that.
    "adapter.writable failed deliver resolve reject signal.addEventListener signal.removeEventListener handoff ready waiting.then stop.detail.push command.parts.join",
  ],
  [
    "bindOperations",
    "createPrivateJournalDir crypto.randomUUID exchangeJournal relay adapter.bind journal.close attempt takingBack lifetime.abort adapter.ended.then adapter.close send translator.read close",
  ],
]);

export { delegates, history, routing, tables, transportCalls, transportProperties };
