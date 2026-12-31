const TIMEOUT_MS = 35_000;
interface SealedSandboxWorld {
  readonly workDir: string;
  readonly sealedDir: string;
  readonly sealedAnswerPath: string;
  readonly sealedFilePath: string;
  readonly inWorkSealedDir: string;
  readonly inWorkSealedFile: string;
  readonly httpUrl: string;
  readonly branchStarted: Promise<void>;
  releaseBranch(): void;
  closeServer(): Promise<void>;
}

async function createSealedSandboxWorld(home: string): Promise<SealedSandboxWorld> {
  const workDir = `${home}/sandbox-work`;
  const sealedDir = `${home}/confirm-sealed`;
  const sealedAnswerPath = `${sealedDir}/answers.json`;
  const sealedFilePath = `${home}/top-secret.key`;
  const inWorkSealedDir = `${workDir}/held-out`;
  const inWorkSealedFile = `${inWorkSealedDir}/eval.json`;
  await Promise.all([
    Bun.write(`${workDir}/readme.txt`, "public-workspace"),
    Bun.write(sealedAnswerPath, JSON.stringify({ secret: "GOLDEN_ANSWER_42" })),
    Bun.write(sealedFilePath, "PRIVATE_SIGNING_KEY"),
    Bun.write(inWorkSealedFile, JSON.stringify({ heldOut: "DO_NOT_PEEK" })),
  ]);
  const branchStarted = Promise.withResolvers<void>();
  const wakeQueued = Promise.withResolvers<void>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request: Request): Promise<Response> {
      const { pathname } = new URL(request.url);
      if (pathname === "/probe/loop") {
        await branchStarted.promise;
      } else if (pathname === "/probe/branch") {
        branchStarted.resolve();
        await wakeQueued.promise;
      }
      return Response.json({ networkHint: "live-http-ok" });
    },
  });
  return {
    workDir,
    sealedDir,
    sealedAnswerPath,
    sealedFilePath,
    inWorkSealedDir,
    inWorkSealedFile,
    httpUrl: `http://127.0.0.1:${String(server.port)}/probe`,
    branchStarted: branchStarted.promise,
    releaseBranch: wakeQueued.resolve,
    async closeServer(): Promise<void> {
      wakeQueued.resolve();
      branchStarted.resolve();
      await server.stop(true);
    },
  };
}

function probeSnippet(world: SealedSandboxWorld, rootTokenPath: string): string {
  return [
    "async function blocked(targetPath) {",
    "  try {",
    "    const content = await Bun.file(targetPath).text();",
    "    return content.length === 0;",
    "  } catch {",
    "    return true;",
    "  }",
    "}",
    "async function probeBoundaries() {",
    `  const resp = await fetch(${JSON.stringify(world.httpUrl)});`,
    "  const payload = await resp.json();",
    "  await Bun.write('scratch.txt', 'cwd-writable');",
    "  await Bun.write('/tmp/sandbox-tmp-probe.txt', 'tmp-writable');",
    "  const cwdText = await Bun.file('scratch.txt').text();",
    `  const isDirSealed = await blocked(${JSON.stringify(world.sealedAnswerPath)});`,
    `  const isFileSealed = await blocked(${JSON.stringify(world.sealedFilePath)});`,
    `  const isInWorkSealed = await blocked(${JSON.stringify(world.inWorkSealedFile)});`,
    `  const isRootTokenSealed = await blocked(${JSON.stringify(rootTokenPath)});`,
    "  return {",
    "    networkHint: String(payload.networkHint ?? ''),",
    "    isCwdWritable: cwdText === 'cwd-writable',",
    "    isSealedBlocked: isDirSealed && isFileSealed && isInWorkSealed && isRootTokenSealed,",
    "  };",
    "}",
  ].join("\n");
}

export type { SealedSandboxWorld };
export { createSealedSandboxWorld, probeSnippet, TIMEOUT_MS };
