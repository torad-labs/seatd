/*
 * Every environment variable seatd's programs read or set, named here and nowhere else: one entry each, its seatd name
 * and the `TORAD_*` names it had before, which are still read wherever they were (docs/deployment.md, "Legacy
 * aliases"). The daemon, the holder, the CLI, the client, the pipe launcher, its translators and the build scripts take
 * a variable's names from its entry, so two of them can never spell one variable differently. A new variable is one
 * entry here; the ast-grep rule `seatd-variable-named-once` refuses its name anywhere else.
 *
 * The scope placement variables are the one exception: `@seatd/host` reads them and by design imports no workspace
 * package, so they are named in `packages/host/src/scope-variables.ts`.
 */

/** Every variable, by the key the code reads it under. A key's entry is its seatd name, then its former names. */
const SEATD_VARIABLE = {
  // A seat's identity, which the daemon alone sets on every seat under both names.
  seat: { current: "SEATD_SEAT", former: ["TORAD_SEAT"] },
  seatToken: { current: "SEATD_SEAT_TOKEN", former: ["TORAD_SEAT_TOKEN"] },
  seatModel: { current: "SEATD_SEAT_MODEL", former: ["TORAD_SEAT_MODEL"] },

  // What the clients read: the root, their credentials and how they draw.
  root: { current: "SEATD_ROOT", former: ["TORAD_FLEET_ROOT"] },
  attachToken: { current: "SEATD_ATTACH_TOKEN", former: ["TORAD_ATTACH_TOKEN"] },
  attachPrefix: { current: "SEATD_ATTACH_PREFIX", former: ["TORAD_ATTACH_PREFIX"] },
  attachSizeFile: { current: "SEATD_ATTACH_SIZE_FILE", former: ["TORAD_ATTACH_SIZE_FILE"] },
  roleToken: { current: "SEATD_ROLE_TOKEN", former: ["TORAD_ROLE_TOKEN"] },
  daemonToken: { current: "SEATD_TOKEN", former: ["TORAD_SEATD_TOKEN"] },
  ascii: { current: "SEATD_ASCII", former: [] },
  releaseUrl: { current: "SEATD_RELEASE_URL", former: [] },
  legacyTmuxBin: { current: "SEATD_LEGACY_TMUX_BIN", former: [] },

  // What decides the environment and program a seat gets.
  envDenylist: { current: "SEATD_ENV_DENYLIST", former: [] },
  execPolicy: { current: "SEATD_EXEC_POLICY", former: [] },
  seatPath: { current: "SEATD_SEAT_PATH", former: [] },
  isolationConfig: { current: "SEATD_ISOLATION_CONFIG", former: [] },
  harnessProfiles: { current: "SEATD_HARNESS_PROFILES", former: ["TORAD_SEATD_HARNESS_PROFILES"] },
  localHarnessBin: { current: "SEATD_LOCAL_HARNESS_BIN", former: ["TORAD_SEATD_LOCAL_HARNESS_BIN"] },
  providerBinDir: { current: "SEATD_PROVIDER_BIN_DIR", former: ["TORAD_SEATD_PROVIDER_BIN_DIR"] },

  // The daemon's own settings.
  maxSeats: { current: "SEATD_MAX_SEATS", former: ["TORAD_SEATD_MAX_SEATS"] },
  logLevel: { current: "SEATD_LOG_LEVEL", former: ["TORAD_SEATD_LOG_LEVEL"] },
  extensions: { current: "SEATD_EXTENSIONS", former: ["TORAD_SEATD_EXTENSIONS"] },
  roles: { current: "SEATD_ROLES", former: ["TORAD_SEATD_ROLES"] },
  screenEngineLibrary: {
    current: "SEATD_SCREEN_ENGINE_LIBRARY",
    former: ["TORAD_SEATD_SCREEN_ENGINE_LIBRARY"],
  },
  terminalHolder: { current: "SEATD_TERMINAL_HOLDER", former: [] },
  resumeAfterDrain: { current: "SEATD_RESUME_AFTER_DRAIN", former: [] },
  activityHistoryEntries: { current: "SEATD_ACTIVITY_HISTORY_ENTRIES", former: [] },
  survivorScanTimeoutMs: { current: "SEATD_SURVIVOR_SCAN_TIMEOUT_MS", former: [] },
  checkpointIntervalMs: { current: "SEATD_CHECKPOINT_INTERVAL_MS", former: [] },

  // Each seat's caps and its scope.
  // The legacy's typo alias is part of its shipped contract (`Main.kt:732-735`), so it is read too.
  allowUncapped: {
    current: "SEATD_ALLOW_UNCAPPED",
    former: ["TORAD_SEATD_ALLOW_UNCAPPED", "TORAD_SEATD_ALLOW_UNCAPED"],
  },
  seatMemoryHigh: { current: "SEATD_SEAT_MEMORY_HIGH", former: ["TORAD_SEAT_MEMORY_HIGH"] },
  seatMemoryMax: { current: "SEATD_SEAT_MEMORY_MAX", former: ["TORAD_SEAT_MEMORY_MAX"] },
  seatMemorySwapMax: { current: "SEATD_SEAT_MEMORY_SWAP_MAX", former: ["TORAD_SEAT_MEMORY_SWAP_MAX"] },
  seatCpuQuota: { current: "SEATD_SEAT_CPU_QUOTA", former: [] },
  seatCpuWeight: { current: "SEATD_SEAT_CPU_WEIGHT", former: [] },
  seatIoWeight: { current: "SEATD_SEAT_IO_WEIGHT", former: [] },
  seatTasksMax: { current: "SEATD_SEAT_TASKS_MAX", former: [] },
  seatOomScoreAdjust: { current: "SEATD_SEAT_OOM_SCORE_ADJUST", former: [] },
  scopeStopAttempts: { current: "SEATD_SCOPE_STOP_ATTEMPTS", former: [] },
  scopeStopRetryMs: { current: "SEATD_SCOPE_STOP_RETRY_MS", former: [] },
  scopeStopTimeoutSeconds: { current: "SEATD_SCOPE_STOP_TIMEOUT_SECONDS", former: [] },

  // The most a caller may set each of a group's caps to.
  groupMemoryHighCeiling: { current: "SEATD_GROUP_MEMORY_HIGH_CEILING", former: [] },
  groupMemoryMaxCeiling: { current: "SEATD_GROUP_MEMORY_MAX_CEILING", former: [] },
  groupCpuQuotaCeiling: { current: "SEATD_GROUP_CPU_QUOTA_CEILING", former: [] },
  groupTasksMaxCeiling: { current: "SEATD_GROUP_TASKS_MAX_CEILING", former: [] },
  groupCpuWeightCeiling: { current: "SEATD_GROUP_CPU_WEIGHT_CEILING", former: [] },
  groupIoWeightCeiling: { current: "SEATD_GROUP_IO_WEIGHT_CEILING", former: [] },

  // How a message is delivered and a screen kept.
  scrollbackLines: { current: "SEATD_SCROLLBACK_LINES", former: [] },
  submitMaxAttempts: { current: "SEATD_SUBMIT_MAX_ATTEMPTS", former: [] },
  submitWaitMs: { current: "SEATD_SUBMIT_WAIT_MS", former: [] },
  submitPollMs: { current: "SEATD_SUBMIT_POLL_MS", former: [] },
  watchdogTimeoutMs: { current: "SEATD_WATCHDOG_TIMEOUT_MS", former: [] },
  pasteConfirmWindowMs: { current: "SEATD_PASTE_CONFIRM_WINDOW_MS", former: [] },
  dialogHoldWindowMs: { current: "SEATD_DIALOG_HOLD_WINDOW_MS", former: [] },
  inputWaitWindowMs: { current: "SEATD_INPUT_WAIT_WINDOW_MS", former: [] },
  draftWaitWindowMs: { current: "SEATD_DRAFT_WAIT_WINDOW_MS", former: [] },

  // The terminal holder's replay.
  holderReplayBytes: { current: "SEATD_HOLDER_REPLAY_BYTES", former: ["TORAD_SEATD_HOLDER_REPLAY_BYTES"] },

  // The pipe launcher's mark that it already left a restricted parent.
  pipeEscaped: { current: "SEATD_PIPE_ESCAPED", former: [] },
  pipeParentSource: { current: "SEATD_PIPE_PARENT_SOURCE", former: [] },
  // Set on each `agy` the pipe starts, so that a hook it runs says which of a conversation's processes ran it.
  agyProcess: { current: "SEATD_AGY_PROCESS", former: [] },
  // The bytes every pipe journal of a user may hold together, in place of a tenth of the disk.
  pipeJournalBytes: { current: "SEATD_PIPE_JOURNAL_BYTES", former: [] },
  managedLauncher: { current: "SEATD_MANAGED_LAUNCHER", former: [] },
  managedAdapter: { current: "SEATD_MANAGED_ADAPTER", former: [] },
  managedSource: { current: "SEATD_MANAGED_SOURCE", former: [] },
  managedEpisode: { current: "SEATD_MANAGED_EPISODE", former: [] },

  // The pipe's agent check (`seatd-pipe --check`): the mark every process of a check run carries, by which the run
  // finds its own and a translator knows not to start a check of its own; and what the recorder put in the agent's
  // place runs and writes, which it takes out again before it starts the real agent.
  agentCheckRun: { current: "SEATD_AGENT_CHECK_RUN", former: [] },
  checkRecordSelf: { current: "SEATD_CHECK_RECORD_SELF", former: [] },
  checkRecordLead: { current: "SEATD_CHECK_RECORD_LEAD", former: [] },
  checkRecordWire: { current: "SEATD_CHECK_RECORD_WIRE", former: [] },
  checkRecordAgent: { current: "SEATD_CHECK_RECORD_AGENT", former: [] },
  // The file a check run's translator keeps its interaction trace in, as text-free records: read only beside the run's
  // mark, and taken out of the translator's environment at once, so nothing it starts sees it.
  checkInteractionWitness: { current: "SEATD_CHECK_INTERACTION_WITNESS", former: [] },

  // The build and the release checks.
  releaseCommit: { current: "SEATD_RELEASE_COMMIT", former: [] },
  // Set by a program on the programs it starts: its own build, so a started program can say it is another build.
  starterBuild: { current: "SEATD_STARTER_BUILD", former: [] },
  pipeUnderTest: { current: "SEATD_PIPE_UNDER_TEST", former: [] },
  // How many worker processes the whole suite runs on, where a machine or a run is not to be left to decide
  // (test-command.ts).
  testWorkers: { current: "SEATD_TEST_WORKERS", former: [] },
} as const;

/**
 * The constants the build defines into a program in seatd's namespace (`bun build --define`), which the program
 * declares as globals and never reads from its environment: the build identity every program reports
 * (`build-identity.ts`), and whether the program is the one multicall binary.
 */
const SEATD_BUILD_DEFINE = { identity: "SEATD_BUILD", multicall: "SEATD_MULTICALL" } as const;

/**
 * The prefixes of seatd's own authority and settings: its current namespace, and the former families its settings,
 * root and tokens were named under (`TORAD_FLEET_*`, `TORAD_SEATD_*`, `TORAD_SEAT_MEMORY_*`). `TORAD_SEAT` itself is
 * no prefix, so the former identity names stay exact keys.
 */
const SEATD_AUTHORITY_PREFIXES = ["SEATD_", "TORAD_FLEET_", "TORAD_SEATD_", "TORAD_SEAT_MEMORY_"] as const;

/**
 * The former families a client never hands a program it starts, beside seatd's authority: every name the former seat
 * identity, settings and memory caps started with (`TORAD_SEAT`, covering `TORAD_SEATD_*` and `TORAD_SEAT_MEMORY_*`),
 * and every former attach client name (`TORAD_ATTACH_*`).
 */
const SEATD_WITHHELD_PREFIXES = ["TORAD_SEAT", "TORAD_ATTACH_"] as const;

/** Every name seatd has ever used starts with one of these. */
const SEATD_NAMESPACES = ["SEATD_", "TORAD_"] as const;

/** The loader variables no seat inherits unless `SEATD_ENV_DENYLIST` names its own list instead. */
const DEFAULT_ENV_DENYLIST = ["LD_*", "DYLD_*", "BASH_FUNC_*"] as const;

/** The interpreter preload variables added to the default under `SEATD_EXEC_POLICY=profiles`. */
const PROFILE_INTERPRETER_DENYLIST = [
  "NODE_OPTIONS",
  "BUN_OPTIONS",
  "PYTHONPATH",
  "PYTHONSTARTUP",
  "RUBYOPT",
  "PERL5OPT",
] as const;

export {
  DEFAULT_ENV_DENYLIST,
  PROFILE_INTERPRETER_DENYLIST,
  SEATD_AUTHORITY_PREFIXES,
  SEATD_BUILD_DEFINE,
  SEATD_NAMESPACES,
  SEATD_VARIABLE,
  SEATD_WITHHELD_PREFIXES,
};
