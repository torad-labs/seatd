/** Bun expands this macro in both the standalone coordinator and the multicall executable.
 * A missing asset breaks the build. Never resolve a browser request against the working directory. */
export async function consoleAssets(): Promise<Record<string, string>> {
  const names = [
    "console.html",
    "console.css",
    "console-graph.css",
    "console-roster.css",
    "console.js",
    "console-view.js",
    "console-inspector.js",
    "console-roster.js",
    "console-graph.js",
    "console-layout.js",
    "console-map.js",
    "console-actions.js",
    "console-history.js",
  ];
  const entries = names.map(
    async (name) => [`/${name}`, await Bun.file(`${import.meta.dir}/${name}`).text()] as const,
  );
  return Object.fromEntries(await Promise.all(entries));
}
