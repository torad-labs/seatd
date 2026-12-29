import { afterEach, beforeEach, expect, test } from "bun:test";
import { RioScreen } from "@seatd/screen-engine";
import { createFakeTerminal, type FakeTerminal, until } from "../session/_fake-terminal.ts";
import { startWorkspaceDaemon } from "./_workspace-daemon.ts";
import { runWorkspaceSession } from "./workspace-session.service.ts";

/*
 * Keys typed ahead of a workspace prompt: what one read holds after a prompt's Enter goes, once the prompt's action is
 * done, where a person typing slowly would have sent it.
 */

const PREFIX = "\u0001";

let daemon: ReturnType<typeof startWorkspaceDaemon>;
let screen: RioScreen;
let tty: FakeTerminal;
let ended: Promise<void>;

beforeEach(async () => {
  daemon = startWorkspaceDaemon();
  screen = new RioScreen({ cols: 80, rows: 24 });
  tty = createFakeTerminal({ onOutput: (bytes: string) => screen.feed(new TextEncoder().encode(bytes)) });
  ended = runWorkspaceSession({
    workspace: daemon.workspace,
    client: await daemon.open(),
    tty,
    prefix: PREFIX,
    isReadOnly: false,
    environment: {
      cwd: "/tmp",
      env: {},
      isStdinTty: true,
      readStdin: async () => "",
      output: { out: () => undefined, err: () => undefined },
    },
    open: () => daemon.open(),
  });
  await until(
    () => screen.frame().includes("left ready") && screen.frame().includes("right ready"),
    "both panes",
  );
});

afterEach(async () => {
  tty.signal();
  await ended;
  screen[Symbol.dispose]();
  daemon[Symbol.dispose]();
});

test("keys pasted after a pane removal, and those typed while it runs, reach the pane left, in order", async () => {
  tty.type(`${PREFIX}xyes\rfirst `);
  tty.type("second");

  const written = (): string => daemon.writes.map((write) => write.text).join("");
  await until(() => written().length >= "first second".length, "the keys typed ahead");
  expect(written()).toBe("first second");
  expect(new Set(daemon.writes.map((write) => write.seat))).toEqual(new Set(["right"]));
});

test("a new window's name and seat typed in one read answer its two prompts", async () => {
  tty.type(`${PREFIX}cextra\rright\r`);

  await until(() => daemon.workspace.windows.length === 2, "the new window");
  expect(daemon.workspace.windows[1]).toMatchObject({ name: "extra", root: { kind: "pane", seat: "right" } });
  expect(daemon.writes).toEqual([]);
});
