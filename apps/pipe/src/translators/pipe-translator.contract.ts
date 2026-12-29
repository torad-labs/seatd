import { expect, test } from "bun:test";
import { readPipeAction } from "@seatd/protocol/pipe-actions";
import type { AdapterCatalog } from "@seatd/protocol/pipe-interfaces.types";
import { isTranslatorRequirements } from "@seatd/protocol/pipe-translators";
import type { TranslatorStreamEvent } from "@seatd/protocol/pipe-translators.types";
import type { PipeTranslator } from "./pipe-translator.port.ts";
import { openTranslator } from "./pipe-translator.service.ts";

interface TranslatorContractFixture {
  create(): Promise<PipeTranslator> | PipeTranslator;
  readonly compatibleCatalog: AdapterCatalog;
  readonly incompatibleCatalog?: AdapterCatalog;
  readonly clientLine: string;
  readonly streamEvent: TranslatorStreamEvent;
  readonly staleFactEvent: TranslatorStreamEvent;
}

function translatorContract(name: string, fixture: TranslatorContractFixture): void {
  test(`${name} satisfies translator contract for negotiation, valid actions, replacement, and stale filtering`, async () => {
    const translator = await fixture.create();
    expect(isTranslatorRequirements(translator.requirements)).toBe(true);
    const opening = { source: "pipe:contract", sessionId: "sess-1", actor: "owner", generation: 1 };
    const incompatible = [fixture.incompatibleCatalog].filter((catalog) => catalog !== undefined);
    const openings = await Promise.allSettled(
      incompatible.map((catalog) => openTranslator(translator, { ...opening, catalog })),
    );
    expect(openings.every(({ status }) => status === "rejected")).toBe(true);
    const { session } = await openTranslator(translator, { ...opening, catalog: fixture.compatibleCatalog });
    try {
      const fromClient = await session.onClient(fixture.clientLine);
      for (const action of fromClient.actions) {
        expect(readPipeAction(action.pipeAction).ok).toBe(true);
      }
      await session.onStream(fixture.streamEvent);
      await session.replace(2, fixture.compatibleCatalog);
      const stale = await session.onStream(fixture.staleFactEvent);
      expect(stale.frames).toEqual([]);
      expect(stale.actions).toEqual([]);
    } finally {
      await session.close();
    }
    const afterClose = await session.onClient(fixture.clientLine);
    expect(afterClose.frames).toEqual([]);
    expect(afterClose.actions).toEqual([]);
  });
}

export { translatorContract };
