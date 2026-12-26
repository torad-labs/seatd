function agyFixtureRootOf(home: string): string {
  return `${home}/.gemini`;
}

function agyFixturePathOf(home: string, relative: string): string {
  return `${agyFixtureRootOf(home)}/${relative}`;
}

function fixtureBrainOf(home: string): string {
  return agyFixturePathOf(home, "antigravity-cli/brain");
}

/** The file that keeps every `agy` from reading the password store. */
function fixtureStoreNoteOf(home: string): string {
  return agyFixturePathOf(home, "antigravity-cli/cache/antigravity-keyring-unavailable");
}

export { agyFixturePathOf, agyFixtureRootOf, fixtureBrainOf, fixtureStoreNoteOf };
