import { expect, test } from "bun:test";
import { readBrowserNavigation } from "./browser-navigation.policy.ts";

test("initial navigation preserves literal names and defaults only when no target was given", () => {
  expect(readBrowserNavigation("?other=value")).toEqual({ kind: "default" });
  const seat = "name + $(printf untouched); 'literal'";
  expect(readBrowserNavigation(`?seat=${encodeURIComponent(seat)}`)).toEqual({ kind: "seat", seat });
  expect(readBrowserNavigation(new URLSearchParams({ workspace: "layout+id" }).toString())).toEqual({
    kind: "workspace",
    workspaceId: "layout+id",
  });
});

test("empty and duplicate targets refuse rather than becoming a default", () => {
  for (const query of ["?seat=", "?workspace=", "?seat=a&seat=b", "?workspace=a&workspace=b"]) {
    expect(readBrowserNavigation(query).kind).toBe("invalid");
  }
});
