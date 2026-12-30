// The rules.md ownership contract is a positive list of retained capabilities.
// New storage requires a visible architecture change, regardless of its name.
const storage: ReadonlyMap<string, string> = new Map([
  // Endpoint framing and immutable launch parameters
  ["DesktopProjection", "stream launchModel context send"],
  // Process handles, native evidence, and outstanding wire addresses
  [
    "InteractiveAgy",
    "finished ended options observe screen term state childWire queries catalog tools routes listener keyboard queueKey roster opening listWatch listBudget hasPendingLists refreshLists profile initial address recipients permission stop watcher cursor transcriptWatch debug isStopped isClosing isDisconnected endRequest isExiting",
  ],
  [
    "TerminalDelivery",
    "refs action write screenChange visibleCount ui lastEnter observe put frame matches clock",
  ],
  // Live callbacks, actual process witnesses and registration handles
  ["DirectActions", "options launches"],
  ["DirectQueries", "options identity actions"],
  [
    "DirectHooks",
    "disconnected replies children review checks promptChecks instructions omitted awaiting cwd observe opportunity stopRequest tasks uuid",
  ],
  ["DirectTasks", "observe launches children shell waiting stopping witness"],
  ["DirectTools", "calls bridge folder bundles opening opened lazy manifests names launch"],
  ["ChildWire", "cursors"],
]);
const records: ReadonlyMap<string, string> = new Map([
  ["Receipt", "fingerprint length isDirected isAtIdle witnessed"],
  ["Action", "id target kind count isIssued hasDeparted isReceived"],
  ["Write", "id fingerprint length stage isAlternate type done wake"],
  ["PermissionReply", "lineHash planner reply"],
  ["OperationAdapter", "ended"],
  ["OperationTranslator", ""],
  ["Row", "root task call category"],
  ["Termination", "requests root timer hasAnswered"],
  ["TerminalOwner", storage.get("InteractiveAgy") ?? ""],
  ["TerminalKeyboard", storage.get("TerminalDelivery") ?? ""],
]);
const protectedData: Readonly<Record<string, string>> = {
  "InteractiveAgy.recipients": "newMap<string,number>()",
  "TerminalDelivery.refs": "newMap<string,Receipt>()",
  "InteractiveAgy.stop": "Stop|undefined",
  "InteractiveAgy.permission": "PermissionReply|undefined",
  "Receipt.fingerprint": "string",
  "Receipt.length": "number",
  "Receipt.isDirected": "boolean",
  "Receipt.isAtIdle": "boolean",
  "Receipt.witnessed": "true",
  "InteractiveAgy.cursor": "0",
  "InteractiveAgy.address": "Address|undefined",
  "TerminalDelivery.action": "Action|undefined",
  "TerminalDelivery.write": "Write|undefined",
  "TerminalDelivery.visibleCount": "0",
  "DesktopProjection.stream": "string|undefined",
};
// Existing declarative dictionaries and dependency-free constants. A new
// cache (including a factory call, IIFE or seeded object) needs review.
const tables = new Set([
  "BUILT_IN_PROFILES",
  "REFUSALS",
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
  "callbackIntents",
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
  "metadata",
  "supportedHooks",
  "advisory",
  "allowedKeys",
  "surfaceKeys",
  "PIPE_ARGS",
  "HOOK_EVENTS",
]);
const history = new Set([
  "recipients",
  "stop",
  "permission",
  "refs",
  "has",
  "first",
  "cursor",
  "transcriptWatch",
  "visibleCount",
  "hasRecipient",
  "witnessed",
  "isAtIdle",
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
  "address",
  "keyboard",
  "ui",
  "write",
  "stage",
  "done",
  "action",
  "hasDeparted",
  "isIssued",
  "draft",
]);
const transportCalls = new Set([
  "includes",
  "waitForChange",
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
    "pickerEditor connection.keyboard.usesEditor pickFor setTimeout expirePicker connection.put",
  ],
  [
    "sendInput",
    "this.keyboard.submit this.routes.reviewPrompt command.parts.join safePaste Promise.withResolvers digest io.release io.observe typeInput io.redraw type review.then",
  ],
  ["submit", "sendInput"],
  ["deliver", "adapter.dispatch journal.write tell"],
  ["attempt", "journal.write includes tell handoff"],
  [
    "handoff",
    "adapter.writable failed deliver resolve reject signal.addEventListener signal.removeEventListener handoff ready waiting.then",
  ],
  [
    "bindOperations",
    "createPrivateJournalDir crypto.randomUUID exchangeJournal relay adapter.bind journal.close attempt lifetime.abort adapter.ended.then adapter.close send translator.read close",
  ],
]);

export {
  delegates,
  history,
  protectedData,
  records,
  routing,
  storage,
  tables,
  transportCalls,
  transportProperties,
};
