# Managed lab: count distinct destinations

A delivery manifest lists four stops, but one occurs twice. Have a managed worker run `sort -u` to prepare the route. Then have the coordinator send a **second request** to the same worker: use `wc -l` on that exact route and confirm the count. You should see three destinations and two correlated receipts. Replay will recover the answer without running either utility again.

## What you need

Use a fresh Bash session in your own Linux login, **outside a seat**, with a working systemd user manager, `XDG_RUNTIME_DIR` set, and writable `/tmp`. Run the shell blocks in order in that same session. The shell exits on error, so don't use a shell with other jobs.

- Put the current packaged `seatd` on PATH. Keep its matching `seatd-pipe` and `libseatd_screen.so` beside the real binary. The package must support `workflows --programs` and managed endpoints. Use the Linux build for your architecture with libstdc++ and glibc 2.39+ on x86_64 or 2.41+ on aarch64.
- Have Bun 1.4.5 on PATH for the worker, adapter and example scripts. The workflow builder supplies the SDK import. No checkout, package install or network access is needed.
- Use GNU coreutils (including `realpath`, `mktemp`, `sort` and `wc`), `cmp` from diffutils, `systemd-run`, `systemctl` and util-linux `flock` in the usual system directories.

## Create a private workspace

The services run as shell children, not installed units. Give them an empty home, a separate root for sockets and state, and a minimal environment. Retain the user runtime directory so the daemon can create its transient scope. This separates service state; it is not a sandbox for untrusted code.

```sh
set -euo pipefail
umask 077
: "${XDG_RUNTIME_DIR:?Use a systemd user login}"
cli=$(realpath "$(type -P seatd)")
"$(dirname "$cli")/seatd-pipe" --help 2>&1 | grep -F -- "[--scoped]" >/dev/null || { echo "Use a matching scoped seatd-pipe" >&2; exit 1; }
bun=$(realpath "$(type -P bun)")
lab=$(mktemp -d /tmp/route.XXXXXXXX)
root=$lab/state
holder= daemon= coordinator=
cleanup() {
  local pid
  for pid in "$coordinator" "$daemon" "$holder"; do
    if [[ -n $pid ]]; then
      kill -TERM "$pid" 2>/dev/null || :
      wait "$pid" 2>/dev/null || :
    fi
  done
}
trap cleanup EXIT
trap 'exit 130' INT TERM
mkdir "$lab/home" "$lab/work" "$root"
cd "$lab/work"
printf 'Lab: %s\n' "$lab"
private=(env -i HOME="$lab/home" PATH=/usr/bin:/bin LC_ALL=C
  XDG_RUNTIME_DIR="$XDG_RUNTIME_DIR" SEATD_ROOT="$root")
sd() { "${private[@]}" "$cli" "$@"; }
js() { "${private[@]}" "$bun" "$@"; }
```

## Describe the two operations

The first request reads the subject from program state. Its result supplies a display string and the proof needed to propose success. The separate `audit` duty must still pass before the run can close successfully. It does not spend another ordinary request from the limit of one.

```sh
cat >route.ts <<'TS'
import { on, program, reduce } from "@seatd/workflow/program";

export default program({
  name: "route",
  initial: { manifest: "", stops: "" },
  reducers: [
    reduce({ id: "load", when: "program.started" }, { manifest: "subject" }),
    reduce({ id: "save", when: "route.ready" }, { stops: "stops" }),
  ],
  rules: [
    on({ id: "prepare", when: "program.started" },
       ({ request }) => request("arrange", { list: "manifest" })),
    on({ id: "finish", when: "route.ready" }, ({ stop }) => stop("success")),
  ],
});
TS

cat >objective.js <<'JS'
const cwd = process.cwd();
const argv = file => [process.execPath, cwd + "/" + file];
const objective = {
  action: "arrange", timeoutMs: 60000,
  contract: {
    scope: "delivery", proof: "route.ready", limit: 1,
    effects: {
      arrange: { input: { list: "string" },
                 outcomes: { "route.ready": { stops: "string" } } },
    },
  },
  duties: [{ id: "audit", action: "count", after: [] }],
  endpoint: {
    template: {
      id: "route", workspace: "shared", cwd, argv: argv("worker.js"),
      adapter: JSON.stringify({ kind: "executable", argv: argv("adapter.js") }),
    },
    catalog: { adapter: "route", revision: "1" },
    actions: ["arrange", "count"], cleanupMs: 10000,
  },
};
await Bun.write("route.json", JSON.stringify(objective, null, 2));
JS
js objective.js
```

The generator embeds absolute paths without interpolating shell strings into JSON. The adapter descriptor is itself a JSON string. The shared workspace here is just the private `work` directory.

## Translate actions and facts

The adapter writes its catalog first. For each action it checks the delivery ID against the run and logical operation, then forwards the envelope unchanged as one line. Output chunks may split a line or contain several. Only a complete worker reply becomes an `application` fact; accepting an input frame alone proves nothing about the result.

```sh
cat >adapter.js <<'JS'
const schema = key => ({
  type: "object", required: ["id", key],
  properties: { id: { type: "string" }, [key]: { type: "object" } },
});
const send = value => Bun.stdout.write(JSON.stringify(value) + "\n");
await send({
  adapter: "route", revision: "1", interfaces: ["example/route@1"],
  evidenceKinds: ["protocol"],
  actions: { arrange: schema("request"), count: schema("request") },
  facts: { application: schema("receipt") },
});

let tail = "";
for await (const line of console) {
  const frame = JSON.parse(line);
  const { sequence, generation } = frame;
  const input = [], facts = [];
  if (frame.kind === "action") {
    const { id, name, payload } = frame.action;
    const { run, operation, action } = payload.request;
    const key = Bun.CryptoHasher.hash("sha256", JSON.stringify([run, operation]), "hex");
    if (id !== key || payload.id !== id || name !== action)
      throw Error("Wrong delivery identity");
    input.push(JSON.stringify(payload) + "\n");
  }
  if (frame.kind === "output") {
    const lines = (tail + frame.chunk).split("\n");
    tail = lines.pop();
    for (const result of lines) {
      facts.push({
        id: "reply-" + sequence + "-" + facts.length,
        generation, revision: "1", parents: [], evidence: "protocol",
        name: "application", payload: JSON.parse(result),
      });
    }
  }
  await send({ sequence, input, facts, outcome: "accepted" });
}
JS
```

## Run real utilities in the worker

Keep the sorted bytes, including the final newline, in worker memory. The second request must reference the first receipt's application ID. Count the saved lines and compare with an independent count of distinct input labels. Only the two fixed argument lists run; the manifest goes to standard input, never a shell.

```sh
cat >worker.js <<'JS'
import { appendFileSync } from "node:fs";

function filter(cmd, text) {
  const child = Bun.spawnSync(cmd, {
    stdin: new TextEncoder().encode(text), stdout: "pipe", stderr: "pipe",
    env: { LC_ALL: "C" },
  });
  if (!child.success) throw Error(child.stderr.toString());
  return child.stdout.toString();
}

let saved;
for await (const line of console) {
  const { id, request } = JSON.parse(line);
  const body = JSON.parse(request.payload);
  const application = crypto.randomUUID();
  let receipt, cmd, output;
  if (request.action === "arrange") {
    const labels = body.arguments.list.split(",");
    cmd = ["/usr/bin/sort", "-u"];
    output = filter(cmd, labels.join("\n") + "\n");
    saved = { application, output, expected: new Set(labels).size };
    const fields = { stops: output.trimEnd().split("\n").join(", ") };
    receipt = { request, application, outcome: "route.ready", fields };
  } else if (request.action === "count") {
    if (!saved || body.dependencies[0].application !== saved.application)
      throw Error("No matching route");
    cmd = ["/usr/bin/wc", "-l"];
    output = filter(cmd, saved.output).trim();
    const outcome = Number(output) === saved.expected ? "check.passed" : "check.failed";
    receipt = { request, application, outcome };
  } else {
    throw Error("Unknown action");
  }
  const entry = { id, cmd, output, receipt };
  appendFileSync(import.meta.dir + "/operations.jsonl", JSON.stringify(entry) + "\n");
  await Bun.stdout.write(JSON.stringify({ id, receipt }) + "\n");
}
JS

sd workflow build route.ts --spec route.json -o route.plan
sd workflow check route.plan --spec route.json >checked.json
```

Build evaluates the trusted source. Check verifies the resulting plan against the objective without starting the worker. If you change the objective, rebuild the plan too.

## Start the three processes

Start the holder before the daemon, even though the worker uses pipes rather than a terminal. Wait for the private holder socket, an authenticated daemon response, then a program inventory from the coordinator. The startup probes stop on process exit or timeout. The daemon finds its packaged launcher beside the binary.

```sh
ready() {
  local pid=$1 name=$2
  shift 2
  for ((i=0; i<150; i++)); do
    kill -0 "$pid" 2>/dev/null || break
    if "$@" >"$lab/$name.probe" 2>&1; then
      printf '%s ready\n' "$name"
      return 0
    fi
    sleep 0.1
  done
  printf '%s did not start; inspect %s\n' "$name" "$lab" >&2
  tail -n 20 "$lab/$name.log" "$lab/$name.probe" >&2
  return 1
}

"${private[@]}" "$cli" holder >"$lab/holder.log" 2>&1 &
holder=$!
ready "$holder" holder test -S "$root/holder.sock"

"${private[@]}" "$cli" daemon >"$lab/daemon.log" 2>&1 &
daemon=$!
ready "$daemon" daemon sd list

"${private[@]}" "$cli" workflows --programs --root "$root" >"$lab/coordinator.log" 2>&1 &
coordinator=$!
ready "$coordinator" coordinator sd workflow inventory --root "$root"
```

Use `--root` for the live service. Do not use `--program-root`: that selects the offline writer. Before dispatch the coordinator waits for a ready managed launch and verifies the adapter catalog.

## Submit and inspect the run

```sh
run=morning
sd workflow run route.plan 'oak,elm,oak,ash' --spec route.json --id "$run" \
  --root "$root" >result.json
sd workflow show "$run" --root "$root" >shown.json
cp operations.jsonl before-replay.jsonl
sd workflow replay "$run" --root "$root" >replayed.json
cmp before-replay.jsonl operations.jsonl
```

The worker log records what ran. The coordinator records which receipts it accepted. Compare both with the replayed decision and check that the endpoint was retired, not just that the program finished.

```sh
cat >evidence.js <<'JS'
import assert from "node:assert/strict";

const { cut } = await Bun.file("result.json").json();
const shown = await Bun.file("shown.json").json();
const replay = await Bun.file("replayed.json").json();
const lines = (await Bun.file("operations.jsonl").text()).trim().split("\n");
const entries = lines.map(line => JSON.parse(line));
assert.equal(entries.length, 2);
assert.equal(cut.phase, "closed");
assert.equal(cut.disposition, "success");
assert.equal(cut.values.stops, "ash, elm, oak");
assert.equal(shown.endpoint.settled, true);
assert.deepEqual(shown.cut.proofs, cut.proofs);
assert.deepEqual(replay.proofs, cut.proofs);
assert.equal(replay.disposition, cut.disposition);
assert.deepEqual(cut.proofs.map(p => p.id), ["prepare", "audit"]);
assert.deepEqual(entries.map(e => e.output), ["ash\nelm\noak\n", "3"]);
const [route, audit] = entries.map(e => e.receipt);
assert.equal(cut.proof, route.application);
assert.equal(audit.outcome, "check.passed");
assert.equal(JSON.parse(audit.request.payload).dependencies[0].application, route.application);
assert.deepEqual(route.request.binding, audit.request.binding);
assert.notEqual(route.request.operation, audit.request.operation);
for (const [i, entry] of entries.entries()) {
  const { request, outcome } = entry.receipt;
  assert.equal(request.run, "morning");
  assert.deepEqual(entry.receipt, cut.proofs[i].receipt);
  console.log(request.action, entry.cmd.join(" "), JSON.stringify(entry.output), outcome);
}
console.log(cut.phase, cut.disposition, cut.values.stops);
JS
js evidence.js
```

Expected output from the last command:

```text
arrange /usr/bin/sort -u "ash\nelm\noak\n" route.ready
count /usr/bin/wc -l "3" check.passed
closed success ash, elm, oak
```

The two operations have different IDs but share one binding. The duty references the route application, not the delivery ID. An unchanged log across replay means neither utility ran again.

## Inspect logs and clean up

```sh
tail -n 15 "$lab/holder.log" "$lab/daemon.log" "$lab/coordinator.log"
```

Quiet logs are normal. On failure the exit trap stops only the recorded processes and leaves the printed lab directory for diagnosis. Look at the failing service's log and probe first. For launch errors inspect the launcher's `.stderr` file under the private root. Keep this directory private; it includes credentials and request data. The worker is a single-run example, not a durable retry handler.

After success, stop the coordinator, daemon and holder in that order. Remove only this temporary directory. If your shell exited on failure, use the printed lab path to remove that directory after diagnosis.

```sh
cleanup
trap - EXIT INT TERM
cd /
rm -r -- "${lab:?}"
```

---

[Evidence](Evidence.md) · [Overview](Programming.md) · [Concurrency](Concurrency.md)
