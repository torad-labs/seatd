import { createSeatdClient, type SeatdClient } from "@seatd/client/seatd-client";
import { encodeFrame, FrameDecoder } from "@seatd/protocol/frame-codec";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { parseWorkspaceEdit } from "@seatd/protocol/verb-workspace";
import type { Workspace } from "@seatd/protocol/workspace.types";
import { editWorkspace } from "@seatd/protocol/workspace-edit";
import { fieldsOf, textOf } from "../session/_stand-in-wire.ts";

const TOKEN_LENGTH = 64;
const ACCEPTED: JsonValue = { ok: true, result: {} };
const INITIAL_WORKSPACE: Workspace = {
  id: "workspace",
  name: "native",
  revision: 1,
  windows: [
    {
      id: "window",
      name: "main",
      root: {
        kind: "split",
        id: "split",
        axis: "horizontal",
        ratio: 0.5,
        first: { kind: "pane", id: "left-pane", seat: "left" },
        second: { kind: "pane", id: "right-pane", seat: "right" },
      },
    },
  ],
  layouts: [],
};
interface Peer {
  readonly decoder: FrameDecoder;
  readonly socket: Bun.Socket<undefined>;
  seat: string | undefined;
  isScoped: boolean;
}
function send(peer: Peer, payload: JsonValue): void {
  const frame = encodeFrame(payload);
  if (!frame.ok) {
    throw new Error(JSON.stringify(frame.error));
  }
  peer.socket.write(frame.value);
}
function snapshot(workspace: Workspace): JsonValue {
  const serialized: JsonValue = JSON.parse(JSON.stringify(workspace));
  return serialized;
}
function paint(peer: Peer): void {
  send(peer, {
    type: "event",
    event: "output",
    seat: peer.seat ?? "",
    data: `\u001b[H\u001b[2J${peer.seat ?? ""} ready`,
    viewportPaint: "complete",
    viewportInput: { col: 0, row: 0, mouseEncoding: "sgr" },
    // The client associates the acknowledged local viewport generation with this event.
  });
}
/**
 * A status reply whose activity says `assessed` the way the daemon does: the evidence carries the assessed word,
 * and protocol 1's `state` reports an unknown assessment as working.
 */
function status(seat: string, assessed: string | undefined): JsonValue {
  let activity: JsonValue = null;
  if (assessed !== undefined) {
    let state = assessed;
    if (assessed === "unknown") {
      state = "working";
    }
    const evidence = {
      state: assessed,
      reason: "the test said so",
      coverage: "tree",
      sampledAt: Date.now(),
      processCount: 1,
      cpuDeltaTicks: null,
      terminalInputCount: 0,
      uncertainties: [],
    };
    activity = { state, source: "process", observedAt: Date.now(), lastOutputAt: null, evidence };
  }
  return {
    ok: true,
    result: {
      seat,
      activity,
      process: { pid: 1, hasExited: false, exitCode: null, signal: null },
      processSource: "process",
      screen: null,
      screenSource: "none",
      episode: null,
      episodeSource: "none",
      declaration: null,
      declarationSource: "none",
      lastAssistant: { text: "", source: "none" },
    },
  };
}
/**
 * A multi-connection socket edge with ordered status/edit replies that can share one read. It offers
 * `subscribe-events` only when a test lists it, and then publishes what a test hands `publish`.
 */
class WorkspaceDaemon implements Disposable {
  workspace: Workspace = INITIAL_WORKSPACE;
  capabilities: string[] = [];
  /** Each seat's assessed activity as `status` reports it; a seat not here reports none. */
  readonly activities = new Map<string, string>();
  readonly requests: JsonObject[] = [];
  readonly writes: Array<{ readonly seat: string; readonly text: string }> = [];
  readonly heldStatuses: Array<() => void> = [];
  readonly state: { shouldHoldStatuses: boolean; subscribes: "answer" | "hold" | "refuse" | "disconnect" } = {
    shouldHoldStatuses: false,
    subscribes: "answer",
  };
  /** Subscribes held while `subscribes` is `hold`, each answered by calling it. */
  readonly heldSubscribes: Array<() => void> = [];
  private readonly heldEdits: Array<() => void> = [];
  private readonly peers = new Map<Bun.Socket<undefined>, Peer>();
  private readonly socketPath = `/tmp/seatd-workspace-${crypto.randomUUID()}.sock`;
  private readonly server = Bun.listen({
    unix: this.socketPath,
    socket: {
      binaryType: "uint8array",
      open: (socket: Bun.Socket<undefined>): void => {
        this.peers.set(socket, { socket, decoder: new FrameDecoder(), seat: undefined, isScoped: false });
      },
      data: (socket: Bun.Socket<undefined>, bytes: Uint8Array): void => {
        const peer = this.peers.get(socket);
        if (peer === undefined) {
          return;
        }
        for (const frame of peer.decoder.push(bytes).frames) {
          if (frame.kind === "payload") {
            this.answer(peer, fieldsOf(frame.payload));
          }
        }
      },
      close: (socket: Bun.Socket<undefined>): void => {
        this.peers.delete(socket);
      },
    },
  });
  async open(): Promise<SeatdClient> {
    const opened = await createSeatdClient({ socketPath: this.socketPath, token: "a".repeat(TOKEN_LENGTH) });
    if (!opened.ok) {
      throw new Error(opened.error.reason);
    }
    return opened.value;
  }
  releaseStatuses(): void {
    this.state.shouldHoldStatuses = false;
    for (const reply of [...this.heldStatuses.splice(0), ...this.heldEdits.splice(0)]) {
      reply();
    }
  }
  drop(seat: string): void {
    for (const peer of this.peers.values()) {
      if (peer.seat === seat) {
        peer.socket.end();
      }
    }
  }
  /** The connections open now, of every kind. */
  get connections(): number {
    return this.peers.size;
  }
  /** Ends every `subscribe-events` stream, as a daemon restart would. */
  endStreams(): void {
    for (const peer of this.peers.values()) {
      if (peer.isScoped) {
        peer.socket.end();
      }
    }
  }
  /** The `subscribe-events` streams open now. */
  get scopedStreams(): number {
    return [...this.peers.values()].filter((peer) => peer.isScoped).length;
  }
  /** Sends one scoped event to every `subscribe-events` stream. */
  publish(event: JsonObject): void {
    for (const peer of this.peers.values()) {
      if (peer.isScoped) {
        send(peer, { type: "event", ...event });
      }
    }
  }
  [Symbol.dispose](): void {
    this.server.stop(true);
  }
  private answer(peer: Peer, request: JsonObject): void {
    if (typeof request.token === "string") {
      send(peer, {
        ok: true,
        result: {
          authenticated: true,
          protocolVersion: 1,
          capabilities: this.capabilities,
          writeEnc: ["latin1"],
        },
      });
      return;
    }
    this.requests.push(request);
    const args = fieldsOf(request.args);
    switch (request.verb) {
      case "attach":
        peer.seat = textOf(args.seat);
        send(peer, {
          ok: true,
          result: { attached: true, seat: peer.seat, viewport: args.viewport ?? null, writeEnc: ["latin1"] },
        });
        break;
      case "resize":
        send(peer, ACCEPTED);
        paint(peer);
        break;
      case "workspaceGet":
        send(peer, { ok: true, result: { workspace: snapshot(this.workspace) } });
        break;
      case "subscribeEvents":
        this.subscribe(peer);
        break;
      case "status": {
        const seat = textOf(args.seat);
        const reply = (): void => send(peer, status(seat, this.activities.get(seat)));
        if (this.state.shouldHoldStatuses) {
          this.heldStatuses.push(reply);
        } else {
          reply();
        }
        break;
      }
      case "workspaceEdit": {
        this.edit(peer, args);
        break;
      }
      case "write": {
        const bytes = textOf(args.bytes);
        const raw = Uint8Array.from(bytes, (character) => character.charCodeAt(0));
        this.writes.push({ seat: textOf(args.seat), text: new TextDecoder().decode(raw) });
        send(peer, ACCEPTED);
        break;
      }
      default:
        send(peer, { ok: false, error: "MALFORMED", reason: "unsupported test request" });
    }
  }
  private subscribe(peer: Peer): void {
    if (this.state.subscribes === "disconnect") {
      this.state.subscribes = "answer";
      peer.socket.end();
      return;
    }
    if (this.state.subscribes === "refuse") {
      send(peer, { ok: false, error: "BACKEND_DENIED", reason: "scoped observer limit reached" });
      return;
    }
    const reply = (): void => {
      peer.isScoped = true;
      send(peer, { ok: true, result: { subscribed: true, scope: "all" } });
    };
    if (this.state.subscribes === "hold") {
      this.heldSubscribes.push(reply);
    } else {
      reply();
    }
  }
  private edit(peer: Peer, args: JsonObject): void {
    const parsed = parseWorkspaceEdit(args);
    if (!parsed.ok) {
      throw new Error(parsed.error.reason);
    }
    const edited = editWorkspace(this.workspace, {
      edit: parsed.value.edit,
      ids: { paneId: "new-pane", windowId: "new-window", splitId: "new-split" },
    });
    if (!edited.ok) {
      throw new Error(edited.error.reason);
    }
    this.workspace = edited.value;
    const reply = (): void => send(peer, { ok: true, result: { workspace: snapshot(edited.value) } });
    if (this.state.shouldHoldStatuses) {
      this.heldEdits.push(reply);
    } else {
      reply();
    }
  }
}
function startWorkspaceDaemon(): WorkspaceDaemon {
  return new WorkspaceDaemon();
}

export { startWorkspaceDaemon };
