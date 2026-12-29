const PIPE_BINDINGS = Bun.fileURLToPath(
  new URL("../../pipe/src/composition/pipe-bindings.ts", import.meta.url),
);
const PIPE_PLATFORM = Bun.fileURLToPath(new URL("../../pipe/src/composition/platform.ts", import.meta.url));
const PIPE_PROCESS_ADAPTER = Bun.fileURLToPath(
  new URL("../../pipe/src/pipe/pipe-process.adapter.ts", import.meta.url),
);
const PIPE_RUN_SERVICE = Bun.fileURLToPath(
  new URL("../../pipe/src/pipe/pipe-run.service.ts", import.meta.url),
);

/**
 * A plain seatd-pipe launcher, writing `marker` once the daemon has answered its second registration: the refresh of the
 * seat it holds over the connection it made again, which nothing outside the two shows.
 */
export async function makeReconnectingPipe(
  dir: string,
): Promise<{ readonly entry: string; readonly marker: string }> {
  const entry = `${dir}/reconnecting-pipe.ts`;
  const marker = `${dir}/registered-again`;
  const source = [
    `import { pipeBindings } from ${JSON.stringify(PIPE_BINDINGS)};`,
    `import { pipeHost } from ${JSON.stringify(PIPE_PLATFORM)};`,
    `import { createPipeProcessDeps } from ${JSON.stringify(PIPE_PROCESS_ADAPTER)};`,
    `import { runPipe } from ${JSON.stringify(PIPE_RUN_SERVICE)};`,
    "const [markerPath, ...args] = Bun.argv.slice(2);",
    "const deps = createPipeProcessDeps(pipeHost(), pipeBindings.process);",
    "let registrations = 0;",
    "const connect = async (root) => {",
    "  const connected = await deps.connect(root);",
    "  if (connected.ok) {",
    "    const call = connected.value.call.bind(connected.value);",
    "    connected.value.call = async (verb, request) => {",
    "      const reply = await call(verb, request);",
    '      if (verb === "pipeSpawn" && reply.ok && ++registrations === 2) await Bun.write(markerPath, "");',
    "      return reply;",
    "    };",
    "  }",
    "  return connected;",
    "};",
    "process.exit(await runPipe(args, { ...deps, connect }));",
  ].join("\n");
  await Bun.write(entry, source);
  return { entry, marker };
}

export { PIPE_BINDINGS, PIPE_PLATFORM, PIPE_PROCESS_ADAPTER, PIPE_RUN_SERVICE };
