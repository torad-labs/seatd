import { describe, expect, test } from "bun:test";
import type { StatusResult } from "@seatd/protocol/verb-results-status";
import { PLAIN_LOOKS } from "../style/look.policy.ts";
import { styledOutput } from "../style/styled-output.policy.ts";
import { statusBlock } from "../views/status-view.policy.ts";
import { escapeControls, terminalSafeOutput, uncaughtErrorText } from "./terminal-safe.policy.ts";

const ESC = "\u001b";
const BEL = "\u0007";
const C1_OSC = "\u009d";

/** What the hostile clipboard write would put on the clipboard, base64 as OSC 52 carries it. */
const CLIPBOARD_PAYLOAD = btoa("rm -rf ~");

/** A clipboard write, the way a hostile transcript would carry one. */
const OSC_52_CLIPBOARD = `${ESC}]52;c;${CLIPBOARD_PAYLOAD}${BEL}`;

/** The controls as `escapeControls` prints them: a backslash, a u, and four hex digits. */
const ESCAPED_ESC = "\\u001b";
const ESCAPED_BEL = "\\u0007";
const ESCAPED_CLIPBOARD = `${ESCAPED_ESC}]52;c;${CLIPBOARD_PAYLOAD}${ESCAPED_BEL}`;

const TAB_CODE = 0x09;
const LINE_FEED_CODE = 0x0a;
const LAST_C0_CODE = 0x1f;
const DEL_CODE = 0x7f;
const LAST_C1_CODE = 0x9f;

function hasTerminalControl(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    const isC0 = code <= LAST_C0_CODE && code !== TAB_CODE && code !== LINE_FEED_CODE;
    const isDelOrC1 = code >= DEL_CODE && code <= LAST_C1_CODE;
    if (isC0 || isDelOrC1) {
      return true;
    }
  }
  return false;
}

test("direction changes and Unicode line breaks stay visible and lossless in JSON", () => {
  for (const control of ["‮", " ", "⁩"]) {
    const name = `left${control}right`;
    const escaped = escapeControls(JSON.stringify({ name }));
    expect(escaped).not.toContain(control);
    expect(JSON.parse(escaped)).toEqual({ name });
  }
});

test("the entire C0, DEL and C1 ranges are inert, except tab and newline; printable text is unchanged", () => {
  const range = Array.from({ length: LAST_C1_CODE + 1 }, (_, code) => String.fromCharCode(code));
  const joined = ["\u{1f469}", "\u200d", "\u{1f4bb}"].join("");
  const glyphs = ["naïve café", "日本語", "\u{1f680}", joined, "ÿ \u00a0 ¡"].join(" ");
  const input = `${range.join("")}${glyphs}`;
  const safe = escapeControls(input);
  expect(hasTerminalControl(safe)).toBe(false);
  expect(escapeControls(safe)).toBe(safe);
  expect(safe).toContain(range.slice(LAST_C0_CODE + 1, DEL_CODE).join(""));
  expect(safe).toEndWith(glyphs);
  expect(
    safe.replace(/\\u(?<hex>[\da-f]{4})/gu, (_, digits: string) =>
      String.fromCharCode(Number.parseInt(digits, 16)),
    ),
  ).toBe(input);
  const carriageReturn = "\\u000d";
  expect(escapeControls("one\t\r\nsafe\rEVIL\r\n")).toBe(`one\t\nsafe${carriageReturn}EVIL\n`);
});

describe("what reaches the streams", () => {
  test("escaping both streams leaves JSON lossless even with DEL and C1 controls", () => {
    const out: string[] = [];
    const err: string[] = [];
    const output = terminalSafeOutput({
      out: (line: string): void => {
        out.push(line);
      },
      err: (line: string): void => {
        err.push(line);
      },
    });

    const wire = { ok: true, command: "status", result: { text: `a${C1_OSC}b\u007fc${ESC}d${BEL}e` } };
    const json = JSON.stringify(wire);
    expect(hasTerminalControl(json)).toBe(true);
    output.out(json);
    output.out(`result ${ESC}[31m`);
    output.err(`failure ${BEL}`);

    expect(out).toEqual([escapeControls(json), "result \\u001b[31m"]);
    expect(hasTerminalControl(out.join(""))).toBe(false);
    expect(JSON.parse(out[0] ?? "")).toEqual(wire);
    expect(err).toEqual(["failure \\u0007"]);
  });

  test("a status whose last words carry a clipboard write prints none of it as a control", () => {
    const status: StatusResult = {
      seat: "builder-a",
      process: { pid: 1234, hasExited: false, exitCode: undefined, signal: undefined },
      processSource: "process",
      screen: undefined,
      screenSource: "screen",
      episode: undefined,
      episodeSource: "episode",
      declaration: undefined,
      declarationSource: "none",
      lastAssistant: { text: `done ${OSC_52_CLIPBOARD}\nnext line`, source: "transcript" },
      work: undefined,
    };
    const printed: string[] = [];
    const output = styledOutput(
      {
        out: (line: string): void => {
          printed.push(line);
        },
        err: () => undefined,
      },
      PLAIN_LOOKS,
    );

    for (const line of statusBlock(status, PLAIN_LOOKS.out)) {
      output.outLine?.(line);
    }

    expect(printed.some((line) => hasTerminalControl(line))).toBe(false);
    expect(printed.join("\n")).toContain(`done ${ESCAPED_CLIPBOARD}`);
    expect(printed.join("\n")).toContain("next line");
  });
});

describe("the last resort, an error a command threw that nothing caught", () => {
  test("prints a thrown value that is not an error as Bun shows it, escaped", () => {
    expect(uncaughtErrorText(`gone ${C1_OSC}`)).toBe('"gone \\u009d"');
  });
});
