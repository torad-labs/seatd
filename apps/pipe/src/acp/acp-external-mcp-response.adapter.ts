import type { JsonRecord, JsonValue } from "./acp.types.ts";
import { isJsonRecord } from "./acp-json.policy.ts";

const MAX_DISCOVERY_BYTES = 4_194_304;
const EVENT_CONTENT_TYPE = "text/event-stream";
const EVENT_END = /\r?\n\r?\n/u;
const LINE_END = /\r?\n/u;
const LEADING_SPACE = /^ /u;

interface DiscoveryReader {
  readonly decoder: TextDecoder;
  readonly id: JsonValue | undefined;
  readonly isSse: boolean;
  buffer: string;
  bytes: number;
}

function rpcReplyOf(text: string, id: JsonValue | undefined): JsonRecord | undefined {
  const parsed: unknown = JSON.parse(text);
  if (isJsonRecord(parsed) && parsed.id === id) {
    return parsed;
  }
  return undefined;
}

function dataOfEvent(event: string): string {
  const lines = event.split(LINE_END);
  const kind = lines
    .find((line) => line.startsWith("event:"))
    ?.slice("event:".length)
    .trim();
  if (kind !== undefined && kind !== "" && kind !== "message") {
    return "";
  }
  return lines
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice("data:".length).replace(LEADING_SPACE, ""))
    .join("\n");
}

function takeEventReply(state: DiscoveryReader): JsonRecord | undefined {
  let boundary = EVENT_END.exec(state.buffer);
  while (boundary !== null) {
    const payload = dataOfEvent(state.buffer.slice(0, boundary.index));
    state.buffer = state.buffer.slice(boundary.index + boundary[0].length);
    if (payload.length > 0) {
      const reply = rpcReplyOf(payload, state.id);
      if (reply !== undefined) {
        return reply;
      }
    }
    boundary = EVENT_END.exec(state.buffer);
  }
  return undefined;
}

function readChunk(state: DiscoveryReader, chunk: Uint8Array): JsonRecord | undefined {
  state.bytes += chunk.byteLength;
  if (state.bytes > MAX_DISCOVERY_BYTES) {
    throw new Error("MCP discovery reply exceeds the bridge frame limit");
  }
  state.buffer += state.decoder.decode(chunk, { stream: true });
  if (state.isSse) {
    return takeEventReply(state);
  }
  return undefined;
}

/** Reads just the matching reply; leaving the stream iterator cancels later SSE events. */
async function readMcpRpc(response: Response, id: JsonValue | undefined): Promise<JsonRecord | undefined> {
  if (id === undefined || response.body === null) {
    return undefined;
  }
  const state: DiscoveryReader = {
    id,
    decoder: new TextDecoder(),
    isSse: response.headers.get("content-type")?.toLowerCase().startsWith(EVENT_CONTENT_TYPE) === true,
    buffer: "",
    bytes: 0,
  };
  for await (const chunk of response.body) {
    const reply = readChunk(state, chunk);
    if (reply !== undefined) {
      return reply;
    }
  }
  const tail = state.buffer + state.decoder.decode();
  if (!state.isSse && tail.length > 0) {
    return rpcReplyOf(tail, id);
  }
  return undefined;
}

/** Inspect the matching reply before agy can complete the call. Forward every SSE event and byte unchanged. */
function observeMcpRpc(
  response: Response,
  id: JsonValue | undefined,
  { observe, log }: { observe(reply: JsonRecord): void; log(line: string): void },
): Response {
  if (!response.ok || response.body === null) {
    return response;
  }
  const state: DiscoveryReader = {
    id,
    decoder: new TextDecoder(),
    buffer: "",
    bytes: 0,
    isSse: response.headers.get("content-type")?.toLowerCase().startsWith(EVENT_CONTENT_TYPE) === true,
  };
  let done = false;
  function inspect(read: () => JsonRecord | undefined): void {
    if (done) {
      return;
    }
    try {
      const reply = read();
      if (reply !== undefined) {
        done = true;
        observe(reply);
      }
    } catch (error: unknown) {
      done = true;
      if (error instanceof SyntaxError) {
        log("seatd-pipe: invalid JSON in external MCP app reply");
      } else {
        log("seatd-pipe: external MCP app reply could not be decoded");
      }
    }
  }
  const stream = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk: Uint8Array, controller: TransformStreamDefaultController<Uint8Array>): void {
        inspect(() => readChunk(state, chunk));
        controller.enqueue(chunk);
      },
      flush(): void {
        if (!state.isSse) {
          inspect(() => rpcReplyOf(state.buffer + state.decoder.decode(), id));
        }
      },
    }),
  );
  return new Response(stream, response);
}

export { observeMcpRpc, readMcpRpc };
