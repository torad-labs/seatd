import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";

/** The alias points at a replaceable worker. Its private transaction log survives
 * a worker lost after commit. Only the original operation can be looked up. */
const [mode, directory] = Bun.argv.slice(2);
if (!directory) {
  throw new Error("Missing provider directory");
}
const file: string = `${directory}/provider.sqlite`;
const alias: string = `${directory}/current`;
const LOST = 71;
interface Request {
  id: string;
  name: string;
  client: { namespace: string; snapshot: string };
}

const transforms: Record<string, (source: string) => string> = {
  a: (source: string) => source.toLowerCase(),
  b: (source: string) => source.toUpperCase(),
  c: (source: string) => Array.from(source).reverse().join(""),
};

async function respond(
  store: WorkflowStore,
  { id, name, client }: Request,
  revision: string,
): Promise<{ served: string; outcome: string }> {
  let served = revision;
  let outcome = "Checked";
  if (name === "sample") {
    outcome = "Observed";
    store.db.run("INSERT INTO snapshots VALUES (?,?)", [client.namespace, revision]);
  }
  if (name === "check") {
    const pin = store.db
      .query<{ revision: string }, [string]>("SELECT revision FROM snapshots WHERE name=?")
      .get(client.namespace);
    if (pin?.revision !== client.snapshot) {
      throw new Error("No matching snapshot");
    }
    served = pin.revision;
  }
  if (name === "publish") {
    const publish = transforms[revision];
    if (!publish) {
      throw new Error("Unknown provider revision");
    }
    store.db.run("INSERT INTO mutations VALUES (?,?,?,?)", [id, revision, process.pid, publish("New build")]);
    await Bun.write(alias, "c");
    process.exit(LOST);
  }
  if (name === "lookup") {
    const saved = store.db
      .query<{ revision: string }, [string]>("SELECT revision FROM mutations WHERE id=?")
      .get(id);
    if (!saved) {
      throw new Error("Unresolved publication");
    }
    served = saved.revision;
  }
  return { served, outcome };
}

async function serve(path: string): Promise<void> {
  using store = new WorkflowStore(path);
  store.db.run(
    "CREATE TABLE IF NOT EXISTS mutations (id TEXT PRIMARY KEY, revision TEXT, owner INTEGER, artifact TEXT)",
  );
  store.db.run("CREATE TABLE IF NOT EXISTS delivery (id TEXT, method TEXT, revision TEXT, pid INTEGER)");
  store.db.run("CREATE TABLE IF NOT EXISTS snapshots (name TEXT PRIMARY KEY, revision TEXT)");
  for await (const line of console) {
    const { id, name, client }: Request = JSON.parse(line);
    const revision = (await Bun.file(alias).text()).trim();
    store.db.run("INSERT INTO delivery VALUES (?,?,?,?)", [id, name, revision, process.pid]);
    const { served, outcome } = await respond(store, { id, name, client }, revision);
    await Bun.stdout.write(
      `${JSON.stringify({
        id,
        served,
        outcome,
        fields: { owner: client.namespace },
      })}\n`,
    );
  }
}

function worker(path: string): { query(message: Request): Promise<string | undefined>; close(): void } {
  const processRun = Bun.spawn([process.execPath, import.meta.path, "worker", path], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });
  const reader = processRun.stdout.getReader();
  let rest = "";
  async function query(message: Request): Promise<string | undefined> {
    processRun.stdin.write(`${JSON.stringify(message)}\n`);
    await processRun.stdin.flush();
    while (!rest.includes("\n")) {
      const chunk = await reader.read();
      if (chunk.done) {
        if (rest.length > 0 || (await processRun.exited) !== LOST) {
          throw new Error("Unexpected worker failure");
        }
        return;
      }
      rest += new TextDecoder().decode(chunk.value);
    }
    const end = rest.indexOf("\n") + 1;
    const result = rest.slice(0, end);
    rest = rest.slice(end);
    return result;
  }
  return { query, close: () => processRun.kill() };
}

async function connect(path: string): Promise<void> {
  let backend = worker(path);
  try {
    for await (const line of console) {
      const frame: Request = JSON.parse(line);
      let answer = await backend.query(frame);
      if (answer === undefined) {
        backend = worker(path);
        answer = await backend.query({ ...frame, name: "lookup" });
      }
      if (answer === undefined) {
        throw new Error("No recovery evidence");
      }
      await Bun.stdout.write(answer);
    }
  } finally {
    backend.close();
  }
}

if (mode === "worker") {
  await serve(file);
} else {
  await connect(directory);
}
