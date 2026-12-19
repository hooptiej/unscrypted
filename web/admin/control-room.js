// The control room (#128). Its one action is restarting a container. All server text goes in as text, never as HTML.
const $ = (s) => document.querySelector(s);
const el = (tag, cls, ...kids) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  n.append(...kids.filter((k) => k !== null));
  return n;
};
const row = (a, b) => el("div", "row", el("span", "", a), el("span", "", b));
const dot = (state) => el("span", `dot ${state === "ok" ? "" : state}`);
const when = (ms) => (ms ? new Date(ms).toLocaleString() : "never");
const gb = (b) => (b === null || b === undefined ? "?" : b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.round(b / 1e6)} MB`);
const last = (a) => (a.length ? Math.round(a[a.length - 1]) : "?");
const spark = (data) => {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg"), line = document.createElementNS(ns, "polyline");
  const max = Math.max(1, ...data);
  svg.setAttribute("class", "spark");
  svg.setAttribute("viewBox", `0 0 ${Math.max(1, data.length - 1)} 60`);
  svg.setAttribute("preserveAspectRatio", "none");
  line.setAttribute("points", data.map((v, i) => `${i},${58 - (v / max) * 54}`).join(" "));
  svg.append(line);
  return svg;
};
const mbit = (series) => (series.length ? `${(series[series.length - 1] / 1000).toFixed(1)} Mbit/s` : "?");

const latestRestart = (name) => (lastGood?.restarts ?? []).find((r) => r.container === name);
const restartLine = (name) => {
  const r = latestRestart(name);
  if (!r) return null;
  if (r.state === "restarting") return el("small", "", `Restarting… asked ${when(r.at)}`);
  if (r.state === "failed") return el("p", "warnline", `Restart failed ${when(r.doneAt)}: ${r.detail}`);
  return el("small", "", `Restarted ${when(r.doneAt)}. ${r.detail}`);
};

function restartButton(c) {
  const b = el("button", "restart", "Restart");
  b.type = "button";
  const busy = latestRestart(c.name)?.state === "restarting";
  b.disabled = busy || c.state === "missing";
  if (b.disabled) b.title = busy ? "Already restarting." : "Docker has no container by this name, so there is nothing to restart.";
  b.addEventListener("click", async () => {
    const own = (c.image ?? "").startsWith("unscrypted:")
      ? "\n\nThis is part of unscrypted: this page may lose contact for a while, and cameras may briefly drop out of Apple Home."
      : "";
    if (!confirm(`Restart ${c.name}? It will be unavailable for a short while.${own}`)) return;
    b.disabled = true;
    try {
      await api("/api/control-room/restart", { method: "POST",
        headers: { "content-type": "application/json", "x-csrf-token": csrf }, body: JSON.stringify({ container: c.name }) });
      b.textContent = "Restarting…";
      $("#notice").textContent = `Restarting ${c.name}. The Projects panel shows how it went.`;
    } catch (e) {
      b.disabled = false;
      $("#notice").textContent = `${c.name} was not restarted. ${e.message}`;
    }
    $("#notice").hidden = false;
  });
  return b;
}

const panels = {
  speed: { title: "Internet speed", source: "speed", body: (s) => [
    row("Connection", s.online === false ? "down" : s.testing ? "testing…" : "up"),
    ...(s.last ? [row("Down", `${s.last.down} Mbit/s`), row("Up", `${s.last.up} Mbit/s`), row("Ping", `${s.last.ping} ms`), row("Tested", when(s.last.at)),
      spark(s.history.map((h) => h.down))] : [el("p", "", "Not tested yet.")]),
    ...(s.failure ? [el("p", "warnline", `Last test failed: ${s.failure.why}`)] : [])] },
  machine: { title: "Machine", source: "machine", body: (m) => [
    row("CPU", `${last(m.cpu)}%`), spark(m.cpu),
    row("CPU temperature", `${last(m.cpuTemp)} °C`),
    row("Memory free", `${gb(m.memFree[m.memFree.length - 1])} of ${gb(m.memTotal)}`),
    row("Up", `${Math.floor(m.uptime / 86400)} days`)] },
  network: { title: "NAS network", source: "machine", body: (m) => (m.netIn.length
    ? [row("In", mbit(m.netIn)), spark(m.netIn), row("Out", mbit(m.netOut)), spark(m.netOut)]
    : [el("p", "", "No network interface is set (UNSCRYPTED_NAS_IFACE).")]) },
  storage: { title: "Storage", source: "storage", body: (s) => [
    ...s.pools.flatMap((p) => {
      const fill = el("i");
      fill.style.width = `${(p.allocated / p.size) * 100}%`;
      return [row(el("span", "", dot(p.healthy ? "ok" : "bad"), p.name), `${Math.round((p.allocated / p.size) * 100)}% full`),
        el("div", "meter", fill), row("Last scrub", `${when(p.scrubEnded)}, ${p.scrubErrors ?? "?"} errors`)];
    }),
    ...s.copies.map((c) => row(`Copy ${c.name}`, `${c.state.toLowerCase()}, ${when(c.at)}`))] },
  disks: { title: "Disks", source: "disks", wide: true, body: (disks) => (disks.length
    ? [el("div", "disks", ...disks.map((k) => el("div", `disk ${k.state}`,
      el("b", "", dot(k.state), k.tail ? `…${k.tail}` : k.device),
      el("div", "", k.error ?? `${k.temperature ?? "?"} °C`),
      el("div", "", k.error ? "" : k.unreadable ? `${k.unreadable} unreadable sectors` : k.moved ? `${k.moved} moved sectors` : "no bad sectors"),
      el("small", "", k.error ? "" : k.selfTest ?? "no self-test yet"))))]
    : [el("p", "", "No disks are listed in collector.json.")]) },
  projects: { title: "Projects", source: "projects", wide: true, body: (list) => [el("div", "projects", ...list.map((p) =>
    el("div", "project", el("h3", "", p.name), ...p.containers.map((c) => el("div", "ctr",
      el("div", "ctrhead", el("span", "", dot(c.state === "running" && c.health !== "unhealthy" ? "ok" : "bad"), c.name), restartButton(c)),
      restartLine(c.name),
      el("small", "", c.state === "running"
        ? `${c.health ?? "running"} · ${c.image} · up since ${when(Date.parse(c.startedAt))} · ${c.restarts} restarts · CPU ${c.cpu ?? "?"}% · ${gb(c.memory)}`
        : c.state),
      ...c.errors.map((e) => el("code", "", e)))))))] },
  notices: { title: "NAS alerts and updates", source: "notices", wide: true, body: (n) => [
    ...(n.updateAvailable ? [el("p", "warnline", "A NAS update is waiting.")] : []),
    ...n.alerts.map((a) => row(el("span", "", dot(a.level === "INFO" || a.level === "NOTICE" ? "ok" : a.level === "WARNING" ? "warn" : "bad"), a.text), when(a.at))),
    ...(n.alerts.length ? [] : [el("p", "", "No alerts.")])] },
};

let hidden = [], csrf = "", lastGood = null;
let opened = null;   // the hidden panel whose problems are listed under the summary line

// One line: how many problems each panel has. The details live in the panels, so they aren't repeated
// here; a hidden panel still counts, and pressing it lists its problems.
function drawAlarm(problems) {
  const counts = new Map();
  for (const p of problems) counts.set(p.panel, [...(counts.get(p.panel) ?? []), p]);
  if (!hidden.includes(opened) || !counts.has(opened)) opened = null;
  const chips = [...counts].map(([key, list]) => {
    const off = hidden.includes(key);
    const chip = el("button", "chip", dot(list.some((p) => p.level === "bad") ? "bad" : "warn"),
      `${panels[key].title} ${list.length}${off ? " (hidden)" : ""}`);
    chip.type = "button";
    chip.addEventListener("click", () => {
      if (!off) { document.getElementById(`panel-${key}`)?.scrollIntoView({ behavior: "smooth" }); return; }
      opened = opened === key ? null : key;
      drawAlarm(problems);
    });
    return chip;
  });
  $("#alarm").replaceChildren(el("div", "chips", el("b", "", "Needs attention:"), ...chips),
    ...(opened ? counts.get(opened).map((p) => el("div", "", dot(p.level), p.text)) : []));
  $("#alarm").hidden = problems.length === 0;
}

function showError(message) {
  $("#error").textContent = message;
  $("#error").hidden = false;
}

function draw(overview) {
  const shown = [];
  for (const [key, panel] of Object.entries(panels)) {
    if (hidden.includes(key)) continue;
    const s = overview[panel.source];
    const box = el("section", `box ${panel.wide ? "wide" : ""}`, el("h2", "", panel.title));
    if (s === null) {
      box.append(el("p", "", "The NAS connection isn't set up (UNSCRYPTED_NAS_URL)."));
    } else {
      if (s.error) box.append(el("p", "warnline", `Couldn't refresh: ${s.error}`));
      box.append(el("div", "age", `read ${when(s.at)}`));
      if (s.value !== null) box.append(...panel.body(s.value));
    }
    box.id = `panel-${key}`;
    shown.push(box);
  }
  $("#panels").replaceChildren(...shown);
  drawAlarm(overview.problems);
}

async function api(url, options) {
  const res = await fetch(url, options);
  let body;
  try { body = await res.json(); } catch { throw new Error(`The admin pane answered ${res.status} with something unreadable. Reload the page.`); }
  if (res.status === 401) location.href = "/?next=%2Fcontrol-room#/login";
  if (!res.ok) throw new Error(`${body.error.happened} ${body.error.next}`);
  return body;
}

async function refresh() {
  try {
    const data = await api("/api/control-room");
    hidden = data.hidden;
    const first = lastGood === null;
    lastGood = data.overview;
    draw(lastGood);
    if (first) toggles();
    $("#error").hidden = true;
    $("#age").textContent = `Read ${new Date().toLocaleTimeString()}`;
  } catch (e) {
    showError(e.message);
    $("#age").textContent = lastGood ? "Showing old figures" : "Nothing to show";
  }
  setTimeout(refresh, 10_000);
}

function toggles() {
  $("#toggles").replaceChildren(...Object.entries(panels).map(([key, panel]) => {
    const box = el("input");
    box.type = "checkbox";
    box.checked = !hidden.includes(key);
    box.addEventListener("change", async () => {
      const next = box.checked ? hidden.filter((h) => h !== key) : [...hidden, key];
      try {
        hidden = (await api("/api/control-room/hidden", { method: "PUT",
          headers: { "content-type": "application/json", "x-csrf-token": csrf }, body: JSON.stringify({ hidden: next }) })).hidden;
        draw(lastGood);
      } catch (e) {
        box.checked = !box.checked;
        showError(e.message);
      }
    });
    return el("label", "", box, panel.title);
  }));
}

try {
  const session = await api("/api/session");
  csrf = session.csrf;
  $("#build").textContent = session.build;
  await refresh();
} catch (e) {
  showError(`The control room couldn't start: ${e.message}`);
  $("#age").textContent = "Nothing to show";
}
