import { button, byId, element, planRows, fields as renderFields, status } from "./console-view.js";

const fields = (record) => renderFields(record, openRun);
const secret = location.hash.slice(1);
history.replaceState(null, "", location.pathname);
const dialog = document.querySelector("dialog");
const searchDelay = 200;
const updateDelay = 5000;
const pageSize = 50;
let offset = 0;
let active = "";
let cursors = [];
let generation = 0;
let busy = false;
let changing = false;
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
  if (record.seq && record.cause > 0 && record.cause < record.seq) {
    panel.append(button(`Go to cause #${record.cause}`, () => page([...cursors, record.cause + 1])));
  }
  if (!record.outcome && record.operation) {
    panel.append(element("p", "No outcome on this record. Do not assume it is safe to repeat."));
  }
  panel.scrollIntoView({ block: "nearest" });
}
function openRun(id) {
  active = id;
  byId("inspect").dataset.pinned = "";
  cursors = [];
  shown = "";
  listing = "";
  byId("title").textContent = id;
  for (const target of ["summary", "inspect", "events", "current", "choice", "actions", "plan", "notice"]) {
    byId(target).replaceChildren();
  }
  byId("title").focus();
  void refresh();
}
function page(next) {
  cursors = next;
  byId("inspect").dataset.pinned = "";
  byId("events").scrollTop = 0;
  void refresh();
}
function displayRuns(data) {
  byId("prev").disabled = offset === 0;
  byId("next").disabled = !data.more;
  const key = JSON.stringify([data, active, offset]);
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
    node.append(
      element("b", run.id),
      status(run.phase),
      element("small", `${run.batch ?? "Revision"} / ${run.revision}`),
    );
    runs.append(node);
    if (run.id === focused) {
      node.focus({ preventScroll: true });
    }
  }
  if (data.runs.length === 0) {
    runs.textContent = "No runs here. Check the filters or start a program.";
  }
}
async function change(id, label, body) {
  if (changing) {
    return;
  }
  byId("confirm").textContent = label;
  byId("target").textContent = `Run: ${id}. This changes running work.`;
  byId("accept").textContent = label;
  dialog.returnValue = "";
  dialog.showModal();
  await new Promise((resolve) => {
    dialog.onclose = resolve;
  });
  if (dialog.returnValue !== "yes" || active !== id) {
    return;
  }
  changing = true;
  byId("notice").textContent = "Sending…";
  try {
    await request("/action", body);
    if (active === id) {
      byId("choice").replaceChildren();
      byId("notice").textContent = "Request accepted. Check the recorded state below.";
    }
  } catch (error) {
    if (active === id) {
      byId("notice").textContent = `${error.message} Check history before trying again.`;
    }
  } finally {
    changing = false;
    void refresh();
  }
}
async function menu(id, revision) {
  const area = byId("choice");
  area.textContent = "Reading options…";
  const key = shown;
  try {
    const {
      run,
      decision,
      checkpoint,
      options,
      context,
      revision: version,
    } = await request("/action", { action: "menu", id });
    if (active !== id || key !== shown) {
      return;
    }
    if (run !== id || version !== revision) {
      throw new Error("Decision changed. Refresh to see the latest options.");
    }
    area.replaceChildren(fields({ decision, checkpoint, context }));
    for (const option of options) {
      const selection = { run, decision, checkpoint, revision: version, option };
      area.append(
        button(`Choose ${option}`, () => change(id, `Choose ${option}`, { action: "select", id, selection })),
      );
    }
  } catch (error) {
    if (active === id && key === shown) {
      area.textContent = error.message;
    }
  }
}
function controls({ id, phase, revision, hasJournal }) {
  const actions = byId("actions");
  actions.replaceChildren();
  if (phase === "choosing") {
    actions.append(button("View choices", () => menu(id, revision)));
  }
  if (hasJournal && phase !== "closed") {
    const stop = button("Stop run", () => change(id, "Stop run", { action: "cancel", id }));
    stop.id = "stop";
    actions.append(stop);
  }
}
function historyRows(events, more) {
  const list = byId("events");
  list.replaceChildren();
  for (const event of events) {
    const row = button("", () => inspect(event));
    row.append(
      element("code", `#${event.seq}`),
      element("span", [event.kind, event.action ?? event.event].filter(Boolean).join(" / ")),
      element("em", "→"),
      status(event.outcome ?? event.disposition ?? event.phase ?? "Unknown"),
    );
    list.append(row);
  }
  if (events.length === 0) {
    list.textContent = "No events recorded on this page.";
  }
  byId("older").disabled = !more;
  byId("older").onclick = () => page([...cursors, events.at(-1).seq]);
  byId("latest").disabled = cursors.length === 0;
  byId("newer").disabled = cursors.length === 0;
}
function displayRun(data) {
  const { id, name, revision, phase, disposition, nodes, events, more, ...current } = data;
  const key = JSON.stringify([id, revision, phase, cursors, current, disposition]);
  if (key === shown) {
    return;
  }
  shown = key;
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
  controls(data);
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
  planRows(nodes, inspect, events, current);
  historyRows(events, more);
  if (!byId("inspect").dataset.pinned && events.length > 0) {
    byId("inspect").replaceChildren(fields(events[0]));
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
    if (active) {
      const params = new URLSearchParams({ id: active });
      if (cursors.length > 0) {
        params.set("before", String(cursors.at(-1)));
      }
      const run = await request(`/api?${params}`);
      if (version !== generation) {
        return;
      }
      displayRun(run);
    }
    byId("sync").textContent = `Updated ${new Date().toLocaleTimeString()}`;
  } catch (error) {
    if (version === generation) {
      byId("sync").textContent = `Stale / ${error.message}`;
      byId("actions").replaceChildren();
      byId("choice").replaceChildren();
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
byId("latest").onclick = () => page([]);
byId("newer").onclick = () => page(cursors.slice(0, -1));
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
  if (secret && !document.hidden && !busy && !changing && !dialog.open) {
    void refresh();
  }
}, updateDelay);
