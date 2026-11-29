import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import { type DecodedFrame, FrameDecoder } from "@seatd/protocol/frame-codec";
import type { Page } from "playwright";

interface NavigationRequest {
  readonly verb: string;
  readonly seat: string | undefined;
}

function navigationRequest(frame: DecodedFrame): NavigationRequest | undefined {
  if (frame.kind !== "payload" || !isJsonObjectValue(frame.payload)) {
    return undefined;
  }
  const { verb, args } = frame.payload;
  if (typeof verb !== "string") {
    return undefined;
  }
  let seat: string | undefined;
  if (isJsonObjectValue(args) && typeof args.seat === "string") {
    ({ seat } = args);
  }
  return { verb, seat };
}

/** Observe real outgoing frames without routing, filtering or retaining authentication payloads. */
function navigationRequests(page: Page): readonly NavigationRequest[] {
  const requests: NavigationRequest[] = [];
  page.on("websocket", (socket) => {
    const decoder = new FrameDecoder();
    socket.on("framesent", ({ payload }) => {
      let bytes: Uint8Array;
      if (typeof payload === "string") {
        bytes = new TextEncoder().encode(payload);
      } else {
        bytes = payload;
      }
      for (const frame of decoder.push(bytes).frames) {
        const request = navigationRequest(frame);
        if (request !== undefined) {
          requests.push(request);
        }
      }
    });
  });
  return requests;
}

function initialTargetUrl(invitation: string, query: string): string {
  const url = new URL(invitation);
  url.search = query;
  return url.href;
}

/** Public pairing supports creating layout metadata before any browser terminal exists. */
async function pairWithoutTerminal(invitation: string): Promise<string> {
  const url = new URL(invitation);
  const code = new URLSearchParams(url.hash.slice(1)).get("code");
  const response = await fetch(new URL("/api/pair", url), {
    method: "POST",
    headers: { origin: url.origin, "content-type": "application/json" },
    body: JSON.stringify({ code }),
  });
  const result: unknown = await response.json();
  if (
    !response.ok ||
    typeof result !== "object" ||
    result === null ||
    !("credential" in result) ||
    typeof result.credential !== "string"
  ) {
    throw new Error("The public invitation did not produce a credential.");
  }
  return result.credential;
}

function terminalRequests(requests: readonly NavigationRequest[]): readonly NavigationRequest[] {
  return requests.filter((request) =>
    ["resize", "watch", "watchResize", "attach", "write"].includes(request.verb),
  );
}

export { initialTargetUrl, navigationRequests, pairWithoutTerminal, terminalRequests };
