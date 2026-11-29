import { expect, test } from "bun:test";
import type { InboundMessage } from "@seatd/protocol/messages.types";
import { Terminal } from "@xterm/xterm";
import { until } from "../../../../cli/src/session/_fake-terminal.ts";
import { drainTransport, settled, stallTransport } from "./_connection-peer.ts";
import { liveSeat, printed, startedWorld, viewportPeer } from "./_connection-world.ts";
import { type FocusCli, focusCli, reactToFocus } from "./_focus-cli.ts";

const CSI = "\u001b[";
const FOCUS_ON = `${CSI}?1004h`;
const FOCUS_OFF = `${CSI}?1004l`;
const STALLED_WRITES = 1000;
const BLOCKED_TURNS = 300;
const FEEDBACK_LIMIT = 6;

/** Public terminal parser and data events, with no replacement for its focus-mode behavior. */
class Receiver implements Disposable {
  readonly terminal = new Terminal();
  readonly reports: string[] = [];

  constructor() {
    this.terminal.onData((bytes) => this.reports.push(bytes));
  }

  async receive(messages: readonly InboundMessage[]): Promise<void> {
    for (const message of messages) {
      if (message.kind === "event" && message.event.kind === "output") {
        await this.write(message.event.chunk ?? "");
      }
    }
  }

  write(bytes: string): Promise<void> {
    return new Promise((resolve) => this.terminal.write(bytes, resolve));
  }

  async focusState(): Promise<string | undefined> {
    await this.write(`${CSI}?1004$p`);
    return this.reports.pop();
  }

  [Symbol.dispose](): void {
    this.terminal.dispose();
  }
}

test("focus projection reports once across unchanged modes, then correctly disables and enables", async () => {
  const world = await startedWorld();
  try {
    const { seat, process } = await liveSeat(world, "focus-probe");
    await printed(process, FOCUS_ON);
    const { peer, paint } = await viewportPeer(world, seat, { shouldRestoreInputModes: true });
    using receiver = new Receiver();
    await receiver.write(paint);
    expect(receiver.reports).toEqual([`${CSI}O`]);
    await printed(process, "changed cells");
    await receiver.receive(peer.messages());
    expect(receiver.reports).toEqual([`${CSI}O`]);
    await printed(process, FOCUS_OFF);
    await receiver.receive(peer.messages());
    expect(await receiver.focusState()).toBe(`${CSI}?1004;2$y`);
    await printed(process, FOCUS_ON);
    await receiver.receive(peer.messages());
    expect(receiver.reports).toEqual([`${CSI}O`, `${CSI}O`]);
    expect(await receiver.focusState()).toBe(`${CSI}?1004;1$y`);
  } finally {
    await world.server.close();
  }
});

test("focus projection initializes each viewer and a replacement viewer independently", async () => {
  const world = await startedWorld();
  try {
    const { seat, process } = await liveSeat(world, "focus-viewers");
    await printed(process, FOCUS_ON);
    const first = await viewportPeer(world, seat, { shouldRestoreInputModes: true });
    const second = await viewportPeer(world, seat, { shouldRestoreInputModes: true });
    using a = new Receiver();
    using b = new Receiver();
    await a.write(first.paint);
    await b.write(second.paint);
    expect(a.reports).toEqual([`${CSI}O`]);
    expect(b.reports).toEqual([`${CSI}O`]);
    first.peer.connection.hooks.closed();
    await settled();
    const replacement = await viewportPeer(world, seat, { shouldRestoreInputModes: true });
    using c = new Receiver();
    await c.write(replacement.paint);
    await printed(process, "new content");
    await b.receive(second.peer.messages());
    await c.receive(replacement.peer.messages());
    expect(b.reports).toEqual([`${CSI}O`]);
    expect(c.reports).toEqual([`${CSI}O`]);
  } finally {
    await world.server.close();
  }
});

test("a focus transition rejected behind a full queue is restored once at recovery", async () => {
  const world = await startedWorld();
  try {
    const { seat, process } = await liveSeat(world, "focus-recovery");
    const { peer, paint } = await viewportPeer(world, seat, { shouldRestoreInputModes: true });
    using receiver = new Receiver();
    await receiver.write(FOCUS_ON);
    receiver.reports.length = 0;
    await receiver.write(paint);
    expect(await receiver.focusState()).toBe(`${CSI}?1004;2$y`);
    stallTransport(peer, STALLED_WRITES);
    for (let turn = 0; turn < BLOCKED_TURNS; turn += 1) {
      await printed(process, `\rturn ${turn}`);
    }
    await printed(process, FOCUS_ON);
    drainTransport(peer);
    await settled();
    await receiver.receive(peer.messages());
    expect(receiver.reports).toEqual([`${CSI}O`]);
    expect(await receiver.focusState()).toBe(`${CSI}?1004;1$y`);
    await printed(process, " after recovery");
    await receiver.receive(peer.messages());
    expect(receiver.reports).toEqual([`${CSI}O`]);
  } finally {
    await world.server.close();
  }
});

test("an opted-in client's literal focus feedback settles instead of driving a repaint loop", async () => {
  const world = await startedWorld();
  try {
    const { seat, process } = await liveSeat(world, "focus-feedback");
    await printed(process, FOCUS_ON);
    const { peer, paint } = await viewportPeer(world, seat, { shouldRestoreInputModes: true });
    using receiver = new Receiver();
    await receiver.write(paint);
    let sent = 0;
    for (let turn = 0; turn < FEEDBACK_LIMIT && sent < receiver.reports.length; turn += 1) {
      const bytes = receiver.reports[sent] ?? "";
      sent += 1;
      peer.verb("write", { seat, bytes });
      await settled();
      // A terminal application redraws in response to its focus notification.
      await printed(process, `\rfocus reaction ${turn}`);
      await receiver.receive(peer.messages());
    }
    expect(receiver.reports).toEqual([`${CSI}O`]);
    expect(process.written.map((bytes) => new TextDecoder().decode(bytes))).toEqual([`${CSI}O`]);
    expect(peer.unreadCount()).toBe(0);
  } finally {
    await world.server.close();
  }
});

test("the native CLI settles generated focus feedback and preserves actual focus reports and split paste", async () => {
  const world = await startedWorld();
  let cli: FocusCli | undefined;
  try {
    const { seat, process } = await liveSeat(world, "native-focus");
    await printed(process, FOCUS_ON);
    using receiver = new Receiver();
    cli = await focusCli(world, seat, receiver.terminal);
    await cli.render();
    await reactToFocus(process, cli, receiver.reports);
    expect(receiver.reports).toEqual([`${CSI}O`]);
    const transitions = `${CSI}I${CSI}I${CSI}O`;
    receiver.terminal.input(transitions);
    cli.tty.type(`${CSI}20`);
    cli.tty.type(`0~literal${CSI}I${CSI}<0;2;3M${CSI}20`);
    cli.tty.type("1~");
    const pasted = `${CSI}200~literal${CSI}I${CSI}<0;2;3M${CSI}201~`;
    const expected = `${CSI}O${transitions}${pasted}`;
    const typed = (): string => process.written.map((bytes) => new TextDecoder().decode(bytes)).join("");
    await until(() => typed() === expected, "the literal focus transitions and complete paste");
    expect(typed()).toBe(expected);
  } finally {
    await cli?.stop();
    await world.server.close();
  }
});
