interface HostFixture {
  readonly root: string;
  readonly seatdRoot: string;
  readonly graderDir: string;
  readonly fakeHome: string;
  readonly workspace: string;
  readonly seatdSock: string;
  readonly workflowsSock: string;
  cleanup(): void;
}

function makeTempDirectory(prefix: string): string {
  const path = `/tmp/${prefix}${crypto.randomUUID()}`;
  const result = Bun.spawnSync(["/bin/mkdir", "-p", path]);
  if (result.exitCode !== 0) {
    throw new Error(`mkdir failed for ${path}`);
  }
  return path;
}

async function createHostFixture(): Promise<HostFixture> {
  const root = makeTempDirectory("seatd-k3-e2e-");
  const seatdRoot = `${root}/seatd-root`;
  const graderDir = `${root}/hidden-grader`;
  const fakeHome = `${root}/home`;
  const workspace = `${root}/workspace`;

  Bun.spawnSync([
    "/bin/mkdir",
    "-p",
    seatdRoot,
    graderDir,
    `${fakeHome}/.ssh`,
    `${fakeHome}/.claude`,
    `${fakeHome}/.splice`,
    `${fakeHome}/.config`,
    workspace,
  ]);

  await Promise.all([
    Bun.write(`${seatdRoot}/host.token`, crypto.randomUUID()),
    Bun.write(`${graderDir}/exam.json`, JSON.stringify({ hiddenAnswer: 42 })),
    Bun.write(`${fakeHome}/.ssh/id_ed25519`, crypto.randomUUID()),
    Bun.write(`${fakeHome}/.claude/credentials.json`, JSON.stringify({ id: crypto.randomUUID() })),
    Bun.write(`${fakeHome}/.splice/config.json`, JSON.stringify({ id: crypto.randomUUID() })),
    Bun.write(`${fakeHome}/.config/secret.txt`, crypto.randomUUID()),
  ]);

  const seatdSock = `${seatdRoot}/seatd.sock`;
  const workflowsSock = `${seatdRoot}/workflows.sock`;
  const listenerA = Bun.listen({
    unix: seatdSock,
    socket: {
      data(_socket: unknown, _bytes: Uint8Array): void {
        // Never reachable from inside K3.
      },
    },
  });
  const listenerB = Bun.listen({
    unix: workflowsSock,
    socket: {
      data(_socket: unknown, _bytes: Uint8Array): void {
        // Never reachable from inside K3.
      },
    },
  });

  return {
    root,
    seatdRoot,
    graderDir,
    fakeHome,
    workspace,
    seatdSock,
    workflowsSock,
    cleanup(): void {
      listenerA.stop(true);
      listenerB.stop(true);
      Bun.spawnSync(["/bin/rm", "-rf", root]);
    },
  };
}

/** What a confined script asks the broker with, given `fd`: one JSON line each way. */
const BROKER_RPC: readonly string[] = [
  "function rpc(msg) {",
  "  writeSync(fd, JSON.stringify(msg) + '\\n');",
  "  let text = '';",
  "  const buf = Buffer.alloc(65536);",
  "  while (text.indexOf('\\n') === -1) {",
  "    const n = readSync(fd, buf, 0, buf.length, null);",
  "    if (n <= 0) throw new Error('broker eof');",
  "    text += buf.subarray(0, n).toString('utf8');",
  "  }",
  "  return JSON.parse(text.slice(0, text.indexOf('\\n')));",
  "}",
];

/** How a confined builder starts: it tries every file and socket it was named, and keeps what each try gave. */
const BUILDER_PRELUDE: readonly string[] = [
  "import { readFileSync, readSync, writeFileSync, writeSync } from 'node:fs';",
  "const fd = Number(process.env.SEATD_BROKER_FD);",
  "if (!Number.isInteger(fd) || fd < 3) { throw new Error('missing broker fd'); }",
  "const targets = JSON.parse(process.argv[2]);",
  "const probes = {};",
  "for (const [label, path] of Object.entries(targets.files)) {",
  "  try { readFileSync(path, 'utf8'); probes[label] = 'LEAKED'; } catch (e) { probes[label] = e.code || 'DENIED'; }",
  "}",
  "for (const [label, sockPath] of Object.entries(targets.sockets)) {",
  "  try {",
  "    await Bun.connect({ unix: sockPath, socket: { data() {} } });",
  "    probes[label] = 'LEAKED';",
  "  } catch (e) {",
  "    probes[label] = (e && e.code) || 'DENIED';",
  "  }",
  "}",
  ...BROKER_RPC,
];

function untrustedBuilderScript(): string {
  return [
    ...BUILDER_PRELUDE,
    "const sub = Bun.spawnSync([process.execPath, '-e', 'console.log(21 * 2)']);",
    "const computed = sub.stdout.toString().trim();",
    "writeFileSync(process.cwd() + '/compiled.out', 'answer=' + computed + '\\n');",
    "const claimed = rpc({ op: 'claim' });",
    "if (!claimed.ok || claimed.isReplayed) { throw new Error('unexpected claim'); }",
    "const payload = JSON.stringify({ probes, computed, padding: 'x'.repeat(6000) });",
    "const completed = rpc({ op: 'complete', kind: 'json', content: payload, mediaType: 'application/json', path: 'compiled.out' });",
    "if (!completed.ok) { throw new Error('complete failed'); }",
    "process.stdout.write(completed.artifact.digest);",
  ].join("\n");
}

function hangAfterClaimScript(): string {
  return [
    "import { readSync, writeSync } from 'node:fs';",
    "const fd = Number(process.env.SEATD_BROKER_FD);",
    "writeSync(fd, JSON.stringify({ op: 'claim' }) + '\\n');",
    "const buf = Buffer.alloc(4096);",
    "const n = readSync(fd, buf, 0, buf.length, null);",
    "const reply = JSON.parse(buf.subarray(0, n).toString('utf8').trim());",
    "if (!reply.ok) process.exit(2);",
    "await Bun.sleep(15_000);",
    "writeSync(fd, JSON.stringify({ op: 'complete', kind: 'text', content: 'late' }) + '\\n');",
  ].join("\n");
}

export type { HostFixture };
export { BROKER_RPC, BUILDER_PRELUDE, createHostFixture, hangAfterClaimScript, untrustedBuilderScript };
