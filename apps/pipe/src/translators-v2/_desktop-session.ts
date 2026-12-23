import type { AdapterCatalog, AdapterFact, Fields } from "@seatd/protocol/pipe-interfaces.types";
import { DESKTOP_FULL_CATALOG, factEvent, makeFact, parseFrames } from "./_translator-test-fixtures.ts";
import { desktopTranslator } from "./desktop-translator.service.ts";
import type { TranslatorSession } from "./pipe-translator.port.ts";
import { openTranslator } from "./pipe-translator.service.ts";

/* A Desktop session on the `desktop` translator, with what Desktop sends it and what the program tells it. */

const TURN = "1:t1";
const RUNNING: Fields = { turn: TURN, opener: "u-1" };
/** A program that tells what its model writes as it writes it. */
const LIVE_CATALOG: AdapterCatalog = {
  ...DESKTOP_FULL_CATALOG,
  facts: { ...DESKTOP_FULL_CATALOG.facts, said: { type: "object" } },
};

async function openDesktop(catalog: AdapterCatalog = DESKTOP_FULL_CATALOG): Promise<TranslatorSession> {
  const opened = await openTranslator(desktopTranslator({ model: "gem-4-neon" }), {
    source: "pipe:endings",
    sessionId: "endings",
    actor: "desktop",
    generation: 1,
    catalog,
  });
  if (!opened.ok) {
    throw new Error(opened.negotiation.reason);
  }
  return opened.session;
}

function user(uuid: string, content = "hello"): string {
  return JSON.stringify({ type: "user", uuid, message: { role: "user", content } });
}

function asked(id: string, request: Fields): string {
  return JSON.stringify({ type: "control_request", ...Object.fromEntries([["request_id", id]]), request });
}

async function told(session: TranslatorSession, facts: readonly AdapterFact[]): Promise<Fields[]> {
  const frames: string[] = [];
  for (const [at, fact] of facts.entries()) {
    frames.push(...(await session.onStream(factEvent(fact, at + 1))).frames);
  }
  return parseFrames(frames);
}

function turnEnded(more: Fields): AdapterFact {
  const payload = { ...RUNNING, contributors: [], unconfirmed: [], reply: null, ...more };
  return makeFact("end", "turnEnded", { payload });
}

export { asked, LIVE_CATALOG, openDesktop, RUNNING, TURN, told, turnEnded, user };
