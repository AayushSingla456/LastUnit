"use strict";

const byId = (id) => document.getElementById(id);
const scenarios = document.querySelector("fieldset");
const sessionKey = "lastunit.run";
const states = ["idle", "racing", "held", "recovering", "sold", "expired"];
const number = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });

let session;
let snapshot;
let pollTimer;
let polling;
let pending = "";
let disconnected = false;
let followUntil = 0;
let frames;
let playback;

try {
  const saved = JSON.parse(sessionStorage.getItem(sessionKey));
  if (saved?.id && saved.token) session = saved;
} catch {
  console.debug("LastUnit session storage unavailable");
}

function saveSession(data) {
  session = data ? { id: data.id, token: data.token } : null;
  try {
    if (session) sessionStorage.setItem(sessionKey, JSON.stringify(session));
    else sessionStorage.removeItem(sessionKey);
  } catch {
    console.debug("LastUnit session will last until reload");
  }
}

async function request(url, { body, token, signal } = {}) {
  const headers = { Accept: "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body) headers["Content-Type"] = "application/json";
  const timeout = AbortSignal.timeout(15000);
  const response = await fetch(url, {
    method: body ? "POST" : "GET",
    headers,
    body: body && JSON.stringify({ ...body, requestId: crypto.randomUUID() }),
    cache: "no-store",
    signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
  });
  console.debug("LastUnit", body ? "POST" : "GET", url, response.status);
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const message = data?.error || `Request failed (HTTP ${response.status}).`;
    throw Object.assign(new Error(message), { status: response.status });
  }
  if (!data) throw new Error("The server returned an unreadable response.");
  return data;
}

function validSnapshot(data) {
  return (
    data?.id &&
    states.includes(data.status) &&
    Array.isArray(data.events) &&
    Number.isFinite(data.now)
  );
}

function report(error) {
  byId("error").textContent =
    error.name === "TimeoutError"
      ? "The request timed out."
      : error instanceof TypeError
        ? "Couldn’t reach the simulator. Check your connection."
        : error.message;
  byId("notice").hidden = false;
  byId("retry").textContent = session ? "Refresh run" : "Retry";
  byId("offer").disabled = false;
}

function stopPolling() {
  clearTimeout(pollTimer);
  polling?.abort();
  polling = null;
}

function schedulePoll() {
  if (frames || disconnected || !snapshot) return;
  const active = ["racing", "held", "recovering"].includes(snapshot.status);
  // A notification may still be retrying after the sale has committed.
  if (active || Date.now() < followUntil) {
    pollTimer = setTimeout(() => sync("poll"), 1000);
  }
}

// Snapshots include only the newest events. Fill gaps when a batch outruns polling.
async function completeTimeline(path, data, replace, signal) {
  const recent = data.events;
  if (!recent.length || recent[0].seq <= 1) return;
  const previous =
    !replace && snapshot?.id === data.id && snapshot.scenario === data.scenario
      ? snapshot.events.filter((event) => event.seq < recent[0].seq)
      : [];
  let after = previous.at(-1)?.seq ?? 0;
  while (after + 1 < recent[0].seq) {
    const page = await request(`${path}/events?after=${after}`, {
      token: session.token,
      signal,
    });
    const older = page.events.filter(
      (event) => event.seq > after && event.seq < recent[0].seq,
    );
    if (!older.length) break;
    previous.push(...older);
    after = older.at(-1).seq;
  }
  data.events = previous.concat(recent);
}

// User actions supersede in-flight reads. A mutation is never retried automatically.
async function sync(action = "refresh", payload) {
  if (pending || frames) return;
  stopPolling();
  const background = action === "poll";
  if (background) polling = new AbortController();
  else {
    pending = action;
    byId("notice").hidden = true;
    updateControls();
  }
  const signal = polling?.signal;
  const creating = !session;
  const path = creating
    ? "/api/runs"
    : `/api/runs/${encodeURIComponent(session.id)}`;
  try {
    const data = await request(payload ? `${path}/${action}` : path, {
      body: creating ? {} : payload,
      token: session?.token,
      signal,
    });
    if (signal?.aborted) return;
    if (
      !validSnapshot(data) ||
      ((creating || action === "reset") && !data.token)
    ) {
      throw new Error("Incomplete run data. Refresh to reconnect.");
    }
    if (creating || action === "reset") saveSession(data);
    disconnected = false;
    if (!background || data.status !== snapshot?.status) {
      followUntil = data.status === "sold" ? Date.now() + 6500 : 0;
    }
    if (payload || data.id !== snapshot?.id) byId("events").scrollTop = 0;
    if (!creating && action !== "reset") {
      try {
        await completeTimeline(path, data, action === "faults", signal);
      } catch {
        if (!signal?.aborted)
          report(
            new Error(
              "Showing recent events only. Earlier events couldn’t be loaded.",
            ),
          );
      }
      if (signal?.aborted) return;
    }
    snapshot = data;
    render(data);
    if (
      action === "faults" &&
      byId("summary").getBoundingClientRect().bottom < 0
    ) {
      byId("summary").scrollIntoView({ block: "center" });
    }
  } catch (error) {
    if (signal?.aborted) return;
    if (!creating && [401, 403, 404, 410].includes(error.status)) {
      saveSession(null);
      if (action === "refresh") {
        pending = "";
        return sync("create");
      }
      error.message =
        "This run is no longer available. Retry to start a new run.";
    }
    disconnected = true;
    report(error);
  } finally {
    if (!signal?.aborted && (background || pending === action)) {
      if (background) polling = null;
      else pending = "";
      updateControls();
      schedulePoll();
    }
  }
}

function time(ms) {
  const minutes = Math.floor(ms / 60000);
  const seconds = Math.floor(ms / 1000) % 60;
  return (
    [minutes, seconds].map((n) => String(n).padStart(2, "0")).join(":") +
    "." +
    String(Math.floor(ms % 1000)).padStart(3, "0")
  );
}

function summary(data) {
  const { status, hold, now, soldTo, attempts } = data;
  switch (status) {
    case "idle":
      return "Race 500 simulated shoppers for the last pair in stock.";
    case "racing":
      return `${number.format(attempts)} of 500 checkout attempts processed.`;
    case "held": {
      if (!hold) return "Waiting for hold details…";
      const left = Math.max(0, Math.ceil((hold.expiresAt - now) / 1000));
      return `Shopper #${hold.shopper} holds the pair for ${left}s more.`;
    }
    case "recovering":
      return "Recovery in progress. The simulator will retry automatically.";
    case "sold":
      return soldTo == null
        ? "Sale confirmed."
        : `Shopper #${soldTo} secured the last pair.`;
    case "expired":
      return "The hold expired before checkout. Start a new run to race again.";
  }
}

function updateControls() {
  const data = frames ? frames[byId("frame").selectedIndex] : snapshot;
  const status = data?.status;
  const held = status === "held" && data.hold;
  const finished = status === "sold" || status === "expired";
  const busy = Boolean(pending);
  const locked =
    busy ||
    !!frames ||
    disconnected ||
    !data ||
    status === "racing" ||
    status === "recovering";
  const connection = byId("connection");
  const label = frames
    ? "Replay"
    : disconnected
      ? "Offline"
      : data
        ? "Live"
        : "Connecting";
  if (connection.textContent !== label) connection.textContent = label;
  connection.dataset.tone = frames
    ? "busy"
    : !disconnected && data
      ? "good"
      : "";
  byId("reset").disabled = locked;
  byId("refresh").disabled = busy || !!frames;
  byId("retry").disabled = busy;
  byId("offer").disabled = busy;
  byId("replay").disabled = busy;
  byId("replay").querySelector("span").textContent = frames
    ? "Exit replay"
    : pending === "replay"
      ? "Loading…"
      : "Replay";
  byId("player").hidden = !frames;
  scenarios.disabled = locked;
  byId("race").hidden = !!held;
  byId("race").disabled = locked || (!finished && status !== "idle");
  byId("race").querySelector("span").textContent = finished
    ? "New run"
    : pending === "race" || status === "racing"
      ? "Racing…"
      : status === "recovering"
        ? "Recovering…"
        : "Race 500 shoppers";
  byId("confirm").hidden = !held;
  byId("confirm").disabled = locked || !held || held.expiresAt <= data.now;
  byId("advance").disabled = locked || !held;
  byId("retryDelivery").hidden = data?.inbox?.status !== "failed";
  byId("retryDelivery").disabled = locked;
  if (!data && disconnected) {
    byId("status").textContent = "Offline";
    byId("summary").textContent = "Reconnect or watch a recorded run.";
    byId("stock").textContent = "Stock unavailable";
    byId("stock").dataset.tone = "";
  }
}

let lastEvents;
function renderEvents(events) {
  const key = JSON.stringify(events);
  if (key === lastEvents) return;
  lastEvents = key;
  const expanded = new Set(
    Array.from(
      byId("events").querySelectorAll("details[open]"),
      (item) => item.dataset.seq,
    ),
  );
  const rows = events
    .slice()
    .reverse()
    .map((event) => {
      const row = document.createElement("li");
      const at = document.createElement("time");
      at.dateTime = `PT${event.at / 1000}S`;
      at.textContent = time(event.at);
      const node = document.createElement("span");
      node.className = "node";
      const message = document.createElement(event.detail ? "details" : "div");
      if (event.detail) {
        message.dataset.seq = event.seq;
        message.open = expanded.has(String(event.seq));
        const title = document.createElement("summary");
        title.textContent = event.message;
        const detail = document.createElement("pre");
        detail.textContent = event.detail;
        message.append(title, detail);
      } else {
        message.textContent = event.message;
      }
      row.append(at, node, message);
      return row;
    });
  byId("events").replaceChildren(...rows);
}

function render(data) {
  document.body.dataset.status = data.status;
  if (byId("status").textContent !== data.status)
    byId("status").textContent = data.status;
  const text = summary(data);
  if (byId("summary").textContent !== text) byId("summary").textContent = text;
  const stock = byId("stock");
  stock.textContent = `${data.available} in stock`;
  stock.dataset.tone = data.available ? "good" : data.hold ? "busy" : "";
  for (const metric of ["attempts", "waiting", "peak", "throughput"]) {
    byId(metric).textContent = number.format(data[metric]);
  }
  byId("recovery").textContent =
    data.recoveryMs == null ? "—" : number.format(data.recoveryMs);
  byId("now").textContent = time(data.now);
  byId("runId").textContent = frames
    ? "Recorded replay · Local run"
    : `Run ${data.id.slice(0, 8)}`;
  for (const button of scenarios.querySelectorAll("button")) {
    button.classList.toggle("active", data.scenario === button.dataset.kind);
  }
  renderEvents(data.events);
}

byId("race").onclick = () =>
  snapshot.status === "idle" ? sync("race", { count: 500 }) : sync("reset", {});
byId("reset").onclick = () => sync("reset", {});
byId("confirm").onclick = () => sync("confirm", { holdId: snapshot.hold.id });
byId("advance").onclick = () => sync("advance", { ms: 30000 });
byId("retryDelivery").onclick = () => sync("retry", {});
byId("refresh").onclick = byId("retry").onclick = () => sync();
scenarios.onclick = (event) => {
  const button = event.target.closest("button[data-kind]");
  if (!button || scenarios.disabled) return;
  const kind = button.dataset.kind;
  const payload = { kind };
  if (kind === "outage" && !byId("queueConfirmation").checked)
    payload.queue = false;
  if (kind === "notification" && byId("exhaustRetries").checked)
    payload.exhaust = true;
  sync("faults", payload);
};

const frame = byId("frame");
function pause() {
  clearInterval(playback);
  playback = null;
  byId("toggle").querySelector("use").setAttribute("href", "#play");
  byId("toggle").querySelector("span").textContent = "Play";
}

function showFrame(index, playing = false) {
  if (!playing || index === frames.length - 1) pause();
  frame.selectedIndex = index;
  byId("prev").disabled = index === 0;
  byId("next").disabled = index === frames.length - 1;
  byId("toggle").disabled = frames.length < 2;
  byId("events").scrollTop = 0;
  render(frames[index]);
  updateControls();
}

async function openReplay() {
  if (pending || frames) return;
  stopPolling();
  pending = "replay";
  updateControls();
  try {
    const data = await request("/replay.json");
    if (!Array.isArray(data) || !data.length || !data.every(validSnapshot)) {
      throw new Error("No recorded frames are available.");
    }
    frame.replaceChildren(
      ...data.map(
        (item, index) =>
          new Option(
            `${index + 1} / ${data.length} · ${item.label || item.scenario || item.status}`,
            index,
          ),
      ),
    );
    frames = data;
    byId("notice").hidden = true;
    showFrame(0);
    frame.focus();
  } catch (error) {
    report(new Error(`Replay unavailable. ${error.message}`));
    schedulePoll();
  } finally {
    pending = "";
    updateControls();
  }
}

function returnToLive() {
  pause();
  frames = null;
  if (snapshot) render(snapshot);
  else {
    document.body.removeAttribute("data-status");
    for (const button of scenarios.querySelectorAll(".active"))
      button.classList.remove("active");
    byId("runId").textContent = "";
    byId("now").textContent = time(0);
    for (const id of ["attempts", "waiting", "peak", "throughput", "recovery"])
      byId(id).textContent = "—";
    renderEvents([]);
  }
  sync();
}

frame.onchange = () => showFrame(frame.selectedIndex);
byId("prev").onclick = () => showFrame(frame.selectedIndex - 1);
byId("next").onclick = () => showFrame(frame.selectedIndex + 1);
byId("toggle").onclick = () => {
  if (playback) return pause();
  if (frame.selectedIndex === frames.length - 1) showFrame(0);
  byId("toggle").querySelector("use").setAttribute("href", "#pause");
  byId("toggle").querySelector("span").textContent = "Pause";
  playback = setInterval(() => showFrame(frame.selectedIndex + 1, true), 1800);
};
byId("offer").onclick = openReplay;
byId("replay").onclick = () => (frames ? returnToLive() : openReplay());
byId("live").onclick = returnToLive;
if (new URLSearchParams(location.search).has("replay")) openReplay();
else sync();
