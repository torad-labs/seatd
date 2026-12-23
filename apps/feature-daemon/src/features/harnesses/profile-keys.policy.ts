/*
 * The keys each section of a harness profile knows (16-provider-profiles.md), written once. The readers take exactly
 * these keys, and `profileWarnings` warns of every other one, so a key a reader learns is warned of nowhere else and a
 * typo is warned of wherever it is made, nested or not.
 */

export const PROFILE_KEYS: readonly string[] = [
  "provider",
  "executable",
  "executableAliases",
  "sessions",
  "wakeText",
  "messageChannel",
  "messagePacing",
  "pipeAdapter",
  "terminalTurn",
  "pipeUsage",
  "pipeTurn",
  "pipeInbox",
  "pipeModelSwitch",
  "pipeModelSwitches",
  "pipeHarnessMap",
  "bypassArgs",
  "endpointEnv",
  "inputBox",
  "interruptKeys",
  "choiceFlags",
  "dialogs",
  "transcripts",
  "sessionRegistry",
  "workingDirectory",
  "status",
  "screenState",
];
export const TERMINAL_TURN_KEYS: readonly string[] = ["ended", "opened"];
export const TURN_END_KEYS: readonly string[] = ["match", "interrupted"];
export const PIPE_INBOX_KEYS: readonly string[] = [
  "message",
  "sendNow",
  "program",
  "cancel",
  "interrupt",
  "detach",
  "cancelSettleMs",
  "queuedAfterMs",
  "records",
];
export const PIPE_RECORDS_KEYS = [
  "queuedUuidField",
  "withdrawn",
  "uncertain",
  "provisional",
  "started",
  "absorbed",
  "dropped",
  "queued",
  "dequeued",
  "toolStarted",
  "toolEnded",
] as const;
export const PIPE_RECORD_RULE_KEYS: readonly string[] = ["match", "each", "where", "field"];
export const EXECUTABLE_KEYS: readonly string[] = ["kind", "name", "basename", "fallback"];
export const PATTERN_KEYS: readonly string[] = ["source", "flags"];
export const MESSAGE_PACING_KEYS: readonly string[] = [
  "minIntervalMs",
  "duplicateWindowMs",
  "maxOutstanding",
];
export const SESSION_KEYS: readonly string[] = [
  "name",
  "pin",
  "idFlags",
  "switches",
  "resume",
  "continue",
  "attachedIdFlags",
  "forkSwitches",
  "grammar",
  "isRunningSessionAsked",
];
export const OPTION_KEYS: readonly string[] = ["values", "switches", "images", "imageFlags", "exits"];
export const GRAMMAR_KEYS: readonly string[] = [
  "levels",
  "execSubcommands",
  "sessionSubcommands",
  "resumeSubcommand",
  "otherRoot",
  "otherExec",
  "lastFlags",
  "sessionIdFormat",
];
export const GRAMMAR_LEVELS: readonly string[] = ["root", "exec", "resume", "exec resume"];
export const DIRECTORY_KEYS: readonly string[] = [
  "shortFlag",
  "longFlag",
  "worktreeFlag",
  "execSubcommands",
  "sessionSubcommands",
  "rootOptions",
];
export const SIMPLE_DIRECTORY_KEYS: readonly string[] = ["flags"];
export const INPUT_BOX_KEYS: readonly string[] = [
  "rule",
  "rulePattern",
  "scrolledRule",
  "echoPattern",
  "prompt",
  "indent",
  "placeholder",
  "placeholderStyle",
  "suggestion",
  "pasteFold",
  "modePrefixes",
  "continuationSuffix",
  "visibleRows",
];
export const CHOICE_FLAG_KEYS: readonly string[] = ["model", "effort"];
export const VISIBLE_ROWS_KEYS: readonly string[] = ["minRows", "screenDivisor", "reservedRows"];
export const PASTE_FOLD_KEYS: readonly string[] = ["maxChars", "maxNewlines", "reservedRows", "settleMs"];
export const PROCESS_RECORDS_KEYS: readonly string[] = [
  "format",
  "recordsDir",
  "projectsDir",
  "pidField",
  "procStartField",
  "procStartForms",
];
export const DAY_FOLDERS_KEYS: readonly string[] = ["format", "roots"];
export const SESSION_FILES_KEYS: readonly string[] = ["format", "path"];
export const SESSION_REGISTRY_KEYS: readonly string[] = [
  "roots",
  "sessionIdField",
  "pidField",
  "procStartField",
  "procStartForms",
];
export const STATUS_KEYS: readonly string[] = [
  "working",
  "waiting",
  "idle",
  "idleAfterMs",
  "transcript",
  "record",
];
export const TOOL_RECORD_KEYS: readonly string[] = ["started", "ended", "inMessage"];
export const ACTIVITY_RECORD_KEYS: readonly string[] = ["timestamp", "rules"];
export const TRANSCRIPT_STATUS_KEYS: readonly string[] = [...ACTIVITY_RECORD_KEYS, "model"];
export const MODEL_RECORD_KEYS: readonly string[] = ["since", "tools"];
export const SINCE_RULE_KEYS: readonly string[] = ["isProgress", "match"];
export const ACTIVITY_RULE_KEYS: readonly string[] = ["state", "match"];
export const SCREEN_STATE_KEYS: readonly string[] = [
  "placeholder",
  "defaultContext",
  "typedComposer",
  "echoPattern",
  "rules",
];
export const SCREEN_RULE_KEYS: readonly string[] = [
  "state",
  "pattern",
  "rejectBefore",
  "restContext",
  "requiresEmpty",
  "selection",
  "numbers",
];
export const SCREEN_SELECTION_KEYS: readonly string[] = [
  "pattern",
  "selectedCapture",
  "ordinalCapture",
  "first",
];
export const SCREEN_NUMBER_KEYS: readonly string[] = ["capture", "min", "maxCapture"];
