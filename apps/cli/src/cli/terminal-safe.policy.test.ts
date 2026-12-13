import { describe, expect, test } from "bun:test";
import type { StatusResult } from "@seatd/protocol/verb-results-status";
import { PLAIN_LOOKS } from "../style/look.policy.ts";
import { styledOutput } from "../style/styled-output.policy.ts";
import { statusBlock } from "../views/status-view.policy.ts";
import { escapeControls, terminalSafeOutput, uncaughtErrorText } from "./terminal-safe.policy.ts";

const ESC = "\u001b";
const BEL = "\u0007";
const C1_OSC = "\u009d";
const C1_CSI = "\u009b";

/** What the hostile clipboard write would put on the clipboard, base64 as OSC 52 carries it. */
const CLIPBOARD_PAYLOAD = btoa("rm -rf ~");

/** A clipboard write, the way a hostile transcript would carry one. */
const OSC_52_CLIPBOARD = `${ESC}]52;c;${CLIPBOARD_PAYLOAD}${BEL}`;

/** The controls as `escapeControls` prints them: a backslash, a u, and four hex digits. */
const ESCAPED_ESC = "\\u001b";
const ESCAPED_BEL = "\\u0007";
const ESCAPED_CR = "\\u000d";
const ESCAPED_C1_OSC = "\\u009d";
const ESCAPED_C1_CSI = "\\u009b";
const ESCAPED_CLIPBOARD = `${ESCAPED_ESC}]52;c;${CLIPBOARD_PAYLOAD}${ESCAPED_BEL}`;

/** The codes that mark a control a terminal would act on. Tab and line feed are text. */
const WOMAN = "\u{1F469}";
const ZERO_WIDTH_JOINER = "\u200D";
const LAPTOP = "\u{1F4BB}";
const WOMAN_TECHNOLOGIST = `${WOMAN}${ZERO_WIDTH_JOINER}${LAPTOP}`;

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

describe("text a terminal would act on", () => {
  test("a clipboard write is printed as its escapes, readable and inert", () => {
    expect(escapeControls(`before ${OSC_52_CLIPBOARD} after`)).toBe(`before ${ESCAPED_CLIPBOARD} after`);
  });

  test("direction changes and Unicode line breaks stay visible and lossless in JSON", () => {
    for (const control of ["‮", " ", "⁩"]) {
      const name = `left${control}right`;
      const escaped = escapeControls(JSON.stringify({ name }));
      expect(escaped).not.toContain(control);
      expect(JSON.parse(escaped)).toEqual({ name });
    }
  });

  test("a C1 control is escaped as well, since a UTF-8 terminal may honor it", () => {
    expect(escapeControls(`${C1_OSC}52;c;AAAA${C1_CSI}2J`)).toBe(
      `${ESCAPED_C1_OSC}52;c;AAAA${ESCAPED_C1_CSI}2J`,
    );
    expect(escapeControls("a\u007fb")).toBe("a\\u007fb");
  });

  test("a carriage return that could overwrite the line before it is escaped", () => {
    expect(escapeControls("safe\rEVIL")).toBe(`safe${ESCAPED_CR}EVIL`);
  });

  test("a Windows line ending is a line feed, and not noise at the end of every line", () => {
    expect(escapeControls("one\r\ntwo\r\n")).toBe("one\ntwo\n");
  });
});

describe("text made of nothing but text", () => {
  test("tabs, line feeds and every kind of Unicode are left alone", () => {
    const plain = ["col\tcol\nnaïve café", "日本語", "🚀", WOMAN_TECHNOLOGIST, "ÿ \u00a0 ¡"].join(" ");
    expect(escapeControls(plain)).toBe(plain);
    expect(hasTerminalControl(plain)).toBe(false);
  });
});

describe("a --json line", () => {
  test("parses to the same value after escaping, though DEL and C1 sit raw in JSON", () => {
    const wire = { ok: true, command: "status", result: { text: `a${C1_OSC}b\u007fc${ESC}d${BEL}e` } };
    const line = JSON.stringify(wire);
    expect(hasTerminalControl(line)).toBe(true);

    const escaped = escapeControls(line);

    expect(hasTerminalControl(escaped)).toBe(false);
    expect(JSON.parse(escaped)).toEqual(wire);
  });
});

describe("what reaches the streams", () => {
  test("both are escaped, line by line", () => {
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

    output.out(`result ${ESC}[31m`);
    output.err(`failure ${BEL}`);

    expect(out).toEqual(["result \\u001b[31m"]);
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
  test("prints what Bun's report shows, message, fields, stack and cause, with a retitle in the message as escapes", () => {
    const error = Object.assign(new Error(`no seat ${ESC}]0;owned${BEL}`), {
      code: "ECONNREFUSED",
      path: "/run/seatd.sock",
      cause: new Error("the daemon closed"),
    });

    const printed = uncaughtErrorText(error);

    expect(hasTerminalControl(printed)).toBe(false);
    expect(printed).toContain("no seat \\u001b]0;owned\\u0007");
    expect(printed).toContain('code: "ECONNREFUSED"');
    expect(printed).toContain('path: "/run/seatd.sock"');
    expect(printed).toContain("the daemon closed");
    expect(printed).toContain("terminal-safe.policy.test.ts");
  });

  test("prints a thrown value that is not an error as Bun shows it, escaped", () => {
    expect(uncaughtErrorText(`gone ${C1_OSC}`)).toBe('"gone \\u009d"');
  });
});
