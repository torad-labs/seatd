import { clearActions, controls, isActing } from "./console-actions.js";
import { historyView } from "./console-history.js";
import { resetMap } from "./console-map.js";
import { button, byId, describeRun, element, fields as renderFields, status } from "./console-view.js";

const fields = (record) => renderFields(record, openRun);
const secret = location.hash.slice(1);

const searchDelay = 200;
const updateDelay = 5000;
const pageSize = 50;
let offset = 0;
let active = "";
let cursors = [];
let generation = 0;
let busy = false;
let frozen = false;
let shown = "";
let listing = "";

async function request(path, body) {
  const headers = { authorization: `Bearer ${secret}` };
  const options = { headers };
  if (body) {
    headers["Content-Type"] = "application/json";
    options.method = "POST";
    options.body = JSON.stringify(body);
  }
  const response = await fetch(path, options);
  const value = await response.json();
  if (!response.ok) {
    throw new Error(value.error);
  }
  return value;
}
function inspect(record) {
  const panel = byId("inspect");
  panel.dataset.pinned = "true";
  panel.replaceChildren(fields(record));
  panel.scrollTop = 0;
  const cause = record.triggerSeq ?? record.dispatch ?? record.cause;
  if (record.seq && cause > 0 && cause < record.seq) {
    panel.append(button(`Go to cause #${cause}`, () => page([...cursors, cause + 1])));
  }
  if (!record.outcome && record.operation) {
    panel.append(element("p", "No outcome on this record. Do not assume it is safe to repeat."));
  }
  if (record.seq) {
    byId("map").scrollIntoView({ block: "nearest" });
  }
}
function openRun(id) {
  active = id;
  resetMap();
  for (const control of ["time", "back", "forward", "older", "newer", "latest"]) {
    const node = byId(control);
    node.disabled = true;
    node.oninput = null;
    node.onclick = null;
  }
  byId("cursor").textContent = "Loading…";
  clearActions();
  frozen = false;
  byId("inspect").dataset.pinned = "";
  cursors = [];
  shown = "";
  listing = "";
  byId("title").textContent = id;
  for (const target of [
    "summary",
    "inspect",
    "events",
    "current",
    "choice",
    "actions",
    "map",
    "notice",
    "explain",
    "safety",
  ]) {
    byId(target).replaceChildren();
  }
  byId("title").focus();
  void refresh();
}
function page(next) {
  cursors = next;
  clearActions();
  frozen = false;
  shown = "";
  byId("inspect").dataset.pinned = "";
  byId("events").scrollTop = 0;
  void refresh();
}
function displayRuns(data) {
  byId("prev").disabled = offset === 0;
  byId("next").disabled = !data.more;
  const key = JSON.stringify([data, active, offset, Math.floor(Date.now() / updateDelay)]);
  if (key === listing) {
    return;
  }
  listing = key;
  const runs = byId("runs");
  const focused = document.activeElement.dataset.run;
  runs.replaceChildren();
  for (const run of data.runs) {
    const node = button("", () => openRun(run.id));
    node.dataset.run = run.id;
    node.setAttribute("aria-current", String(run.id === active));
    describeRun(node, run);
    runs.append(node);
    if (run.id === focused) {
      node.focus({ preventScroll: true });
    }
  }
  if (data.runs.length === 0) {
    runs.textContent = "No runs here. Check the filters or start a program.";
  }
}
function displayRun(data) {
  const { id, name, revision, phase, disposition, events, stamp, nodes, outcomes, more, ...current } = data;
  shown = stamp;
  byId("title").textContent = name ?? id;
  byId("summary").replaceChildren(
    element("code", id),
    " / ",
    status(phase),
    " / ",
    status(disposition ?? "No disposition"),
    ` / Revision ${revision}`,
  );
  byId("choice").replaceChildren();

  const details = byId("current");
  details.replaceChildren();
  const scalar = {};
  for (const [field, value] of Object.entries(current)) {
    if (!Array.isArray(value)) {
      scalar[field] = value;
    } else if (value.length > 0) {
      const group = element("details", "");
      group.append(element("summary", `${field} (${value.length} shown)`), ...value.map(fields));
      details.append(group);
    }
  }
  details.prepend(fields(scalar));
  const select = historyView(
    data,
    (before) => page([...cursors, before]),
    inspect,
    (seq) => {
      frozen = seq !== null;
      byId("latest").disabled = !frozen;
      if (frozen) {
        clearActions();
      } else {
        controls(data, request, refresh);
      }
    },
  );
  byId("latest").onclick = () => page([]);
  byId("newer").onclick = () => page(cursors.slice(0, -1));
  byId("newer").disabled = cursors.length === 0;
  if (cursors.length > 0 && events.length > 0) {
    select(events[0]);
  } else {
    select(null);
    byId("inspect").replaceChildren(fields(events[0] ?? { status: "No journal events" }));
  }
}
async function refreshRun(version) {
  const params = new URLSearchParams({ id: active });
  if (cursors.length > 0) {
    params.set("before", String(cursors.at(-1)));
  }
  if (shown) {
    params.set("known", shown);
  }
  const run = await request(`/api?${params}`);
  if (version !== generation) {
    return;
  }
  if (!(run.unchanged || frozen || isActing())) {
    displayRun(run);
  }
}
async function refresh() {
  const version = generation + 1;
  generation = version;
  busy = true;
  try {
    const query = new URLSearchParams({
      q: byId("search").value,
      phase: byId("filter").value,
      offset: String(offset),
    });
    const data = await request(`/api?${query}`);
    if (version !== generation) {
      return;
    }
    if (!active && data.runs.length > 0) {
      active = data.runs[0].id;
    }
    displayRuns(data);
    if (active && !frozen) {
      await refreshRun(version);
    }
    byId("sync").textContent = `Updated ${new Date().toLocaleTimeString()}`;
  } catch (error) {
    if (version === generation) {
      byId("sync").textContent = `Stale / ${error.message}`;
      clearActions();
      shown = "";
    }
  } finally {
    if (version === generation) {
      busy = false;
    }
  }
}
byId("prev").onclick = () => {
  offset = Math.max(0, offset - pageSize);
  byId("prev").disabled = true;
  void refresh();
};
byId("next").onclick = () => {
  offset += pageSize;
  byId("next").disabled = true;
  void refresh();
};
byId("refresh").onclick = refresh;
let timer;
function search() {
  clearTimeout(timer);
  offset = 0;
  byId("prev").disabled = true;
  byId("next").disabled = true;
  timer = setTimeout(refresh, searchDelay);
}
byId("search").oninput = search;
byId("filter").onchange = search;
void refresh();
setInterval(() => {
  if (secret && !document.hidden && !busy && !isActing()) {
    void refresh();
  }
}, updateDelay);
