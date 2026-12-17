// What the public export's sweep (export-findings.ts) finds in any tree by its shape alone, and the reviewed uses of
// those shapes that may be published. This file is published with the export, so it names no person, private host
// or internal tool: whatever it named would be published, and would flag the export that holds it. Those markers,
// and the public uses of their words, are read from the private markers file the export leaves out.

/**
 * A kind of finding, and the shape of text that is one. Each pattern is global. A `literal` is text every match
 * holds: a text without it holds no match, so the pattern is not run over it.
 */
interface Shape {
  readonly kind: string;
  readonly pattern: RegExp;
  readonly literal?: string;
}

/**
 * A use of a shape or a marker that may be published: a hit of `kind` lying wholly inside a match of `form`, in a
 * file whose path, relative to the export, `glob` matches. Each form is global.
 */
interface Allowance {
  readonly kind: string;
  readonly glob: string;
  readonly form: RegExp;
}

/** The account names tests and docs use for a stand-in home. None is a person's account. */
const NEUTRAL_ACCOUNTS = [
  "a",
  "agent",
  "check",
  "codex",
  "daemon",
  "m",
  "op",
  "operator",
  "seat",
  "someone",
  "test",
  "tester",
  "u",
  "user",
  "user2",
  "you",
].join("|");

/** An account name as a home path carries it: it starts and ends with a letter, a digit or an underscore. */
const ACCOUNT = "[A-Za-z0-9_](?:[A-Za-z0-9._-]*[A-Za-z0-9_])?";

/** Where a stand-in account's name ends: no letter, digit or underscore follows, nor a dot or dash and one. */
const ACCOUNT_END = "(?![A-Za-z0-9_]|[.-][A-Za-z0-9_])";

/**
 * Where a home path may start: at the start of the text or of a line, or after a character no path's own component
 * holds (a space, a quote, a bracket, `=` or `:`), or after the `//` and host of a `file:` URI. A `/home/` after a
 * letter, a digit or a dot is inside another path, as `/api/home/status` and an https URL's path are.
 */
const PATH_START: string = String.raw`(?:(?<=file://[^\s/]*)|(?<![A-Za-z0-9._~%+-]))`;

/** A mailbox's local part, the text before its `@`. */
const LOCAL_PART = "[A-Za-z0-9._%+-]+";

/** Where a domain name ends: no letter, digit or dash follows. */
const DOMAIN_END = "(?![A-Za-z0-9-])";

const SHAPES: readonly Shape[] = [
  // A Linux or macOS home, as a workstation path names its account: at the path's start, so /api/home/status in a
  // URL is none, and after `file://` and a host, as an OSC 7 or 8 URI names one.
  { kind: "home-path", pattern: new RegExp(`${PATH_START}/(?:home|Users)/${ACCOUNT}`, "gu") },
  // A home folded into a folder name, as ~/.claude/projects/-home-<account>-<folder> folds it.
  { kind: "home-slug", pattern: /(?<![A-Za-z0-9-])-(?:home|Users)-[A-Za-z0-9_]+/gu },
  {
    kind: "mailbox",
    pattern: new RegExp(`${LOCAL_PART}@[A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)*\\.[A-Za-z]{2,}${DOMAIN_END}`, "gu"),
    // Its local part runs over every character it may hold from each start, so a long run of them with no `@`
    // after it, as a base64 chunk is, takes time in the square of its length.
    literal: "@",
  },
  // A machine by the name it answers to on a home network or a tailnet.
  { kind: "host", pattern: /\b[A-Za-z0-9-]+\.(?:lan|ts\.net)\b/giu },
];

const ALLOWANCES: readonly Allowance[] = [
  // A stand-in account a test or a doc uses for a home.
  {
    kind: "home-path",
    glob: "**",
    form: new RegExp(`/(?:home|Users)/(?:${NEUTRAL_ACCOUNTS})${ACCOUNT_END}`, "gu"),
  },
  // A stand-in account's home, folded into a folder name, where a dash and the folder's name follow it.
  {
    kind: "home-slug",
    glob: "**",
    form: new RegExp(`-(?:home|Users)-(?:${NEUTRAL_ACCOUNTS})(?![A-Za-z0-9_])`, "gu"),
  },
  // rio-vt's own OSC 7 test vectors, vendored as upstream wrote them.
  {
    kind: "home-path",
    glob: "packages/screen-engine/native/vendor/rio-vt/src/performer/osc.rs",
    form: /\/home\/(?:My|100)(?![A-Za-z0-9_])/gu,
  },
  // A top-level domain reserved for examples and tests (RFC 2606, RFC 6761), where no mailbox is.
  {
    kind: "mailbox",
    glob: "**",
    form: new RegExp(
      `${LOCAL_PART}@(?:[A-Za-z0-9-]+\\.)*(?:example|invalid|test|localhost)${DOMAIN_END}`,
      "gu",
    ),
  },
  // A second-level domain reserved for examples (RFC 2606), where no mailbox is.
  {
    kind: "mailbox",
    glob: "**",
    form: new RegExp(`${LOCAL_PART}@example\\.(?:com|net|org)${DOMAIN_END}`, "gu"),
  },
  // A git host's SSH login, as a clone URL names it, which is no person's.
  {
    kind: "mailbox",
    glob: "**",
    form: new RegExp(`(?<![A-Za-z0-9._%+-])git@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}${DOMAIN_END}`, "gu"),
  },
  // A loopback host as a URL's user information, as a test of a spoofed URL writes it, which is no mailbox.
  {
    kind: "mailbox",
    glob: "**",
    form: new RegExp(`(?<=//)(?:localhost|127\\.0\\.0\\.1)(?::[0-9]+)?@[A-Za-z0-9.-]+${DOMAIN_END}`, "gu"),
  },
  // systemd's per-user manager unit, user@<uid>.service.
  {
    kind: "mailbox",
    glob: "**",
    form: new RegExp(`(?<![A-Za-z0-9._%+-])user@[0-9]+\\.service${DOMAIN_END}`, "gu"),
  },
  // GitHub's no-reply addresses, which stand in for a person's.
  {
    kind: "mailbox",
    glob: "**",
    form: new RegExp(
      `(?:${LOCAL_PART}@users\\.noreply\\.github\\.com|noreply@github\\.com)${DOMAIN_END}`,
      "gu",
    ),
  },
  // rio-vt's upstream author, whose attribution the vendored crate keeps, exactly as upstream wrote it.
  {
    kind: "mailbox",
    glob: "packages/screen-engine/native/vendor/rio-vt/Cargo.toml",
    form: /^authors = \["Raphael Amorim <rapha850@gmail\.com>"\]$/gmu,
  },
  // A memory file's `@` import of a markdown file, as a CLAUDE.md writes one, which is no mailbox.
  {
    kind: "mailbox",
    glob: "apps/pipe/src/acp/acp-memory*.ts",
    form: /[A-Za-z0-9._%+-]*@[A-Za-z0-9._/~-]+\.md(?![A-Za-z0-9-])/gu,
  },
  // The reporting address of the code of conduct, a role on the organization's own domain and no person's.
  { kind: "mailbox", glob: "CODE_OF_CONDUCT.md", form: new RegExp(`conduct@torad\\.ai${DOMAIN_END}`, "gu") },
];

export { ALLOWANCES, type Allowance, SHAPES, type Shape };
