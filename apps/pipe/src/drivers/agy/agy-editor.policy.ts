import { required } from "../../stream/operation-value.policy.ts";

const BADGE = /^.*?task\(s\).*?(?=\? for shortcuts)/u;
const TASK_COUNT = /\s*·\s*\d+ task\(s\)(?:\s*·\s*\/tasks)?$/u;
const FOOTER =
  /^(?<status>esc to cancel|Press up to edit queued messages|\? for shortcuts)\s+(?<model>[^·]+)·\s*(?<effort>low|medium|high|xhigh|minimal|max)\s*$/u;
const TASK_ROW = /^\s*● \[\d+:\d+:\d+\] /u;
const DECORATION = / \([^()]*\)$/u;
const digest = (text: string): string => new Bun.CryptoHasher("sha256").update(text).digest("hex");

const rule = /^─+$/u;

function promptOf(lines: string[], footer: string): string | undefined {
  if (footer.includes("task(s)") && lines.at(-1)?.trim() !== ">") {
    const count = lines.length;
    while (TASK_ROW.test(lines.at(-1) ?? "")) {
      lines.pop();
    }
    if (lines.length === count || !rule.test(lines.pop() ?? "")) {
      return;
    }
  }
  const prompt = lines.pop();
  if (!prompt || (prompt !== ">" && !prompt.startsWith("> ")) || !rule.test(lines.pop() ?? "")) {
    return;
  }
  return prompt;
}
function queueRows(lines: string[], expected: readonly string[]): string[] | undefined {
  const bodies: string[] = [];
  // The row preceding the queue is live activity, not a second fixed
  // border. Only the editor itself has fixed top and bottom rules.
  while (lines.at(-1) === "") {
    lines.pop();
  }
  // A native activity line may follow the last row.
  if (!lines.at(-1)?.startsWith("▸ ") && lines.at(-2)?.startsWith("▸ ")) {
    lines.pop();
  }
  while (lines.at(-1)?.startsWith("▸ ")) {
    let body = required(lines.pop()).slice(2);
    // Optional decoration on the last row is presentation only. Accept
    // the entire body first (including literal parenthesized text).
    if (bodies.length === 0 && digest(body) !== expected.at(-1)) {
      const plain = body.replace(DECORATION, "");
      if (digest(plain) === expected.at(-1)) {
        body = plain;
      }
    }
    bodies.unshift(body);
  }
  if (!(bodies.length > 0 && lines.length > 0)) {
    return;
  }
  return bodies;
}
// Parse the live editor from its lower border, never from tool output or history.
// Unknown key maps, overlays, hidden/truncated rows and non-blank drafts fail closed.
function editor(frame: string, expected: readonly string[] = []): View | undefined {
  const lines = frame.trimEnd().split("\n");
  const footer = lines.pop()?.trimStart() ?? "";
  // Background task badges can follow the model or precede the editor hint.
  const status = footer.replace(BADGE, "").replace(TASK_COUNT, "");
  const match = FOOTER.exec(status);
  if (!(match && rule.test(lines.pop() ?? ""))) {
    return;
  }
  const prompt = promptOf(lines, footer);
  if (prompt === undefined) {
    return;
  }
  let bodies: string[] | undefined = [];
  if (match[1] === "Press up to edit queued messages") {
    bodies = queueRows(lines, expected);
  }
  if (!bodies) {
    return;
  }
  // Prefix digests bind whole native records to the physically displayed
  // rows. Never turn newline characters in a transcript into message IDs.
  const h = new Bun.CryptoHasher("sha256");
  const prefixes = bodies.map((body, i) => {
    if (i) {
      h.update("\n");
    }
    return h.update(body).copy().digest("hex");
  });
  return {
    rows: bodies.map(digest),
    prefixes,
    draft: prompt.slice(2),
    isIdle: match[1] === "? for shortcuts",
    model: required(match[2]).trim(),
    effort: match[3],
  };
}
interface View {
  rows: string[];
  prefixes: string[];
  draft: string;
  isIdle: boolean;
  model: string;
  effort: string | undefined;
}

export { digest, editor, type View };
