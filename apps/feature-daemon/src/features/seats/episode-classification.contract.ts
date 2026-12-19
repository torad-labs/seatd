import { expect, test } from "bun:test";
import type { LabelMap } from "#kernel/label-map.ts";
import type { EpisodeRepository, NewEpisode } from "./episode.repository.ts";

/** Reads a JSON object of string values; `__proto__` stays an own key, as `JSON.parse` makes it. */
function parseLabels(json: string): LabelMap {
  const parsed: unknown = JSON.parse(json);
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("the labels must be a JSON object");
  }
  const entries: [string, string][] = [];
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value !== "string") {
      throw new Error(`the label ${key} is not a string`);
    }
    entries.push([key, value]);
  }
  return Object.fromEntries(entries);
}

/** Contract tests for episode classification (`kind`, `isEphemeral`, `tags`). */
function classificationTests(
  create: () => EpisodeRepository,
  episodeFor: (raw: string, label: string | undefined) => NewEpisode,
): void {
  test("an episode persists and restores kind, ephemeral, and tags including __proto__", () => {
    const repository = create();
    const tags = parseLabels('{"run":"r-9","__proto__":"safe"}');
    const id = repository.open({
      ...episodeFor("eli-w", undefined),
      kind: "worker",
      isEphemeral: true,
      tags,
    });
    const stored = repository.get(id);
    expect(stored?.kind).toBe("worker");
    expect(stored?.isEphemeral).toBe(true);
    expect(Object.entries(stored?.tags ?? {})).toEqual(Object.entries(tags));
    expect(Object.getPrototypeOf(stored?.tags)).toBe(Object.prototype);
  });
}

export { classificationTests, parseLabels };
