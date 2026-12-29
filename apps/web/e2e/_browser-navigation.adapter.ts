import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import { FrameDecoder } from "@seatd/protocol/frame-codec";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import type { Page } from "playwright";
import { readFrames } from "./_terminal-resize.adapter.ts";

interface NavigationRequest {
  readonly verb: string;
  readonly seat: string | undefined;
}

function navigationRequest(sent: JsonValue): NavigationRequest | undefined {
  if (!isJsonObjectValue(sent)) {
    return undefined;
  }
  const { verb, args } = sent;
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
      for (const sent of readFrames(payload, decoder)) {
        const request = navigationRequest(sent);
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

/** The browser session a pairing reply grants. */
function credentialOf(reply: unknown): string {
  if (
    typeof reply !== "object" ||
    reply === null ||
    !("credential" in reply) ||
    typeof reply.credential !== "string"
  ) {
    throw new Error("The pairing reply holds no credential.");
  }
  return reply.credential;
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
  if (!response.ok) {
    throw new Error("The public invitation was refused.");
  }
  return credentialOf(await response.json());
}

function terminalRequests(requests: readonly NavigationRequest[]): readonly NavigationRequest[] {
  return requests.filter((request) =>
    ["resize", "watch", "watchResize", "attach", "write"].includes(request.verb),
  );
}

export { credentialOf, initialTargetUrl, navigationRequests, pairWithoutTerminal, terminalRequests };
