import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import { encodeFrame, FrameDecoder } from "@seatd/protocol/frame-codec";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { pathInRoot } from "@seatd/protocol/root-folder";
import { lstatControlPath, sealControlSocket } from "../adapters/host-files/control-path.adapter.ts";
import { isWebRole } from "../web-options.policy.ts";
import type { WebAccessStore } from "./web-access.memory.ts";
import type { WebAccessMode } from "./web-access.types.ts";

const MAX_CONTROL_BYTES = 4096;
const CONTROL_TIMEOUT_MS = 15_000;
const MAX_CONTROL_PEERS = 32;
const PERMISSION_BITS_MODULUS = 512;
const PRIVATE_DIRECTORY_BITS = 448;

interface ManagementPeer {
  readonly decoder: FrameDecoder;
  deadline: ReturnType<typeof setTimeout> | undefined;
  pendingReply: Uint8Array | undefined;
  hasAnswered: boolean;
}
interface ControlOptions {
  readonly rootDir: string;
  readonly publicOrigin: string;
  readonly access: WebAccessStore;
}
type ManagementSocket = Bun.Socket<ManagementPeer>;

async function readRoleToken(rootDir: string, role: string): Promise<string> {
  if (!isWebRole(role)) {
    throw new Error("Invalid daemon role");
  }
  const file = Bun.file(pathInRoot(rootDir, `${role}.token`));
  if (file.size > MAX_CONTROL_BYTES) {
    throw new Error("Invalid daemon role token");
  }
  const token = (await file.text()).trim();
  if (token.length === 0 || token.length > MAX_CONTROL_BYTES) {
    throw new Error("Invalid daemon role token");
  }
  return token;
}
function readErrorCode(error: unknown): unknown {
  if (typeof error === "object" && error !== null && "code" in error) {
    return error.code;
  }
  return undefined;
}
function hasLiveManagementSocket(path: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    let isSettled = false;
    let probe: Bun.Socket<undefined> | undefined;
    const settle = (
      outcome: { readonly ok: true; readonly isLive: boolean } | { readonly ok: false },
    ): void => {
      if (isSettled) {
        return;
      }
      isSettled = true;
      clearTimeout(deadline);
      probe?.terminate();
      if (outcome.ok) {
        resolve(outcome.isLive);
      } else {
        reject(new Error("Cannot establish whether the web management socket is stale"));
      }
    };
    const settleConnectFailure = (error: unknown): void => {
      if (["ECONNREFUSED", "ENOENT"].includes(String(readErrorCode(error)))) {
        settle({ ok: true, isLive: false });
      } else {
        settle({ ok: false });
      }
    };
    const deadline = setTimeout(() => settle({ ok: true, isLive: true }), CONTROL_TIMEOUT_MS);
    void Bun.connect<undefined>({
      unix: path,
      socket: {
        open(existing: Bun.Socket<undefined>): void {
          probe = existing;
          settle({ ok: true, isLive: true });
        },
        data(): void {
          /* Liveness probe; no protocol exchange. */
        },
        connectError(_socket: Bun.Socket<undefined>, error: Error): void {
          settleConnectFailure(error);
        },
      },
    }).then(
      (existing: Bun.Socket<undefined>) => {
        probe = existing;
        settle({ ok: true, isLive: true });
      },
      (error: unknown) => settleConnectFailure(error),
    );
  });
}
async function settleControlPath(rootDir: string): Promise<void> {
  const stats = await lstatControlPath(rootDir);
  if (
    stats === undefined ||
    stats.isSymbolicLink ||
    !stats.isDirectory ||
    stats.uid !== process.geteuid?.() ||
    stats.mode % PERMISSION_BITS_MODULUS !== PRIVATE_DIRECTORY_BITS
  ) {
    throw new Error("seatd-web requires an existing owner-only 0700 daemon root");
  }
  const path = `${rootDir}/web.sock`;
  const socketStats = await lstatControlPath(path);
  if (socketStats === undefined) {
    return;
  }
  if (socketStats.isSymbolicLink || !socketStats.isSocket || socketStats.uid !== stats.uid) {
    throw new Error("Refusing to replace the web management path");
  }
  if (await hasLiveManagementSocket(path)) {
    throw new Error("seatd-web is already running for this root");
  }
  await Bun.file(path).delete();
}
async function answerControl(payload: JsonValue, options: ControlOptions): Promise<JsonObject> {
  if (!isJsonObjectValue(payload)) {
    throw new Error("Invalid web management request");
  }
  if (payload.action === "revoke") {
    return { revoked: options.access.revoke() };
  }
  if (
    payload.action !== "link" ||
    typeof payload.role !== "string" ||
    typeof payload.isControl !== "boolean"
  ) {
    throw new Error("Invalid web invitation request");
  }
  await readRoleToken(options.rootDir, payload.role);
  let mode: WebAccessMode = "watch";
  if (payload.isControl === true) {
    mode = "control";
  }
  const invitation = options.access.invite(payload.role, mode);
  return {
    url: `${options.publicOrigin}/#code=${invitation.credential}`,
    expiresAt: invitation.expiresAt,
    mode: invitation.mode,
    role: invitation.role,
  };
}
function flushReply(peer: ManagementSocket): void {
  const pending = peer.data.pendingReply;
  if (pending === undefined) {
    return;
  }
  try {
    const written = peer.write(pending);
    if (written < 0) {
      peer.data.pendingReply = undefined;
      peer.terminate();
      return;
    }
    if (written < pending.byteLength) {
      peer.data.pendingReply = pending.subarray(written);
      return;
    }
    peer.data.pendingReply = undefined;
    peer.end();
  } catch {
    peer.data.pendingReply = undefined;
    peer.terminate();
  }
}
function reply(peer: ManagementSocket, payload: JsonObject): void {
  const encoded = encodeFrame(payload);
  if (!encoded.ok) {
    peer.terminate();
    return;
  }
  peer.data.pendingReply = encoded.value;
  flushReply(peer);
}
function receiveControl(peer: ManagementSocket, chunk: Uint8Array, options: ControlOptions): void {
  const state = peer.data;
  if (state.hasAnswered || chunk.byteLength + state.decoder.bufferedByteLength > MAX_CONTROL_BYTES) {
    peer.terminate();
    return;
  }
  const decoded = state.decoder.push(chunk);
  const [frame] = decoded.frames;
  if (decoded.hasHitFrameCap || frame?.kind === "malformed") {
    peer.terminate();
    return;
  }
  if (frame?.kind !== "payload") {
    return;
  }
  state.hasAnswered = true;
  void answerControl(frame.payload, options).then(
    (result: JsonObject) => reply(peer, { ok: true, result }),
    (error: unknown) => {
      let reason = "Web management request failed";
      if (error instanceof Error) {
        reason = error.message;
      }
      reply(peer, { ok: false, reason });
    },
  );
}
function createControlHandlers(
  options: ControlOptions,
  peers: Set<ManagementSocket>,
): Bun.SocketHandler<ManagementPeer> {
  return {
    open(peer: ManagementSocket): void {
      peer.data = {
        decoder: new FrameDecoder({ maxFramesPerPush: 1 }),
        deadline: undefined,
        pendingReply: undefined,
        hasAnswered: false,
      };
      if (peers.size >= MAX_CONTROL_PEERS) {
        peer.terminate();
        return;
      }
      peers.add(peer);
      peer.data.deadline = setTimeout(() => peer.terminate(), CONTROL_TIMEOUT_MS);
    },
    data: (peer: ManagementSocket, chunk: Uint8Array): void => receiveControl(peer, chunk, options),
    drain: (peer: ManagementSocket): void => flushReply(peer),
    close(peer: ManagementSocket): void {
      clearTimeout(peer.data.deadline);
      peers.delete(peer);
    },
    error: (peer: ManagementSocket): void => peer.terminate(),
  };
}
async function startWebControl(options: ControlOptions): Promise<{ stop(): Promise<void> }> {
  await settleControlPath(options.rootDir);
  const peers = new Set<ManagementSocket>();
  const path = `${options.rootDir}/web.sock`;
  const listener = Bun.listen<ManagementPeer>({ unix: path, socket: createControlHandlers(options, peers) });
  try {
    await sealControlSocket(path);
  } catch (error) {
    listener.stop(true);
    await Bun.file(path)
      .delete()
      .catch(() => undefined);
    throw error;
  }
  return {
    async stop(): Promise<void> {
      listener.stop(true);
      for (const peer of peers) {
        peer.terminate();
      }
      await Bun.file(path)
        .delete()
        .catch(() => undefined);
    },
  };
}

export { readRoleToken, startWebControl };
