import { expect, test } from "bun:test";
import type { Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { asked, openDesktop, RUNNING, told, turnEnded } from "./_desktop-session.ts";
import { DESKTOP_FULL_CATALOG, makeFact, parseFrames } from "./_translator-test-fixtures.ts";
import type { TranslatorSession } from "./pipe-translator.port.ts";

/*
 * What Desktop's pickers show is what the session is told to use: the program says so as it starts, whoever started
 * it, and again whenever that changes.
 */

const CATALOG = {
  ...DESKTOP_FULL_CATALOG,
  facts: { ...DESKTOP_FULL_CATALOG.facts, settings: { type: "object" } },
} as const;

function settings(id: string, payload: Fields): ReturnType<typeof makeFact> {
  return makeFact(id, "settings", { payload });
}

async function pickersOf(session: TranslatorSession): Promise<unknown> {
  const { frames } = await session.onClient(asked("ask", { subtype: "get_settings" }));
  const [reply] = parseFrames(frames);
  const response = reply?.response;
  return isObject(response) && response.response;
}

test("pickers and replies use the session model, not the name the program gives it", async () => {
  const session = await openDesktop(CATALOG);
  await told(session, [settings("initial", { from: "program", model: "Gem 4 Xenon (High)", mode: "yolo" })]);
  expect(JSON.stringify(await pickersOf(session))).not.toContain("Xenon");
  await told(session, [
    settings("s-1", { from: "session", model: "gem-4-xenon", effort: "high", mode: "plan" }),
  ]);
  const current = await pickersOf(session);
  expect(current).toMatchObject({
    effective: { model: "gem-4-xenon", effortLevel: "high" },
  });
  await told(session, [settings("s-2", { from: "session", effort: null })]);
  const after = JSON.stringify(await pickersOf(session));
  expect(after).toContain("gem-4-xenon");
  expect(after).not.toContain("high");
  const frames = await told(session, [
    makeFact("open", "turnOpened", { payload: RUNNING }),
    turnEnded({ status: "succeeded", reply: "done" }),
  ]);
  const answer = frames.find((frame) => frame.type === "assistant");
  expect(answer).toMatchObject({ message: { model: "gem-4-xenon" } });
});
