import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import { encodeFrame, FrameDecoder } from "@seatd/protocol/frame-codec";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { MANAGED_CAPABILITY, MANAGED_UNKNOWN_LAUNCH } from "@seatd/protocol/managed-pipes";
import { publish } from "../adapters/host-files/program-files.adapter.ts";
import { programTransport } from "../control/program-mux.adapter.ts";
import type { Respond } from "../control/socket.adapter.ts";

const TOKEN_LENGTH = 64;
/** The host's token, as the stand-in publishes it. */
const HOST_TOKEN: string = "a".repeat(TOKEN_LENGTH);

/** What the stand-in says to a launch; undefined hangs up, so the reply is lost. */
type OnLaunch = (args: JsonObject) => JsonValue | undefined;

function record(asked: JsonObject[], args: JsonObject): void {
  if (args.op !== "peerAuthority") {
    asked.push(args);
  }
}
function send(socket: Bun.Socket<undefined>, payload: JsonValue): void {
  const frame = encodeFrame(payload);
  if (!frame.ok || socket.write(frame.value) !== frame.value.length) {
    throw new Error("the stand-in could not answer");
  }
}

interface StandInOptions {
  readonly program?: Respond;
  readonly socketPath?: string;
  readonly stallOp?: string;
  readonly undefined?: OnLaunch;
  readonly launch?: OnLaunch;
  readonly lookup?: OnLaunch;
  readonly reserve?: OnLaunch;
  readonly release?: OnLaunch;
  readonly inspect?: OnLaunch;
  readonly lineage?: OnLaunch;
  readonly peerAuthority?: OnLaunch;
  readonly cancel?: OnLaunch;
  readonly archive?: OnLaunch;
  readonly retire?: OnLaunch;
}

function responses(
  overrides: Omit<StandInOptions, "program" | "socketPath" | "stallOp">,
): Readonly<Record<string, OnLaunch>> {
  return {
    reserve: ({ bundle = "", ids = [] }: JsonObject) => ({
      ok: true,
      result: { bundle, ids, released: false },
    }),
    release: ({ bundle = "" }: JsonObject) => ({
      ok: true,
      result: { bundle, ids: ["any"], released: true },
    }),
    inspect: () => ({ ok: false, error: "BACKEND_DENIED", reason: MANAGED_UNKNOWN_LAUNCH }),
    peerAuthority: () => ({ ok: true, result: { isAllowed: true } }),
    ...overrides,
  };
}

function answerLaunch(
  socket: Bun.Socket<undefined>,
  args: JsonObject,
  dispatch: {
    readonly asked: JsonObject[];
    readonly answers: Readonly<Record<string, OnLaunch>>;
    readonly stallOp: string | undefined;
  },
): void {
  record(dispatch.asked, args);
  const { op = "undefined" } = args;
  let reply: JsonValue | undefined;
  if (typeof op === "string") {
    reply = dispatch.answers[op]?.(args);
  }
  if (dispatch.stallOp !== undefined && op === dispatch.stallOp) {
    return;
  }
  if (reply === undefined) {
    socket.terminate();
    return;
  }
  send(socket, reply);
}

/** A daemon's socket: it reserves and releases, knows no launch by its key, and answers one as the test says. */
function standIn(
  root: string,
  advertised: readonly string[],
  options: StandInOptions,
): Disposable & { readonly asked: JsonObject[] } {
  // An empty hello explicitly models a daemon without peer checks.
  const capabilities = new Set(advertised);
  if (advertised.length > 0) {
    capabilities.add(MANAGED_CAPABILITY.peerAuthority);
  }
  const asked: JsonObject[] = [];
  const { program, socketPath, stallOp, ...overrides } = options;
  const answers = responses(overrides);
  publish(`${root}/host.token`, HOST_TOKEN);
  const decoders = new WeakMap<Bun.Socket, FrameDecoder>();
  const transport = programTransport(root);
  using resources = new DisposableStack();
  if (program !== undefined) {
    resources.use(transport.bind(program));
  }
  const listener = Bun.listen({
    unix: socketPath ?? `${root}/seatd.sock`,
    socket: transport.wrap({
      open(socket: Bun.Socket<undefined>): void {
        decoders.set(socket, new FrameDecoder());
      },
      data(socket: Bun.Socket<undefined>, bytes: Uint8Array): void {
        const decoder = decoders.get(socket);
        if (!decoder) {
          throw new Error("missing peer");
        }
        for (const frame of decoder.push(bytes).frames) {
          if (frame.kind !== "payload" || !isJsonObjectValue(frame.payload)) {
            throw new Error("the coordinator sent no request");
          }
          const { args } = frame.payload;
          if (isJsonObjectValue(args)) {
            answerLaunch(socket, args, { asked, answers, stallOp });
          } else {
            const hello = { authenticated: true, protocolVersion: 1, writeEnc: ["latin1", "base64"] };
            send(socket, { ok: true, result: { ...hello, capabilities: [...capabilities] } });
          }
        }
      },
    }),
  });
  resources.defer(() => listener.stop(true));
  return Object.assign(resources.move(), { asked });
}

export { HOST_TOKEN, standIn };
