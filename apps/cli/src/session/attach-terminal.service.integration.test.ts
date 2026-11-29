import { describe, expect, test } from "bun:test";
import { ofThisPlatform } from "@seatd/host/_platform-tests";
import { until } from "./_fake-terminal.ts";
import { TERMINAL_RESTORE } from "./terminal-restore.policy.ts";

/**
 * The attach session in a child process on a pseudo-terminal of its own, with the real terminal adapter,
 * the real client and a stand-in daemon, so what a signal does to a real terminal shows.
 */

/**
 * termios `c_lflag` ICANON: set while the terminal is cooked, clear while it is raw. Its bit is each platform's own:
 * Linux's 0o2 is ECHOE on macOS, where ICANON is 0o400 (0x100), which raw mode leaves set.
 */
const Icanon = ofThisPlatform({ linux: 0o2, darwin: 0o400 });

const TERMINAL_COLS = 80;
const TERMINAL_ROWS = 24;
const CHILD_TEST_TIMEOUT_MS = 10_000;
const DETACHED_LINE = "[detached (from seat s1)]";
const ESC = "\u001b";
const BRACKETED_PASTE_ON = `${ESC}[?2004h`;
const BRACKETED_PASTE_OFF = `${ESC}[?2004l`;
const APPLICATION_INPUT_ON = `${ESC}[?1;9;1004h${ESC}=${ESC}[20h`;

function pathOf(relative: string): string {
  return Bun.fileURLToPath(new URL(relative, import.meta.url));
}

/** What the child runs: attach to a stand-in daemon on the pseudo-terminal, then say how the attach ended. */
function attachScript(): string {
  return [
    'import { createSeatdClient } from "@seatd/client/seatd-client";',
    `import { createTtyAdapter } from ${JSON.stringify(pathOf("../adapters/tty/tty.adapter.ts"))};`,
    `import { startStandInDaemon } from ${JSON.stringify(pathOf("./_stand-in-daemon.ts"))};`,
    `import { standInSocketPath } from ${JSON.stringify(pathOf("./_stand-in-wire.ts"))};`,
    `import { teardownLine } from ${JSON.stringify(pathOf("./attach-end.policy.ts"))};`,
    `import { runAttachSession } from ${JSON.stringify(pathOf("./attach-session.service.ts"))};`,
    "const daemon = startStandInDaemon(standInSocketPath());",
    'const opened = await createSeatdClient({ socketPath: daemon.socketPath, token: "a".repeat(64) });',
    "if (!opened.ok) throw new Error(opened.error.reason);",
    'const ack = await opened.value.attach({ seat: "s1" });',
    "if (!ack.ok) throw new Error(ack.error.reason);",
    'const session = runAttachSession({ seat: "s1", client: opened.value, tty: createTtyAdapter(), prefixChar: "\\u0001",',
    "  isViewport: false, writeEncodings: ack.value.writeEncodings, isSafeRender: false });",
    `daemon.output(${JSON.stringify(BRACKETED_PASTE_ON)});`,
    `daemon.output(${JSON.stringify(APPLICATION_INPUT_ON)});`,
    "const end = await session;",
    'console.error("input-base64:" + btoa(daemon.writes.map(write => write.bytes).join("")));',
    'console.error(teardownLine("s1", end));',
    "daemon.stop();",
    'process.exit(end.cause === "lost" ? 1 : 0);',
  ].join("\n");
}

test(
  "local selection and multiline paste work through the real raw terminal adapter",
  async () => {
    let printed = "";
    const terminal = new Bun.Terminal({
      cols: TERMINAL_COLS,
      rows: TERMINAL_ROWS,
      data: (_terminal: Bun.Terminal, bytes: Uint8Array): void => {
        printed += new TextDecoder().decode(bytes);
      },
    });
    const child = Bun.spawn([process.execPath, "-e", attachScript()], { terminal, cwd: pathOf("../..") });
    try {
      await until(() => printed.includes(BRACKETED_PASTE_ON), "the seat to enable bracketed paste");
      terminal.write("\u0001[");
      await until(() => printed.includes(`${ESC}[?1002l`), "terminal selection enabled");
      terminal.write(`${ESC}[Aignored\u0001]`);
      const paste = `${ESC}[200~copied text\n\u0001d${ESC}[<64;2;3M${ESC}[201~`;
      terminal.write(paste);
      terminal.write("\u0001d");
      expect(await child.exited).toBe(0);
      // The child's last lines can reach the terminal after its exit is seen, so wait for the line printed last.
      await until(() => printed.includes(DETACHED_LINE), "the attach's last line to reach the terminal");
      expect(printed).toContain(`input-base64:${btoa(paste)}`);
      expect(printed).toContain(TERMINAL_RESTORE);
      expect(terminal.localFlags & Icanon).toBe(Icanon);
    } finally {
      child.kill();
      await child.exited;
      terminal.close();
    }
  },
  CHILD_TEST_TIMEOUT_MS,
);

describe("a real terminal", () => {
  test(
    "a hangup signal detaches and leaves the terminal cooked",
    async () => {
      let printed = "";
      const terminal = new Bun.Terminal({
        cols: TERMINAL_COLS,
        rows: TERMINAL_ROWS,
        data: (_terminal: Bun.Terminal, bytes: Uint8Array): void => {
          printed += new TextDecoder().decode(bytes);
        },
      });
      try {
        // Run from the attach app, so the workspace package resolves as it does for the app itself.
        const child = Bun.spawn([process.execPath, "-e", attachScript()], { terminal, cwd: pathOf("../..") });
        await until(() => (terminal.localFlags & Icanon) === 0, "the child to enter raw mode");
        await until(() => printed.includes(BRACKETED_PASTE_ON), "the seat to enable bracketed paste");
        child.kill("SIGHUP");
        expect(await child.exited).toBe(0);
        expect(terminal.localFlags & Icanon).toBe(Icanon);
        // As in the test above, the child's last lines can reach the terminal after its exit is seen. A whole check
        // of 24b233c in the check machine, on November 18, 2026, read them before they arrived.
        await until(() => printed.includes(DETACHED_LINE), "the attach's last line to reach the terminal");
        // The restore reached the terminal whole, and ahead of the line that says why the attach ended.
        expect(printed).toContain(TERMINAL_RESTORE);
        expect(printed.indexOf(TERMINAL_RESTORE)).toBeLessThan(printed.indexOf(DETACHED_LINE));
        expect(printed.lastIndexOf(BRACKETED_PASTE_OFF)).toBeGreaterThan(printed.indexOf(BRACKETED_PASTE_ON));
        expect(printed.lastIndexOf(BRACKETED_PASTE_OFF)).toBeLessThan(printed.indexOf(DETACHED_LINE));
        expect(printed).toContain(APPLICATION_INPUT_ON);
        expect(printed.lastIndexOf(`${ESC}[?1;1004l`)).toBeGreaterThan(printed.indexOf(APPLICATION_INPUT_ON));
        expect(printed.lastIndexOf(`${ESC}>`)).toBeGreaterThan(printed.indexOf(APPLICATION_INPUT_ON));
        expect(printed.lastIndexOf(`${ESC}[20l`)).toBeGreaterThan(printed.indexOf(APPLICATION_INPUT_ON));
      } finally {
        terminal.close();
      }
    },
    CHILD_TEST_TIMEOUT_MS,
  );
});
