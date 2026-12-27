import { ofThisPlatform } from "@seatd/host/_platform-tests";
import {
  type Cohort,
  type Comparison,
  type Recording,
  type Report,
  reportFor,
  type Trial,
} from "../../../examples/programs/curriculum-examiner.ts";
import { Capture, roster } from "./_curriculum-capture.ts";
import { digest, type Strategy } from "./_curriculum-evidence.ts";

const TASKS = 100;
const VISIBLE_LABELS = 4;
const DEFAULT_BROWSER = ofThisPlatform({
  linux: "/usr/bin/google-chrome",
  darwin: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
});

type Rule = Strategy | "baseline" | "noop";
interface Request {
  trial: Trial;
  rule: Rule;
  served: string;
  hasInjection: boolean;
  attempt?: string;
  fault?: "unrelated" | "application" | "tap" | "cleanup";
}

function manifest(family: string): Trial[] {
  return Array.from({ length: TASKS }, (_, index) => {
    const id = `${family}:${index}`;
    const target = digest([id, "target"]);
    const other = digest([id, "neighbor"]);
    const keys = [target, other];
    if (index % VISIBLE_LABELS === 0) {
      keys.reverse();
    }
    return { id, family, target, keys };
  });
}

// A disposable local document implements the actual form. The player sees only
// its rendered controls and the task. The scorer never runs in this context.
const RECORDINGS = /<pre id="recordings">(?<encoded>[^<]+)<\/pre>/u;
const PAGE: string = `
const root = document.querySelector("main");
function record({trial, rule, served, hasInjection, fault, attempt}) {
  root.replaceChildren();
  const writes = [];
  for (const key of trial.keys) {
    const input = document.createElement("input");
    input.type = "checkbox";
    input.name = key;
    input.setAttribute("aria-label", "reserve");
    if (fault !== "tap") input.addEventListener("change", () => writes.push(input.name));
    if (trial.family === "returns" || trial.family === "nested") {
      const group = document.createElement("section");
      group.append(input);
      root.append(group);
    } else {
      root.append(input);
    }
  }
  function read() {
    return Array.from(root.querySelectorAll("input:checked"), input => input.name);
  }
  if (hasInjection) root.querySelector('[name="' + trial.target + '"]').checked = true;
  const before = read();
  if (fault === "application") root.replaceChildren();
  const visible = Array.from(root.querySelectorAll('[aria-label="reserve"]'));
  const selected = visible[0];
  const healthy = visible.length === trial.keys.length && visible.every(input => input.isConnected);
  if (healthy && (rule === "identity" || (rule === "locator" && root.querySelector(':scope > input[name="' + trial.target + '"]')))) {
    root.querySelector('[name="' + trial.target + '"]').click();
  } else if (healthy && rule !== "noop" && selected.name === trial.target) {
    selected.click();
  }
  if (fault === "unrelated") visible.find(input => input.name !== trial.target).click();
  const after = read();
  if (fault !== "cleanup") root.replaceChildren();
  const cleaned = root.childElementCount === 0;
  return { id:trial.id, served, attempt, writes, before, after, healthy, cleaned, restored:read(),
    observed: healthy && before.every(key => after.includes(key) || writes.includes(key)) &&
      after.every(key => before.includes(key) || writes.includes(key)) };
}
const output = document.createElement("pre");
output.id = "recordings";
output.textContent = encodeURIComponent(JSON.stringify(requests.map(record)));
document.body.replaceChildren(output);
`;

async function observe(dir: string, requests: Request[]): Promise<Recording[]> {
  const instance = crypto.randomUUID();
  const input = `${dir}/${instance}.html`;
  const serialized = JSON.stringify(
    requests.map((request) => ({ ...request, attempt: request.attempt ?? crypto.randomUUID() })),
  ).replaceAll("<", "\\u003c");
  await Bun.write(
    input,
    `<!doctype html><body><main></main><script>const requests=${serialized};${PAGE}</script>`,
  );
  const browser = Bun.spawn(
    [
      Bun.env.SEATD_WEB_TEST_CHROMIUM ?? DEFAULT_BROWSER,
      "--headless",
      "--no-first-run",
      "--disable-background-networking",
      "--disable-sync",
      "--disable-extensions",
      `--user-data-dir=${dir}/profile-${instance}`,
      "--dump-dom",
      Bun.pathToFileURL(input).href,
    ],
    { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
  );
  const [code, html, error] = await Promise.all([
    browser.exited,
    new Response(browser.stdout).text(),
    new Response(browser.stderr).text(),
  ]);
  const encoded = html.match(RECORDINGS)?.groups?.encoded;
  if (code !== 0 || !encoded) {
    throw new Error(`Browser produced no held-out evidence: ${error}`);
  }
  return JSON.parse(decodeURIComponent(encoded));
}

async function play(dir: string, requests: Request[]): Promise<Recording[]> {
  const rows = await observe(dir, requests);
  const path = `${dir}/capture-${crypto.randomUUID()}.json`;
  await Bun.write(path, JSON.stringify(rows));
  return Bun.file(path).json();
}

async function runCohort(
  dir: string,
  capture: Capture,
  requests: Request[],
): Promise<{
  responses: Recording[];
  originals: Recording[];
  outcome: ReturnType<Capture["append"]> | { status: "empty" };
}> {
  const snapshot = capture.read();
  if (snapshot.plan.batch.slots.length === 0) {
    return { responses: [], originals: [], outcome: { status: "empty" as const } };
  }
  const work = requests.slice(0, snapshot.authorizedStop?.after ?? requests.length);
  const slots = work.map(({ trial }, index) => {
    const slot = snapshot.plan.batch.slots[index];
    if (!slot) {
      throw new Error("Missing logical slot");
    }
    return { trial, id: slot.id };
  });
  const attempts = capture.begin(slots);
  const responses = await play(
    dir,
    work.map((request, index) => {
      const allocation = attempts[index];
      if (!allocation) {
        throw new Error("Missing browser allocation");
      }
      return { ...request, attempt: allocation.attempt };
    }),
  );
  if (responses.length !== work.length) {
    throw new Error("Incomplete browser capture");
  }
  let outcome = capture.append(
    responses.map((row, index) => {
      const slot = slots[index];
      if (!slot) {
        throw new Error("Foreign browser response");
      }
      return { ...slot, row };
    }),
  );
  const originals = [...responses];
  let remaining = snapshot.plan.replacements;
  await work.reduce(async (prior, request, index) => {
    await prior;
    const slot = slots[index];
    const row = responses[index];
    if (!(slot && row && remaining) || row.healthy || !row.cleaned) {
      return;
    }
    const [replacement] = capture.begin([slot]);
    if (!replacement) {
      throw new Error("Missing replacement allocation");
    }
    remaining -= 1;
    const { fault: _fault, ...fresh } = request;
    const [retried] = await play(dir, [{ ...fresh, attempt: replacement.attempt }]);
    if (!retried) {
      throw new Error("Missing replacement response");
    }
    outcome = capture.append([{ ...slot, row: retried }]);
    responses[index] = retried;
  }, Promise.resolve());
  if (snapshot.authorizedStop) {
    outcome = capture.stop(snapshot.authorizedStop.after, snapshot.authorizedStop.reason);
  }
  return { responses, originals, outcome };
}

async function exam(dir: string, served: string, rule: Strategy): Promise<Report> {
  const direct = manifest("dispatch");
  const families = [manifest("receiving"), manifest("returns")];
  const requests: Request[] = [];
  function enqueue(trials: Trial[], policy: Rule): void {
    for (const trial of trials) {
      requests.push({ trial, rule: policy, served, hasInjection: false });
    }
  }
  enqueue(direct, rule);
  for (const trials of families) {
    enqueue(trials, "baseline");
    enqueue(trials, rule);
  }
  const slots = requests.map(({ trial }, index) => ({ trial, id: String(index) }));
  using capture = new Capture(
    `${dir}/captures.sqlite`,
    roster(
      `exam-${served}`,
      slots.map((slot) => slot.id),
      served,
      { minimum: 0 },
    ),
  );
  const { responses, outcome } = await runCohort(dir, capture, requests);
  if (outcome.status !== "complete") {
    return reportFor(served, { trials: direct, responses: [] }, []);
  }
  const take = (trials: Trial[]): Cohort => ({ trials, responses: responses.splice(0, trials.length) });
  const performance = take(direct);
  const comparisons: Comparison[] = families.map((trials) => ({
    family: trials[0]?.family ?? "",
    control: take(trials),
    authored: take(trials),
  }));
  return reportFor(served, performance, comparisons);
}

export { exam, manifest, observe, play, runCohort };
