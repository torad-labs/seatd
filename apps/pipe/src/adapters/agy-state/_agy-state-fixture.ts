function agyFixtureRootOf(home: string): string {
  return `${home}/.gemini`;
}

function agyFixturePathOf(home: string, relative: string): string {
  return `${agyFixtureRootOf(home)}/${relative}`;
}

function fixtureBrainOf(home: string): string {
  return agyFixturePathOf(home, "antigravity-cli/brain");
}

export { agyFixturePathOf, agyFixtureRootOf, fixtureBrainOf };
