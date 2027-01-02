import { isJsonRecord, recordField } from "../../acp/acp-json.policy.ts";
import { acceptedProfiles } from "../../pipe/pipe-accepted-profiles.policy.ts";
import defaults from "./agy-terminal.json" with { type: "json" };

type Fields = typeof defaults;
type TerminalProfile = Pick<Fields, "keys" | "labels" | "launch" | "submitSpacingMs" | "keySpacingMs"> & {
  readonly patterns: { [K in keyof Fields["patterns"]]: RegExp };
};
const ESCAPE_SUFFIX = /^\[?[a-zA-Z]$/u;
const SLASH = /^\/[a-zA-Z0-9_-]+$/u;
// A key press in the encoding that names the key by its number. One write can then hold the same key twice.
const NUMBERED_KEY = /^\[\d{1,3}(?:;\d)?u$/u;
const OPTION_NUMBER = /^\d$/u;
const FIRST_PRINTABLE = 32;
function safeKey(name: string, key: string): boolean {
  switch (name) {
    case "picker":
    case "folder":
    case "fork":
      return SLASH.test(key);
    case "submit":
      return key === "\r" || key === "\n";
    case "eof":
      return key === "\x04" || key === "\x04\x04";
    case "mode":
      return key.startsWith("\x1b") && NUMBERED_KEY.test(key.slice(1));
    case "refuse":
      return OPTION_NUMBER.test(key);
    default:
      if (key.startsWith("\x1b")) {
        return key.length === 1 || ESCAPE_SUFFIX.test(key.slice(1));
      }
      return (
        key.length === 1 &&
        key.charCodeAt(0) > 0 &&
        key.charCodeAt(0) < FIRST_PRINTABLE &&
        key !== "\r" &&
        key !== "\n"
      );
  }
}
function compile(configuration: Fields): TerminalProfile {
  const p = configuration.patterns;
  return {
    submitSpacingMs: configuration.submitSpacingMs,
    keySpacingMs: configuration.keySpacingMs,
    labels: configuration.labels,
    keys: configuration.keys,
    launch: configuration.launch,
    patterns: {
      badge: new RegExp(p.badge, "u"),
      taskCount: new RegExp(p.taskCount, "u"),
      footer: new RegExp(p.footer, "u"),
      taskRow: new RegExp(p.taskRow, "u"),
      border: new RegExp(p.border, "u"),
      modelFooter: new RegExp(p.modelFooter, "u"),
      option: new RegExp(p.option, "u"),
      consent: new RegExp(p.consent, "u"),
      refusal: new RegExp(p.refusal, "u"),
      hidden: new RegExp(p.hidden, "u"),
      boxed: new RegExp(p.boxed, "u"),
      boxTitle: new RegExp(p.boxTitle, "u"),
      boxKeys: new RegExp(p.boxKeys, "u"),
      page: new RegExp(p.page, "u"),
      hint: new RegExp(p.hint, "u"),
      panel: new RegExp(p.panel, "u"),
      outOfQuota: new RegExp(p.outOfQuota, "u"),
      failure: new RegExp(p.failure, "u"),
    },
  };
}
const defaultTerminal = compile(defaults);
function patchSection(
  target: Record<string, string>,
  values: unknown,
  isKey: boolean,
  warn: (message: string) => void,
): void {
  if (!isJsonRecord(values)) {
    throw new Error("Invalid terminal section");
  }
  for (const [key, value] of Object.entries(values)) {
    if (!Object.hasOwn(target, key)) {
      warn("Unknown terminal field");
    } else if (typeof value !== "string" || value === "" || (isKey && !safeKey(key, value))) {
      throw new Error("Invalid terminal field");
    } else {
      target[key] = value;
    }
  }
}
const MAX_TIMER_MS = 2_147_483_647;
function spacing(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > MAX_TIMER_MS) {
    throw new Error("Invalid keyboard interval");
  }
  return value;
}
function patch(configuration: Fields, fields: unknown, warn: (message: string) => void): void {
  if (fields === undefined) {
    return;
  }
  if (!isJsonRecord(fields)) {
    throw new Error("Invalid terminal profile");
  }
  for (const [section, values] of Object.entries(fields)) {
    if (section === "submitSpacingMs" || section === "keySpacingMs") {
      configuration[section] = spacing(values);
    } else if (section === "keys" || section === "labels" || section === "launch" || section === "patterns") {
      patchSection(configuration[section], values, section === "keys", warn);
    } else {
      warn("Unknown terminal section");
    }
  }
}
// One immutable configuration per native process. A newly launched pipe always
// reads the owner's current file. Never reinterpret a live permission or draft.
function terminalProfile(profiles: unknown, warn: (message: string) => void): TerminalProfile {
  const configuration = structuredClone(defaults);
  const validated = acceptedProfiles(profiles, new Map([[defaults.harness, defaults.profileNames]]));
  if (validated.problems.length > 0) {
    warn("Invalid harness profiles");
    return defaultTerminal;
  }
  for (const profile of validated.profiles) {
    const harnesses = recordField(recordField(profile, "pipeHarnessMap"), "harnesses");
    const harness = recordField(harnesses, defaults.harness);
    patch(configuration, harness?.terminal, warn);
  }
  return compile(configuration);
}

export { defaultTerminal, type TerminalProfile, terminalProfile };
