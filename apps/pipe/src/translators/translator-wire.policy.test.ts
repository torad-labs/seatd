import { expect, test } from "bun:test";
import { readPipeAction } from "@seatd/protocol/pipe-actions";
import { CATALOG } from "../drivers/claude-catalog.policy.ts";
import { buildTranslatorAction } from "./translator-wire.policy.ts";

test("a pipe takes every action of an adapter's catalog as a translator writes it", () => {
  const read = Object.keys(CATALOG.actions).map((name) => {
    const { pipeAction } = buildTranslatorAction({
      id: "a",
      source: "s",
      actor: "client",
      generation: 1,
      name,
      payload: {},
    });
    const result = readPipeAction(JSON.parse(JSON.stringify(pipeAction)));
    return [name, result.ok && result.value.class];
  });
  expect(Object.fromEntries(read)).toEqual(
    Object.fromEntries([
      ["input", "ordinary"],
      ["question", "control"],
      ["permission", "control"],
      ["interrupt", "control"],
      ["initialize", "ordinary"],
      ["set_model", "ordinary"],
      ["set_effort", "ordinary"],
      ["set_mode", "ordinary"],
      ["stop_task", "control"],
    ]),
  );
});
