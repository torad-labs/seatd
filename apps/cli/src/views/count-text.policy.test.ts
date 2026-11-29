import { expect, test } from "bun:test";
import { countText } from "./count-text.policy.ts";

test("one of a thing is said in the singular, and any other count in the plural", () => {
  expect([countText(1, "seat"), countText(0, "seat"), countText(2, "pane")]).toEqual([
    "1 seat",
    "0 seats",
    "2 panes",
  ]);
});
