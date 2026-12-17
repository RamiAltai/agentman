"use strict";

const COLS = [["todo", "Todo"], ["doing", "In Progress"], ["blocked", "Blocked"], ["done", "Done"]];
const STALE_MINUTES = 30;                   // a doing+assigned card with no activity this long is stale
const STALE_MS = STALE_MINUTES * 60 * 1000; // the card's Stale badge
const STALE_FILTER = STALE_MINUTES + "m";   // ?stale= duration sent when the Stale board-filter is on
const DONE_FETCH_LIMIT = 500;    // done tasks accumulate forever, so only they are capped; open work never is
const ST = { todo: "var(--st-todo)", doing: "var(--st-doing)", blocked: "var(--st-blocked)", done: "var(--st-done)" };
const ST_LABEL = { todo: "Todo", doing: "Doing", blocked: "Blocked", done: "Done" };
// Priority levels by rank (0 urgent .. 3 low): the word, the always-present rank
// token ("P0".."P3", so priority is readable as text, not color alone) and the
// themed --prio-N color (AA-clearing light/dark values in app.css; var() resolves
// in inline style and SVG presentation attributes alike). Every priority label,
// option and color is derived from this table.
const PRIORITIES = ["Urgent", "High", "Normal", "Low"].map((word, rank) =>
  ({ rank, word, token: "P" + rank, color: "var(--prio-" + rank + ")" }));
// prio returns a task's priority level; an unknown value reads as Low.
function prio(n) { return PRIORITIES[n] || PRIORITIES[PRIORITIES.length - 1]; }

// Per-kind feed glyphs (decorative; .ev-text states the event in words). These
// carry the non-color-only meaning the design asks for.
const EV_GLYPH = { claimed: "▸", status: "⇄", done: "✓", blocked: "⏸", comment: "💬", other: "•" };

// Reduced-motion guard for JS-driven animation (the one-shot card flash). CSS
// already disables transitions/animations under reduce; this prevents even
// scheduling the class toggle so we never churn for nothing.
function prefersReducedMotion() {
  try { return window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches; }
  catch (e) { return false; }
}

const FEED_W_KEY = "am.feedW", FEED_COLLAPSED_KEY = "am.feedCollapsed";
const RAIL_COLLAPSED_KEY = "am.railCollapsed";
const THEME_KEY = "am.theme";
const FEATURES_KEY = "am.features";

let projects = [];
let selected = new Set();    // selected project slugs; empty = "All" (within the current view)
let view = "overview";       // "overview" (category home) | "all" (cross-category board) | "category"
let activeCategory = "";     // category slug when view==="category"
let categories = [];         // CategoryStat[] for the overview (counts + active_agents)
let pendingProject = "";     // a project slug to auto-select after the next applyView() (see goProject)
let tasks = new Map();       // id -> task (terse)
let doneCapped = false;      // true when the done fetch hit DONE_FETCH_LIMIT (done column shows "N+")
let cursor = 0;              // highest event id seen (SSE since=)
let streamDropped = false;   // the stream errored; the next onopen resyncs (the server replays at most 500 missed events)
let resyncTimer = null, resyncDelay = 1000; // retry of a failed live reconcile (capped backoff)
let es = null, backoff = 1000, openTaskId = null, lastFocus = null, dragId = null;
let filterQ = "";            // search-box text filter (server-side ?q=)
let filterLabel = "";        // active label filter (server-side ?label=)
let filterReady = false;     // board filter: ready tasks only (server-side ?ready=true)
let filterBlocked = false;   // board filter: blocked tasks only (server-side ?blocked=true)
let filterStale = false;     // board filter: stale claims only (server-side ?stale=)
let filterMine = "";         // board filter: assignee (server-side ?assignee=)
let filterMetaKey = "";      // board filter: tasks carrying a meta key (server-side ?meta_key=)
let searchTimer = null;      // search-box input debounce
let feedOldest = 0;          // lowest event id currently in #feedList (0 = none loaded)
let feedCap = 200;           // #feedList row cap; each "Load older" page raises it by the rows it added,
                             // so live events don't pop rows the user just loaded
let loadOlderBtn = null;     // reference to the "Load older" button element
let boardSeq = 0, feedSeq = 0; // request generations: a load whose response is no longer the latest is dropped
let featuresMode = false;     // the board area shows features instead of status columns
let features = [];            // GET /api/features for the current scope
const openFeatures = new Set(); // unfolded in this session: feature ids, and "done:<id>" for finished pieces
let openLinks = new Set();   // ids linked to the task in the open modal, in any project
let depTimer = null;         // prerequisite box search debounce
const coalesceTimers = {};   // key -> pending timer (see coalesce)

const $ = (id) => document.getElementById(id);

// coalesce runs fn once, ms after the first call for key since the last run. Live
// event bursts share one refresh, and unlike a clear-and-rearm debounce a steady
// stream cannot postpone it indefinitely: it fires at least every ms.
function coalesce(key, fn, ms) {
  if (coalesceTimers[key]) return;
  coalesceTimers[key] = setTimeout(() => { coalesceTimers[key] = null; fn(); }, ms);
}

// Storage may be unavailable (private mode, sandboxed iframe) — never let it break the app.
function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* ignore */ } }

// el builds DOM safely: string children become text nodes (never innerHTML),
// so agent-supplied titles/comments can't inject markup. An on* prop must be a
// function; a string one would become an inline-script attribute, so it is dropped.
function el(tag, props, ...kids) {
  const n = document.createElement(tag);
  props = props || {};
  for (const k in props) {
    const v = props[k];
    if (v == null) continue;
    if (k === "class") n.className = v;
    else if (k === "value") n.value = v;
    else if (k.startsWith("on")) { if (typeof v === "function") n.addEventListener(k.slice(2).toLowerCase(), v); }
    else n.setAttribute(k, v);
  }
  for (const kid of kids) {
    if (kid == null) continue;
    n.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return n;
}

// onActivate returns a keydown handler that runs fn on Enter or Space, the keys
// that activate a role="button"/"link" element. Pass the same fn as its onclick.
function onActivate(fn) {
  return (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); fn(e); } };
}

// ---------- loading skeletons + toasts (additive, el()-only) ----------

// boardSkeleton renders placeholder columns/cards into #board before the first
// real data arrives. renderBoard() replaces it via replaceChildren().
function boardSkeleton() {
  const board = $("board");
  if (!board || board.childElementCount) return; // don't clobber real content
  board.replaceChildren();
  for (const [key] of COLS) {
    const col = el("div", { class: "col skeleton", "aria-hidden": "true" });
    col.append(el("div", { class: "colhead" }, el("span", { class: "swatch", style: "background:" + ST[key] }), ""));
    const cards = el("div", { class: "cards" });
    for (let i = 0; i < 3; i++) {
      cards.append(el("div", { class: "skel-card" },
        el("div", { class: "skel-line short" }),
        el("div", { class: "skel-line title" }),
        el("div", { class: "skel-line" })));
    }
    col.append(cards);
    board.append(col);
  }
}

// feedSkeleton renders placeholder rows into #feedList before the first feed load.
function feedSkeleton() {
  const list = $("feedList");
  if (!list || list.childElementCount) return;
  list.replaceChildren();
  for (let i = 0; i < 6; i++) {
    list.append(el("li", { class: "skel-feed skeleton", "aria-hidden": "true" },
      el("span", { class: "skel-line", style: "width:10px;height:10px;border-radius:50%" }),
      el("span", { class: "skel-line" }),
      el("span", { class: "skel-line short", style: "width:32px" })));
  }
}

// showToast surfaces a transient, non-blocking message in a bottom-center
// aria-live region (a supplement to alert(), not a replacement). Built via el().
let toastRegion = null;
function showToast(msg, kind) {
  if (!toastRegion) {
    toastRegion = el("div", { class: "toast-region", role: "status", "aria-live": "polite" });
    document.body.append(toastRegion);
  }
  const close = () => { if (toast.parentNode) toast.remove(); };
  const toast = el("div", { class: "toast" + (kind === "ok" ? " toast-ok" : "") },
    el("span", { class: "toast-msg" }, String(msg)),
    el("button", { class: "toast-x", "aria-label": "Dismiss", onclick: close }, "✕"));
  toastRegion.append(toast);
  setTimeout(close, 6000);
}

async function api(method, path, body) {
  const opt = { method, headers: { "X-Agent": "human" } };
  if (body) { opt.headers["Content-Type"] = "application/json"; opt.body = JSON.stringify(body); }
  const r = await fetch(path, opt);
  const txt = await r.text();
  let data = null;
  if (txt) {
    try { data = JSON.parse(txt); } catch (e) { /* non-JSON body (proxy page, truncated response) — fall through to HTTP-status error */ }
  }
  if (!r.ok) {
    let msg = (data && data.error) || ("HTTP " + r.status);
    // Surface the blocking prerequisites instead of a bare "blocked".
    if (data && data.error === "blocked" && Array.isArray(data.open_prereqs) && data.open_prereqs.length)
      msg = "blocked by " + data.open_prereqs.map((n) => "#" + n).join(" ") + " (prereq not done)";
    const err = new Error(msg);
    err.data = data;
    throw err;
  }
  return data;
}

// viewParams returns the scope query params for data calls (board/feed).
// A single selected project always wins (?project=); otherwise a category view
// scopes to its category (?category=); the "all" view and the overview's global
// feed are unscoped.
function viewParams() {
  if (selected.size === 1) return { project: [...selected][0] };
  if (view === "category" && activeCategory) return { category: activeCategory };
  return {};
}

function qstr(extra) {
  const p = new URLSearchParams(extra || {});
  const scope = viewParams();
  if (scope.project) p.set("project", scope.project);
  else if (scope.category) p.set("category", scope.category);
  const s = p.toString();
  return s ? "?" + s : "";
}

// projectsInView is the set of projects relevant to the current view: the active
// category's projects in a category board, or all projects in the "all" view.
function projectsInView() {
  if (view === "category" && activeCategory) return projects.filter((p) => p.category === activeCategory);
  return projects;
}

function setStatus(text, cls) {
  const e = $("status");
  e.className = "status " + (cls || "");
  e.querySelector(".status-text").textContent = text;
}

// ---------- load / render ----------

async function loadProjects() {
  projects = await api("GET", "/api/projects");
  renderRail();
  setBreadcrumb();
}

// loadCategories fetches the category list used by the rail tree. loadOverview()
// also sets `categories` (with active_agents), but the board views never call it,
// so init() loads them once up front and live events refresh them on a debounce.
async function loadCategories() {
  categories = await api("GET", "/api/categories");
  renderRail();
}

async function loadBoard() {
  // q/label go here, NOT inside qstr() — qstr is shared by loadFeed/connect,
  // where a search filter is meaningless. Filtering server-side means the SSE
  // debounce (which re-calls loadBoard) keeps the filter across live reloads,
  // and body text can match (the list payload has no body for client matching).
  const extra = {};
  if (filterQ) extra.q = filterQ;
  if (filterLabel) extra.label = filterLabel;
  if (filterReady) extra.ready = "true";
  if (filterBlocked) extra.blocked = "true";
  if (filterStale) extra.stale = STALE_FILTER;
  if (filterMine) extra.assignee = filterMine;
  if (filterMetaKey) extra.meta_key = filterMetaKey;
  // Two fetches: a single capped list sorts by priority first, so old done P0-P2
  // tasks would push open P3 work out of the result. Open statuses are uncapped.
  const seq = ++boardSeq;
  let open, done, feats;
  try {
    [open, done, feats] = await Promise.all([
      api("GET", "/api/tasks" + qstr({ ...extra, status: "todo,doing,blocked" })),
      api("GET", "/api/tasks" + qstr({ ...extra, status: "done", limit: DONE_FETCH_LIMIT })),
      featuresMode ? api("GET", "/api/features" + qstr()) : [],
    ]);
  } catch (e) {
    if (seq !== boardSeq) return; // a newer load owns the board; its outcome is the one to report
    throw e;
  }
  if (seq !== boardSeq) return; // overlapping loads can resolve out of order
  doneCapped = done.length >= DONE_FETCH_LIMIT;
  tasks = new Map(open.concat(done).map((t) => [t.id, t]));
  features = feats;
  renderBoard();
}

async function loadFeed() {
  const seq = ++feedSeq;
  let res;
  try {
    res = await api("GET", "/api/events" + qstr({ tail: 50 }));
  } catch (e) {
    if (seq !== feedSeq) return;
    throw e;
  }
  if (seq !== feedSeq) return; // a newer load (view/selection change) owns the feed
  const list = $("feedList");
  list.replaceChildren();
  feedCap = 200; // reset pagination state on full reload
  if (!res.events.length) {
    list.append(el("li", { class: "feed-empty" }, "No activity yet"));
    feedOldest = 0;
  } else {
    for (const ev of res.events) list.append(feedItem(ev)); // newest-first
    // Track the oldest (minimum) event id currently shown.
    feedOldest = res.events.reduce((min, ev) => ev.id < min ? ev.id : min, res.events[0].id);
  }
  cursor = Math.max(cursor, res.last_id || 0);

  setLoadOlder(feedOldest > 0);
}

// setLoadOlder drops the "Load older" button or the start-of-activity marker,
// whichever is shown, and with show adds a fresh button. It lives outside
// #feedList so trimFeed can't remove it.
function setLoadOlder(show) {
  const feed = $("feed");
  feed.querySelector(".feed-start-marker")?.remove();
  if (loadOlderBtn) { loadOlderBtn.remove(); loadOlderBtn = null; }
  if (!show) return;
  loadOlderBtn = el("button", { class: "feed-load-older", onclick: loadOlderActivity }, "Load older activity");
  feed.append(loadOlderBtn);
}

function openCount(c) { c = c || {}; return (c.todo || 0) + (c.doing || 0) + (c.blocked || 0); }

// ---------- left rail (primary navigation) ----------
//
// renderRail() rebuilds #railNav from `categories` + `projects` + current nav
// state every time the view/selection/data changes. The rail replaces the old
// header tab strip: it carries Overview, All tasks, a category→project tree with
// open-counts, and the create/manage actions. Built entirely with el().

// railItem builds one navigable row (Overview / All tasks / project / action).
// glyph is a decorative marker node (or null); count is an open-count badge value.
function railItem(opts) {
  const item = el("button", {
    class: "rail-item" + (opts.cls ? " " + opts.cls : "") + (opts.active ? " active" : ""),
    "aria-pressed": opts.active ? "true" : null,
    "aria-current": opts.active ? "true" : null,
    onclick: opts.onclick,
    title: opts.title || null,
  });
  if (opts.glyph != null) item.append(el("span", { class: "rail-glyph", "aria-hidden": "true" }, opts.glyph));
  if (opts.dot) item.append(el("span", { class: "rail-dot", "aria-hidden": "true" }));
  item.append(el("span", { class: "rail-label" }, opts.label));
  if (opts.count) item.append(el("span", { class: "rail-count" }, String(opts.count)));
  return item;
}

function renderRail() {
  const nav = $("railNav");
  if (!nav) return;
  nav.replaceChildren();

  // Top-level destinations.
  nav.append(railItem({
    label: "Overview", glyph: "◳", active: view === "overview",
    onclick: () => { navigate("#/"); closeMobileRail(); },
  }));
  const allOpen = projects.reduce((n, p) => n + openCount(p.counts), 0);
  nav.append(railItem({
    label: "All tasks", glyph: "▤", count: allOpen,
    active: view === "all" && selected.size === 0,
    onclick: () => { navigate("#/all"); closeMobileRail(); },
  }));

  // Category sections, each with its nested project rows. Uncategorized projects
  // (a category slug not in `categories`) collect under a synthetic "Other" group
  // so every project is reachable from the rail.
  const known = new Set(categories.map((c) => c.slug));
  const sections = categories.map((c) => ({ slug: c.slug, name: c.name || c.slug, counts: c.counts }));
  const orphans = projects.filter((p) => !known.has(p.category));
  if (orphans.length) sections.push({ slug: "", name: "Other", counts: null, orphan: true });

  for (const sec of sections) {
    const secEl = el("div", { class: "rail-section" });
    const catActive = view === "category" && activeCategory === sec.slug && selected.size === 0;
    const catProjects = sec.orphan ? orphans : projects.filter((p) => p.category === sec.slug);
    const catOpen = sec.counts ? openCount(sec.counts) : catProjects.reduce((n, p) => n + openCount(p.counts), 0);

    // A category label row is itself a destination (opens the category board);
    // the synthetic "Other" group is a non-clickable header.
    if (sec.orphan) {
      const lbl = el("div", { class: "rail-section-label" }, el("span", { class: "rail-cat-name" }, sec.name));
      if (catOpen) lbl.append(el("span", { class: "rail-count" }, String(catOpen)));
      secEl.append(lbl);
    } else {
      const lbl = el("button", {
        class: "rail-item rail-cat" + (catActive ? " active" : ""),
        "aria-current": catActive ? "true" : null,
        onclick: () => { navigate("#/cat/" + encodeURIComponent(sec.slug)); closeMobileRail(); },
        title: "Open " + sec.name,
      },
        el("span", { class: "rail-glyph", "aria-hidden": "true" }, "▦"),
        el("span", { class: "rail-label rail-cat-name" }, sec.name));
      if (catOpen) lbl.append(el("span", { class: "rail-count" }, String(catOpen)));
      secEl.append(lbl);
    }

    if (!catProjects.length) {
      secEl.append(el("div", { class: "rail-empty" }, "No projects"));
    } else {
      for (const p of catProjects) {
        secEl.append(railItem({
          cls: "rail-project", label: p.name, dot: true, count: openCount(p.counts),
          active: selected.has(p.slug),
          onclick: () => { goProject(p); closeMobileRail(); },
          title: p.name,
        }));
      }
    }
    nav.append(secEl);
  }

  // Footer actions.
  nav.append(el("div", { class: "rail-divider", "aria-hidden": "true" }));
  nav.append(railItem({ cls: "rail-action", label: "New project", glyph: "＋", onclick: () => { openNewProject(); closeMobileRail(); } }));
  nav.append(railItem({ cls: "rail-action", label: "Manage", glyph: "⋯", onclick: () => { openManage(); closeMobileRail(); } }));
}

function renderBoard() {
  const board = $("board");
  board.classList.toggle("features", featuresMode);
  if (featuresMode) { renderFeatures(board); return; }
  board.replaceChildren();
  const visible = selected.size > 0
    ? [...tasks.values()].filter(t => selected.has(t.project))
    : [...tasks.values()];
  if (visible.length === 0) { board.append(boardEmpty()); return; }

  const by = { todo: [], doing: [], blocked: [], done: [] };
  for (const t of visible) (by[t.status] || (by[t.status] = [])).push(t);

  for (const [key, label] of COLS) {
    let list = (by[key] || []).sort((a, b) => a.priority - b.priority || b.id - a.id);
    const total = list.length;
    const plus = key === "done" && doneCapped ? "+" : ""; // the done fetch was capped; total is a floor
    let truncated = false;
    if (key === "done" && list.length > 50) { list = list.slice(0, 50); truncated = true; }

    const col = el("div", {
      class: "col", "data-status": key,
      ondragover: (e) => {
        if (dragId == null) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        e.currentTarget.classList.add("drag-over");
      },
      ondragleave: (e) => { if (!e.currentTarget.contains(e.relatedTarget)) e.currentTarget.classList.remove("drag-over"); },
      ondrop: (e) => {
        e.preventDefault();
        e.currentTarget.classList.remove("drag-over");
        const id = Number(e.dataTransfer.getData("text/plain")) || dragId;
        if (id) moveTask(id, key);
      },
    });
    col.append(el("div", { class: "colhead" },
      el("span", { class: "swatch", style: "background:" + ST[key] }),
      label,
      el("span", { class: "count" }, String(total) + plus)));
    const cards = el("div", { class: "cards" });
    if (!list.length) cards.append(el("div", { class: "empty-col" }, key === "done" ? "Nothing done yet" : "No tasks"));
    for (const t of list) cards.append(card(t));
    if (truncated) cards.append(el("div", { class: "more-note" }, "+" + (total - 50) + plus + " more"));
    col.append(cards);
    board.append(col);
  }
  applyFlash();
}

// applyFlash gives any card touched by a recent live event a single, short
// "updated" highlight so live moves are noticed without motion spam. Reduced
// motion suppresses it. The flashIds set is populated in onEvent and consumed
// here on the next render; the class auto-clears so re-renders don't re-trigger.
let flashIds = new Set();
function applyFlash() {
  if (!flashIds.size) return;
  if (prefersReducedMotion()) { flashIds.clear(); return; }
  for (const id of flashIds) {
    const node = document.querySelector('.card[data-id="' + id + '"]');
    if (!node) continue;
    node.classList.remove("is-updated");
    void node.offsetWidth; // restart the animation if it was mid-flight
    node.classList.add("is-updated");
    node.addEventListener("animationend", () => node.classList.remove("is-updated"), { once: true });
  }
  flashIds.clear();
}

function boardEmpty() {
  const w = el("div", { class: "board-empty" });
  if (!projects.length) {
    w.append(el("h3", {}, "No projects yet"),
      el("p", {}, "Create a project to start tracking work."),
      el("button", { class: "save", onclick: openNewProject }, "Create a project"));
  } else {
    w.append(el("h3", {}, selected.size > 0 ? "No tasks in selected projects" : "No tasks yet"),
      el("p", {}, "Add a task and your agents can pick it up."),
      el("button", { class: "save", onclick: openNew }, "+ New task"));
  }
  return w;
}

// ---------- features view ----------

function setFeaturesMode(on) {
  if (on === featuresMode) return;
  featuresMode = on;
  lsSet(FEATURES_KEY, on ? "1" : "0");
  showMode();
  loadBoard().catch(reportBoardError);
}

function showMode() {
  $("modeBoards").setAttribute("aria-pressed", String(!featuresMode));
  $("modeFeatures").setAttribute("aria-pressed", String(featuresMode));
}

// pieceState tells where a piece stands. A task waiting for an open one counts as
// waiting even when someone also marked it blocked: that is what to look at first.
function pieceState(p, byId) {
  if (p.status === "done") return { key: "done", text: "✓ Done" };
  const open = (p.waits_for || []).filter((id) => (byId.get(id) || {}).status !== "done");
  if (open.length) return { key: "waiting", text: "waits for " + open.map((id) => "#" + id).join(", ") };
  if (p.status === "doing") return { key: "doing", text: "In progress" };
  if (p.status === "blocked") return { key: "blocked", text: "⏸ Blocked" };
  return { key: "ready", text: "○ Can start" };
}
const PIECE_ORDER = ["doing", "ready", "blocked", "waiting", "done"];

function pieceRow(p, state) {
  return el("li", {}, el("button", { class: "piece", onclick: () => openTask(p.id) },
    el("span", { class: "cid" }, "#" + p.id),
    el("span", { class: "piece-title", title: p.title }, p.title),
    el("span", { class: "ptag" }, p.project + (p.archived && p.status !== "done" ? " (archived)" : "")),
    el("span", { class: "piece-state ps-" + state.key }, state.text)));
}

// finishedPieces folds a feature's done pieces into one line.
function finishedPieces(id, rows) {
  const d = el("details", { class: "finished" }, el("summary", {}, "✓ " + rows.length + " finished"),
    el("ul", {}, ...rows.map((r) => pieceRow(r.p, r.s))));
  d.open = openFeatures.has("done:" + id);
  d.ontoggle = (e) => { e.stopPropagation(); if (d.open) openFeatures.add("done:" + id); else openFeatures.delete("done:" + id); };
  return d;
}

function featureCard(f) {
  const byId = new Map(f.pieces.map((p) => [p.id, p]));
  const rows = f.pieces.map((p) => ({ p, s: pieceState(p, byId) }))
    .sort((a, b) => PIECE_ORDER.indexOf(a.s.key) - PIECE_ORDER.indexOf(b.s.key) || a.p.priority - b.p.priority || a.p.id - b.p.id);
  const of = (key) => rows.filter((r) => r.s.key === key).map((r) => r.p.id);
  const done = of("done").length, total = rows.length;
  const ids = (list) => list.slice(0, 4).map((id) => "#" + id).join(", ") + (list.length > 4 ? " +" + (list.length - 4) : "");
  const next = [];
  if (f.status === "done") next.push("Finished");
  else if (!total) next.push("No pieces linked yet");
  else if (done === total) next.push("All pieces done: check the main task");
  for (const [key, word] of [["doing", "In progress"], ["ready", "Can start"], ["blocked", "Blocked"]]) {
    if (of(key).length) next.push(word + ": " + ids(of(key)));
  }
  const d = el("details", { class: "feature", "data-id": String(f.id) },
    el("summary", {},
      el("div", { class: "feature-head" },
        el("span", { class: "feature-title" }, f.title),
        el("span", { class: "feature-count" }, done + " of " + total + " done")),
      el("div", { class: "feature-bar", "aria-hidden": "true" }, el("span", { style: "width:" + (total ? Math.round(100 * done / total) : 0) + "%" })),
      el("div", { class: "feature-next" }, next.join(" · "))),
    el("ul", {}, ...rows.filter((r) => r.s.key !== "done").map((r) => pieceRow(r.p, r.s)),
      done ? el("li", {}, finishedPieces(f.id, rows.filter((r) => r.s.key === "done"))) : null,
      el("li", {}, el("button", { class: "piece", onclick: () => openTask(f.id) }, "Open the main task #" + f.id + " · " + f.project))));
  d.open = openFeatures.has(f.id);
  d.ontoggle = () => { if (d.open) openFeatures.add(f.id); else openFeatures.delete(f.id); };
  return d;
}

// renderFeatures draws the features in scope. Search, label and the filter panel
// act through `tasks`, the filtered board load: a feature shows when a task of
// it matched.
function renderFeatures(board) {
  const top = board.scrollTop;
  const filtered = !!(filterQ || filterLabel || filterReady || filterBlocked || filterStale || filterMine || filterMetaKey);
  const list = features.filter((f) => !filtered || tasks.has(f.id) || f.pieces.some((p) => tasks.has(p.id)))
    .sort((a, b) => (a.status === "done") - (b.status === "done")); // finished last; the server sorted the rest
  const used = new Set(features.flatMap((f) => [f.id, ...f.pieces.map((p) => p.id)]));
  const alone = [...tasks.values()].filter((t) => t.status !== "done" && !used.has(t.id)).length;
  board.replaceChildren(...list.map(featureCard));
  if (!list.length) {
    board.append(el("div", { class: "board-empty" },
      el("h3", {}, filtered ? "No feature matches" : "No features here yet"),
      el("p", {}, filtered ? "Clear the search or filters to see them all."
        : "Give a task the label “feature” and link the tasks it waits for.")));
  }
  if (alone) board.append(el("div", { class: "features-note" },
    alone + (alone === 1 ? " open task is" : " open tasks are") + " not part of a feature" + (filtered ? " (of those matching)" : "") + ". See Boards."));
  board.scrollTop = top;
}

function card(t) {
  const c = el("div", {
    class: "card", role: "button", tabindex: "0", draggable: "true", "data-id": String(t.id),
    style: "--prio:" + prio(t.priority).color,
    "aria-label": "#" + t.id + " " + t.title + " — " + t.status + ". Press Enter to open, or [ and ] to change status.",
    onclick: () => openTask(t.id),
    onkeydown: (e) => onCardKey(e, t),
    ondragstart: (e) => {
      dragId = t.id;
      e.dataTransfer.setData("text/plain", String(t.id));
      e.dataTransfer.effectAllowed = "move";
      e.currentTarget.classList.add("dragging");
    },
    ondragend: (e) => {
      dragId = null;
      e.currentTarget.classList.remove("dragging");
      document.querySelectorAll(".col.drag-over").forEach((x) => x.classList.remove("drag-over"));
    },
  });
  // ROW 1 (head): #id · priority rank (all levels) · status pill.
  const pr = prio(t.priority);
  const crow = el("div", { class: "crow" },
    el("span", { class: "cid" }, "#" + t.id),
    el("span", { class: "chip-prio p" + pr.rank, title: "Priority: " + pr.word }, pr.token),
    el("span", { class: "status-pill st-" + t.status }, ST_LABEL[t.status] || t.status));
  c.append(crow);

  // ROW 2 (title).
  c.append(el("div", { class: "ctitle" }, t.title));

  // ROW 3a (meta primary): assignee · project.
  const foot = el("div", { class: "cfoot" });
  const who = el("span", { class: "who" + (t.assignee ? "" : " unassigned") });
  if (t.assignee) who.append(el("span", { class: "avatar" }, initials(t.assignee)), el("span", { class: "name" }, t.assignee));
  else who.append("Unassigned");
  foot.append(who);
  if (selected.size !== 1) foot.append(el("span", { class: "ptag" }, t.project));
  c.append(foot);

  // ROW 3b (reserved trouble sub-row): blocked / ready / stale, BEFORE labels so
  // critical signals never sink beneath decorative chips. Collapses when empty.
  const trouble = el("div", { class: "ctrouble" });
  if (t.nopen > 0) trouble.append(el("span", { class: "tag-blocked", title: t.nopen + " open prerequisite(s)" }, "🔒 Blocked " + t.nopen));
  else if (t.nprereq > 0) trouble.append(el("span", { class: "tag-ready" }, "✓ Ready"));
  if (t.status === "doing" && t.assignee && Date.now() - Date.parse(t.updated_at) > STALE_MS)
    trouble.append(el("span", { class: "tag-stale", title: "no activity for " + STALE_MINUTES + "+ min" }, "⏳ Stale"));
  c.append(trouble);

  // ROW 3c (tags): label chips · comment count.
  const tags = el("div", { class: "ctags" });
  const labels = t.labels || [];
  for (const l of labels.slice(0, 3)) {
    const filter = (e) => { e.stopPropagation(); setLabelFilter(l); }; // the card must not open too
    tags.append(el("span", {
      class: "tag-label", role: "button", tabindex: "0", title: "Filter by " + l,
      onclick: filter, onkeydown: onActivate(filter),
    }, l));
  }
  if (labels.length > 3) tags.append(el("span", { class: "tag-label" }, "+" + (labels.length - 3)));
  if (t.nc > 0) tags.append(el("span", { class: "cc" }, "💬 " + t.nc));
  c.append(tags);
  return c;
}

function initials(name) { const m = (name || "").replace(/[^a-zA-Z0-9]/g, ""); return (m.slice(0, 2) || "?").toUpperCase(); }

function onCardKey(e, t) {
  if (e.target !== e.currentTarget) return; // keys on a nested control (label chip) are not card keys
  if (e.key === "[" || e.key === "]") {           // keyboard equivalent of drag between columns
    e.preventDefault();
    const order = COLS.map((c) => c[0]);
    let i = order.indexOf(t.status) + (e.key === "]" ? 1 : -1);
    i = Math.max(0, Math.min(order.length - 1, i));
    moveTask(t.id, order[i]);
    return;
  }
  onActivate(() => openTask(t.id))(e);
}

// moveTask optimistically moves a card to a new status, then persists it.
// The SSE echo re-reconciles; on failure we revert.
function moveTask(id, status) {
  const t = tasks.get(id);
  if (!t || t.status === status) return;
  const prev = t.status;
  t.status = status;
  renderBoard();
  const moved = document.querySelector('.card[data-id="' + id + '"]');
  if (moved) moved.focus();
  api("PATCH", "/api/tasks/" + id, { status }).catch((e) => {
    alert(e.message);
    const tt = tasks.get(id);
    if (tt) { tt.status = prev; renderBoard(); }
  });
}

// ---------- project switching ----------

// goProject navigates to a project's category board and selects ONLY that project.
// applyView() clears `selected` on a view change, so we stash the slug in the
// module-scoped `pendingProject` and have applyView() re-select it after clearing.
// If we're already in the target category view, switch the selection in place.
async function goProject(p) {
  const targetHash = p.category ? "#/cat/" + encodeURIComponent(p.category) : "#/all";
  const sameView = (p.category && view === "category" && activeCategory === p.category) ||
                   (!p.category && view === "all");
  if (sameView) {
    selected = new Set([p.slug]);
    setBreadcrumb();
    renderRail();
    await reloadView();
    return;
  }
  pendingProject = p.slug;
  navigate(targetHash);
}

// toggleProject toggles a single project in/out of `selected` within the current
// view (kept for any residual callers; the rail uses goProject for single-select).
async function toggleProject(slug) {
  if (slug === "") {
    selected.clear();            // "All" clears selection
  } else if (selected.has(slug)) {
    selected.delete(slug);       // clicking an active row deselects it
  } else {
    selected.add(slug);          // clicking an inactive row adds it
  }
  setBreadcrumb();
  renderRail();
  await reloadView();
}

// dropSelectedProject takes an archived or deleted project out of the selection.
// If it was selected the scope widens, so the title, rail, stream, feed and board
// follow. The Manage modal's archive/delete and the live project.archived/deleted
// events all go through here. The stream reopens first: unlike a view load (see
// reloadView), the live cursor is already current.
function dropSelectedProject(slug) {
  if (!selected.delete(slug)) return;
  setBreadcrumb();
  renderRail();
  connect();
  resync().catch(reconcileFailed);
}

// ---------- view routing (hash) ----------
//
// #/            → overview (category home, the landing view)
// #/all         → cross-category board (the original board behavior)
// #/cat/<slug>  → a single category's board (drill-down)
//
// Navigation goes through the URL hash so views are linkable and the browser's
// back button works; route() is the single place that maps a hash to view state.

function navigate(hash) {
  if (location.hash === hash) route(); // same hash → no hashchange fires; route directly
  else location.hash = hash;
}

async function route() {
  const h = location.hash || "#/";
  let next = "overview", cat = "";
  if (h === "#/all") next = "all";
  else if (h.startsWith("#/cat/")) {
    // A hand-edited link can hold a malformed %-escape; fall back to the overview
    // instead of throwing before applyView (which would leave no board and no stream).
    try { next = "category"; cat = decodeURIComponent(h.slice("#/cat/".length)); }
    catch (e) { next = "overview"; cat = ""; showToast("Unknown category link: " + h); }
  }
  await applyView(next, cat);
}

async function applyView(next, cat) {
  view = next;
  activeCategory = cat;
  selected.clear(); // a view change resets the within-view project selection
  // goProject() stashes a slug here so a rail project-click lands on the project's
  // category board with that project pre-selected (applyView always clears first).
  if (pendingProject) { selected.add(pendingProject); pendingProject = ""; }
  document.body.classList.toggle("view-overview", view === "overview");
  setBreadcrumb();
  renderRail(); // keep the rail's active highlight in sync in every view
  await reloadView();
}

// reloadView reloads the current view from REST (resync: feed first, so the
// stream cursor covers anything committed while the board is read) and then
// reopens the stream with the new scope. Every view or selection change reloads
// through here. A failure is toasted: connect() immediately replaces the header
// status, so a status message alone would never be seen.
async function reloadView() {
  try { await resync(); } catch (e) { showToast("Couldn't load the view: " + e.message); }
  connect();
}

// setBreadcrumb fills the lean top-bar TITLE (#breadcrumb) with the current scope
// name. Navigation lives in the rail now, so this is just the scope label:
// "Overview" / "All tasks" / a category name / the single selected project's name.
function setBreadcrumb() {
  const bc = $("breadcrumb");
  if (!bc) return;
  let title = "Overview";
  if (selected.size === 1) {
    const slug = [...selected][0];
    const p = projects.find((x) => x.slug === slug);
    title = (p && p.name) || slug;
  } else if (view === "category" && activeCategory) {
    const c = categories.find((x) => x.slug === activeCategory);
    title = (c && c.name) || activeCategory;
  } else if (view === "all") {
    title = "All tasks";
  }
  bc.textContent = title;
}

// ---------- overview (category home) ----------

async function loadOverview() {
  // projects feed the All card and every rail count, so refresh them with the categories.
  [categories, projects] = await Promise.all([api("GET", "/api/categories"), api("GET", "/api/projects")]);
  renderOverview();
  setBreadcrumb(); // category names are now known
  renderRail();    // category names + counts are now known
}

function renderOverview() {
  const root = $("overview");
  if (!root) return;
  root.replaceChildren();
  const grid = el("div", { class: "cat-grid" });
  // An "All" card opens the cross-category board.
  grid.append(allCard());
  for (const c of categories) grid.append(catCard(c));
  grid.append(newCatCard());
  root.append(grid);
}

// newCatCard is the dashed add-card in the overview grid that opens the
// create-category modal.
function newCatCard() {
  const card = el("div", {
    class: "cat-card cat-card-add", role: "button", tabindex: "0",
    onclick: openNewCategory, onkeydown: onActivate(openNewCategory),
  });
  card.append(el("div", { class: "cat-name" }, "＋ New category"));
  return card;
}

function allCard() {
  const total = projects.reduce((n, p) => n + openCount(p.counts), 0);
  const go = () => navigate("#/all");
  const card = el("div", { class: "cat-card cat-card-all", role: "link", tabindex: "0", onclick: go, onkeydown: onActivate(go) });
  card.append(el("div", { class: "cat-name" }, "All"));
  card.append(el("div", { class: "cat-sub" }, total + " open across all categories"));
  return card;
}

function catCard(c) {
  const slug = c.slug;
  const go = () => navigate("#/cat/" + encodeURIComponent(slug));
  const card = el("div", { class: "cat-card", role: "link", tabindex: "0", onclick: go, onkeydown: onActivate(go) });
  card.append(el("div", { class: "cat-name" }, c.name || slug));
  const counts = c.counts || {};
  const chips = el("div", { class: "count-chips" });
  for (const [key, label] of COLS) {
    chips.append(el("span", { class: "count-chip", title: label },
      el("span", { class: "swatch", style: "background:" + ST[key] }),
      String(counts[key] || 0)));
  }
  card.append(chips);
  const agents = (c.active_agents || []);
  const row = el("div", { class: "active-agents" });
  if (agents.length === 0) {
    row.append(el("span", { class: "no-agents" }, "no active agents"));
  } else {
    for (const a of agents.slice(0, 6)) {
      row.append(el("span", { class: "avatar active-agent-avatar", title: a }, initials(a)));
    }
    if (agents.length > 6) row.append(el("span", { class: "more-agents" }, "+" + (agents.length - 6)));
  }
  card.append(row);
  return card;
}

// ---------- label filter ----------

// reportBoardError surfaces a failed filter/search reload: the filter UI already
// shows the new state, so a silent failure would leave it over the old board.
function reportBoardError(e) { showToast("Couldn't load the board: " + e.message); }

function setLabelFilter(l) {
  filterLabel = l;
  const chip = $("labelFilterChip");
  chip.replaceChildren(
    document.createTextNode(l),
    el("button", { class: "label-filter-x", "aria-label": "Clear label filter", onclick: clearLabelFilter }, "✕"));
  chip.classList.remove("hidden");
  loadBoard().catch(reportBoardError);
}

function clearLabelFilter() {
  filterLabel = "";
  const chip = $("labelFilterChip");
  chip.replaceChildren();
  chip.classList.add("hidden");
  loadBoard().catch(reportBoardError);
}

// ---------- board filters ----------
//
// The Filter button opens a popover panel of server-side board filters (Ready /
// Blocked / Stale toggles + Assignee + Meta key). They compose with the existing
// project/category scope, search, and label filter because loadBoard() folds them
// all into the ?-query — so they survive SSE-driven reloads automatically.

let filterMineTimer = null; // debounce for the assignee box (NOT searchTimer)
let filterMetaTimer = null; // debounce for the meta-key box (separate so the boxes don't cancel each other)
let filterOutsideClickWired = false;

function activeFilterCount() {
  let n = 0;
  if (filterReady) n++;
  if (filterBlocked) n++;
  if (filterStale) n++;
  if (filterMine) n++;
  if (filterMetaKey) n++;
  return n;
}

function filterCheck(labelText, checked, onToggle) {
  const box = el("input", { type: "checkbox", onchange: (e) => onToggle(e.target.checked) });
  if (checked) box.checked = true;
  return el("label", { class: "filter-check" }, box, el("span", {}, labelText));
}

function renderFilterPanel() {
  const panel = $("filterPanel");
  panel.replaceChildren();

  const flags = el("div", { class: "filter-section" },
    filterCheck("Ready", filterReady, (v) => { filterReady = v; applyFilters(); }),
    filterCheck("Blocked", filterBlocked, (v) => { filterBlocked = v; applyFilters(); }),
    filterCheck("Stale", filterStale, (v) => { filterStale = v; applyFilters(); }));
  panel.append(flags);

  const mineBox = el("input", { class: "field", value: filterMine, placeholder: "assignee", "aria-label": "Filter by assignee" });
  mineBox.oninput = () => {
    clearTimeout(filterMineTimer);
    filterMineTimer = setTimeout(() => { filterMine = mineBox.value.trim(); applyFilters(); }, 250);
  };
  const mineBtn = el("button", { class: "iconbtn filter-mine-btn", title: "Show tasks assigned to me", onclick: () => { clearTimeout(filterMineTimer); filterMine = "human"; mineBox.value = "human"; applyFilters(); } }, "Mine");
  const metaBox = el("input", { class: "field", value: filterMetaKey, placeholder: "meta key", "aria-label": "Filter by meta key" });
  metaBox.oninput = () => {
    clearTimeout(filterMetaTimer);
    filterMetaTimer = setTimeout(() => { filterMetaKey = metaBox.value.trim(); applyFilters(); }, 250);
  };
  panel.append(el("div", { class: "filter-section" },
    el("label", { class: "lbl" }, el("span", {}, "Assignee"), el("div", { class: "filter-mine-row" }, mineBox, mineBtn)),
    el("label", { class: "lbl" }, el("span", {}, "Meta key"), metaBox)));

  panel.append(el("div", { class: "filter-foot" },
    el("button", { class: "iconbtn ghost filter-clear", onclick: clearFilters }, "Clear all")));
}

// applyFilters persists the panel's current state to the board without closing the
// panel (so several toggles can be flipped in a row). renderFilterBadge keeps the
// button's count chip in sync.
function applyFilters() {
  renderFilterBadge();
  loadBoard().catch(reportBoardError);
}

function clearFilters() {
  // A pending debounced box edit would otherwise fire after the clear and re-apply its old value.
  clearTimeout(filterMineTimer);
  clearTimeout(filterMetaTimer);
  filterReady = false;
  filterBlocked = false;
  filterStale = false;
  filterMine = "";
  filterMetaKey = "";
  renderFilterPanel();
  renderFilterBadge();
  loadBoard().catch(reportBoardError);
}

function renderFilterBadge() {
  const btn = $("filterBtn");
  if (!btn) return;
  const n = activeFilterCount();
  let chip = btn.querySelector(".filter-count");
  if (n > 0) {
    if (!chip) { chip = el("span", { class: "filter-count" }); btn.append(chip); }
    chip.textContent = String(n);
    btn.classList.add("has-filters");
    btn.setAttribute("aria-pressed", "true");
  } else {
    if (chip) chip.remove();
    btn.classList.remove("has-filters");
    btn.setAttribute("aria-pressed", "false");
  }
}

function toggleFilterPanel() {
  const panel = $("filterPanel");
  const btn = $("filterBtn");
  const willOpen = panel.classList.contains("hidden");
  panel.classList.toggle("hidden", !willOpen);
  btn.setAttribute("aria-expanded", String(willOpen));
  if (willOpen) {
    renderFilterPanel();
    const first = panel.querySelector("input, button");
    if (first) first.focus();
  }
  // Register the outside-click closer once, lazily (on first open).
  if (willOpen && !filterOutsideClickWired) {
    filterOutsideClickWired = true;
    document.addEventListener("click", (e) => {
      const p = $("filterPanel");
      if (p.classList.contains("hidden")) return;
      if (e.target.closest(".filter-wrap")) return; // click inside the wrap (button or panel)
      closeFilterPanel();
    });
  }
}

function closeFilterPanel() {
  const panel = $("filterPanel");
  if (panel.classList.contains("hidden")) return;
  panel.classList.add("hidden");
  $("filterBtn").setAttribute("aria-expanded", "false");
}

function slugify(s) {
  return s.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
}

// ---------- modal infra ----------

function openModal() {
  lastFocus = document.activeElement;
  $("modal").classList.remove("hidden");
}

function closeModal() {
  $("modal").classList.add("hidden");
  openTaskId = null;
  if (lastFocus && lastFocus.focus) try { lastFocus.focus(); } catch (e) { /* ignore */ }
}

function trapFocus(e) {
  if (e.key !== "Tab" || $("modal").classList.contains("hidden")) return;
  const f = $("sheet").querySelectorAll('a[href],button,select,textarea,input,[tabindex]:not([tabindex="-1"])');
  const list = Array.from(f).filter((x) => !x.disabled && x.offsetParent !== null);
  if (!list.length) return;
  const first = list[0], last = list[list.length - 1];
  if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
}

function autoGrow(ta) { ta.style.height = "auto"; ta.style.height = ta.scrollHeight + "px"; }
function growTitle() { const ta = $("sheet").querySelector(".mtitle"); if (ta) autoGrow(ta); }

// ---------- detail modal ----------

async function openTask(id) {
  openTaskId = id;
  try {
    const t = await api("GET", "/api/tasks/" + id);
    renderModal(t);
    openModal();
    growTitle();
    $("sheet").focus();
  } catch (e) { alert(e.message); openTaskId = null; }
}

// modalDirty reports whether any text field in the sheet holds uncommitted input.
// renderModal stamps each field's defaultValue with what it rendered; the
// self-saving fields re-stamp it when they commit (on change).
function modalDirty() {
  return [...$("sheet").querySelectorAll("input, textarea")].some((x) => x.value !== x.defaultValue);
}

// refreshModal re-renders the open task from server truth. A live event must not
// wipe text the user is still typing, so while the sheet is dirty the refresh is
// deferred until the sheet is clean again (see the sheet input/change listener).
let modalRefreshDeferred = false;
async function refreshModal() {
  if (!openTaskId) return;
  if (modalDirty()) { modalRefreshDeferred = true; return; }
  try {
    const t = await api("GET", "/api/tasks/" + openTaskId);
    if (openTaskId !== t.id) return;
    if (modalDirty()) { modalRefreshDeferred = true; return; } // typing started during the fetch
    const a = document.activeElement;
    const focusLabel = $("sheet").contains(a) && a.getAttribute("aria-label");
    renderModal(t);
    growTitle();
    if (focusLabel) { // keep focus on the same control across the rebuild
      const n = [...$("sheet").querySelectorAll("[aria-label]")].find((x) => x.getAttribute("aria-label") === focusLabel);
      if (n) n.focus();
    }
  } catch (e) { /* ignore */ }
}

function patch(id, body) {
  // On failure (e.g. a hard-block 409), re-render the modal from server truth so
  // the status <select> / fields revert to the real state instead of the rejected value.
  return api("PATCH", "/api/tasks/" + id, body).catch((e) => { alert(e.message); refreshModal(); });
}

// patchMeta sets (or, with value==="", deletes) one meta pair. It uses the raw
// api() rather than patch(): patch()'s alert+refreshModal on success would wipe the
// inline error and the in-progress add inputs. The SSE task.patched echo triggers
// refreshModal anyway, so the section re-renders from server truth on its own.
function patchMeta(id, key, value) { return api("PATCH", "/api/tasks/" + id, { meta: { [key]: value } }); }
function metaErrMsg(e) { return e.message === "validation" ? "meta key must be 1-50 chars of a-z 0-9 . _ - and value ≤500 chars" : e.message; }

function label(text, node) { return el("label", { class: "lbl" }, el("span", {}, text), node); }

function prioSelect(value, onchange) {
  const sel = el("select", { onchange, "aria-label": "Priority" });
  for (const p of PRIORITIES) {
    const o = el("option", { value: String(p.rank) }, p.rank + " — " + p.word);
    if (p.rank === value) o.setAttribute("selected", "selected");
    sel.append(o);
  }
  return sel;
}

function renderModal(t) {
  $("modal").setAttribute("aria-label", "Task #" + t.id + ": " + t.title);
  const s = $("sheet");
  s.replaceChildren();
  modalRefreshDeferred = false;
  s.append(el("button", { class: "x", onclick: closeModal, "aria-label": "Close" }, "✕"));
  s.append(el("div", { class: "mhead" }, "#" + t.id + " · " + t.project + "-" + t.ref + " · created " + fmtDate(t.created_at)));

  const title = el("textarea", { class: "mtitle", rows: "1", "aria-label": "Task title", spellcheck: "false" });
  title.value = t.title;
  title.oninput = () => autoGrow(title);
  title.onchange = () => { if (title.value.trim()) { title.defaultValue = title.value; patch(t.id, { title: title.value.trim() }); } };
  s.append(title);

  const status = el("select", { "aria-label": "Status", onchange: (e) => patch(t.id, { status: e.target.value }) });
  for (const [k, l] of COLS) {
    const o = el("option", { value: k }, l);
    if (k === t.status) o.setAttribute("selected", "selected");
    status.append(o);
  }
  const asg = el("input", { class: "field", value: t.assignee || "", placeholder: "unassigned", "aria-label": "Assignee" });
  asg.onchange = () => { asg.defaultValue = asg.value; patch(t.id, { assignee: asg.value.trim() }); };
  const pri = prioSelect(t.priority, (e) => patch(t.id, { priority: Number(e.target.value) }));
  s.append(el("div", { class: "mrow" }, label("Status", status), label("Assignee", asg), label("Priority", pri)));

  const body = el("textarea", { class: "mbody", placeholder: "Add a description…", "aria-label": "Description" });
  body.value = t.body || "";
  body.onchange = () => { body.defaultValue = body.value; patch(t.id, { body: body.value }); };
  s.append(el("label", { class: "lbl" }, el("span", {}, "Description"), body));

  s.append(...renderTaskDeps(t), ...renderTaskLabels(t), ...renderTaskMeta(t), ...renderTaskComments(t));

  s.append(el("h3", {}, "History"));
  const hl = el("ul", { class: "hist" });
  for (const ev of t.events || []) hl.append(el("li", {}, el("span", { class: "t" }, fmtTime(ev.created_at)), el("span", {}, describeText(ev))));
  s.append(hl);

  s.append(renderTaskActions(t));
  // Baseline for modalDirty(): el() sets .value, which leaves defaultValue empty.
  for (const x of s.querySelectorAll("input, textarea")) x.defaultValue = x.value;
}

// The task modal's sections. Each takes the task and returns its nodes (heading
// first); renderModal appends them in order.

// depRef is a dependency's project-ref link; activating it opens that task.
function depRef(dep) {
  const open = (e) => { e.stopPropagation(); openTask(dep.id); };
  return el("span", { class: "dep-ref", role: "link", tabindex: "0", onclick: open, onkeydown: onActivate(open) }, "#" + dep.id + " " + dep.project);
}

// isConfidential mirrors confidentialPath in store.go.
function isConfidential(p) {
  return ("/" + (p.vault_path || "").toLowerCase() + "/").includes("/confidential/");
}

function renderTaskDeps(t) {
  openLinks = new Set([...(t.depends_on || []), ...(t.blocks || [])].map((d) => d.id));
  const depsSection = el("div", { class: "deps-section" });

  // "Depends on" chips
  const depsPrereqDiv = el("div", { class: "deps-prereq" });
  const prereqs = t.depends_on || [];
  if (prereqs.length) {
    prereqs.forEach((dep) => {
      const chip = el("div", { class: "dep-chip" + (dep.status !== "done" ? " dep-open" : " dep-done") });
      chip.append(el("span", { class: "dep-dot", style: "background:" + (ST[dep.status] || ST.todo) }));
      chip.append(depRef(dep));
      chip.append(el("span", { class: "dep-title" }, dep.title));
      chip.append(el("span", { class: "dep-status" }, dep.status));
      const rmBtn = el("button", { class: "dep-rm", "aria-label": "Remove prerequisite", title: "Remove" }, "✕");
      rmBtn.onclick = async () => {
        rmBtn.disabled = true;
        try {
          await api("DELETE", "/api/tasks/" + t.id + "/deps/" + dep.id);
        } catch (e) {
          rmBtn.disabled = false;
          alert(e.message);
        }
      };
      chip.append(rmBtn);
      depsPrereqDiv.append(chip);
    });
  } else {
    depsPrereqDiv.append(el("span", { class: "deps-empty" }, "None"));
  }

  // Add prerequisite: words search the open tasks of every project by title, a
  // number finds that task in any project and status. Clicking a match links it;
  // Enter links a number, or the only match.
  const addDepErr = el("div", { class: "ferr" });
  const depHits = el("div", { class: "dep-hits" });
  const depBox = el("input", { class: "field label-add dep-add", autocomplete: "off",
    placeholder: "Add prerequisite: title or number…", "aria-label": "Add prerequisite" });
  let found = []; // the tasks behind the list
  const show = (hits) => {
    found = hits;
    depHits.replaceChildren(...hits.map((c) => el("button", { class: "dep-hit", onclick: () => link(c.id) },
      el("span", { class: "dep-ref" }, "#" + c.id + " " + c.project), " " + c.title, c.status === "done" ? " (done)" : "")));
  };
  const link = async (id) => {
    addDepErr.textContent = "";
    try {
      await api("POST", "/api/tasks/" + t.id + "/deps", { depends_on: id });
      depBox.value = ""; // no input event fires, so run the echo refresh deferred meanwhile
      show([]);
      runDeferredRefresh();
    } catch (e) {
      addDepErr.textContent = e.message === "confidential_link" ? "A confidential project can't be linked to another project."
        : e.message === "not_found" ? "No task #" + id + "." : e.message;
    }
  };
  const search = async () => {
    const q = depBox.value.trim();
    if (!q) { show([]); return; }
    const num = /^#?(\d+)$/.exec(q);
    try {
      const hits = num ? [await api("GET", "/api/tasks/" + num[1])]
        : await api("GET", "/api/tasks?status=todo,doing,blocked&limit=20&q=" + encodeURIComponent(q));
      if (depBox.value.trim() !== q) return; // typed on during the fetch
      const secret = new Set(projects.filter(isConfidential).map((p) => p.slug));
      const ok = (c) => c.id !== t.id && !prereqs.some((d) => d.id === c.id) &&
        (c.project === t.project || !(secret.has(c.project) || secret.has(t.project)));
      show(hits.filter(ok));
      addDepErr.textContent = hits.length === 20 ? "First 20 matches. Type more to narrow them." : found.length ? "" : "No task to link matches.";
    } catch (e) {
      if (depBox.value.trim() !== q) return;
      show([]);
      addDepErr.textContent = e.message === "not_found" ? "No task " + q + "." : e.message;
    }
  };
  depBox.oninput = () => {
    clearTimeout(depTimer);
    found = []; // the list on screen no longer answers what is typed: Enter must not use it
    addDepErr.textContent = "";
    depTimer = setTimeout(search, 200);
  };
  depBox.onkeydown = (e) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    clearTimeout(depTimer);
    const num = /^#?(\d+)$/.exec(depBox.value.trim());
    if (num) link(Number(num[1]));
    else if (found.length === 1) link(found[0].id);
    else if (depBox.value.trim()) search();
  };
  depsPrereqDiv.append(el("div", { class: "dep-add-row" }, depBox, addDepErr), depHits);
  depsSection.append(el("div", { class: "deps-group" },
    el("span", { class: "deps-label" }, "Depends on"),
    depsPrereqDiv));

  // "Blocks" list (read-only)
  const blocks = t.blocks || [];
  if (blocks.length) {
    const blocksDiv = el("div", { class: "deps-blocks" });
    for (const dep of blocks) {
      blocksDiv.append(el("div", { class: "dep-block-row" },
        depRef(dep),
        el("span", { class: "dep-title" }, dep.title),
        el("span", { class: "dep-status" }, "(" + dep.status + ")")));
    }
    depsSection.append(el("div", { class: "deps-group" }, el("span", { class: "deps-label" }, "Blocks"), blocksDiv));
  }
  return [el("h3", {}, "Dependencies"), depsSection];
}

function renderTaskLabels(t) {
  const labelsDiv = el("div", { class: "labels-row" });
  const labelErr = el("div", { class: "ferr" });
  for (const l of t.labels || []) {
    const chip = el("span", { class: "tag-label tag-label-modal" }, l);
    const rmLbl = el("button", { class: "dep-rm", "aria-label": "Remove label " + l, title: "Remove" }, "✕");
    rmLbl.onclick = async () => {
      rmLbl.disabled = true;
      labelErr.textContent = "";
      try {
        await api("DELETE", "/api/tasks/" + t.id + "/labels/" + encodeURIComponent(l));
      } catch (e) {
        rmLbl.disabled = false;
        labelErr.textContent = e.message;
      }
    };
    chip.append(rmLbl);
    labelsDiv.append(chip);
  }
  const labelBox = el("input", { class: "field label-add", placeholder: "Add label…", "aria-label": "Add label" });
  labelBox.onkeydown = async (e) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    const v = labelBox.value.trim();
    if (!v) return;
    labelErr.textContent = "";
    try {
      await api("POST", "/api/tasks/" + t.id + "/labels", { label: v });
      labelBox.value = ""; // no input event fires, so run the echo refresh deferred meanwhile
      runDeferredRefresh();
    } catch (err) {
      labelErr.textContent = err.message === "validation" ? "labels are 1-50 chars of a-z 0-9 . _ -" : err.message;
    }
  };
  labelsDiv.append(labelBox);
  return [el("h3", {}, "Labels"), labelsDiv, labelErr];
}

// renderTaskMeta lists the editable key=value pairs (it mirrors renderTaskLabels).
function renderTaskMeta(t) {
  const metaWrap = el("div", { class: "meta-section" });
  const metaErr = el("div", { class: "ferr" });
  const tMeta = t.meta || {};
  for (const k of Object.keys(tMeta).sort()) {
    const row = el("div", { class: "meta-row" },
      el("span", { class: "meta-key" }, k),
      el("span", { class: "meta-val" }, tMeta[k]));
    const rm = el("button", { class: "dep-rm", "aria-label": "Remove meta " + k, title: "Remove" }, "✕");
    rm.onclick = async () => {
      rm.disabled = true;
      metaErr.textContent = "";
      try {
        await patchMeta(t.id, k, ""); // empty value deletes the pair
      } catch (e) {
        rm.disabled = false;
        metaErr.textContent = metaErrMsg(e);
      }
    };
    row.append(rm);
    metaWrap.append(row);
  }
  const keyBox = el("input", { class: "field meta-key-add", placeholder: "key", "aria-label": "Meta key" });
  const valBox = el("input", { class: "field meta-val-add", placeholder: "value", "aria-label": "Meta value" });
  const addMeta = async () => {
    const k = keyBox.value.trim();
    const v = valBox.value.trim();
    if (!k || !v) return;
    metaErr.textContent = "";
    try {
      await patchMeta(t.id, k, v);
      keyBox.value = "";
      valBox.value = "";
      keyBox.focus();
      runDeferredRefresh(); // the SSE echo arrived while the boxes still held text
    } catch (e) {
      metaErr.textContent = metaErrMsg(e);
    }
  };
  const onMetaKey = (e) => { if (e.key === "Enter") { e.preventDefault(); addMeta(); } };
  keyBox.onkeydown = onMetaKey;
  valBox.onkeydown = onMetaKey;
  metaWrap.append(el("div", { class: "meta-add-row" }, keyBox, valBox,
    el("button", { class: "btn-primary meta-add-btn", onclick: addMeta }, "Add")));
  return [el("h3", {}, "Meta"), metaWrap, metaErr];
}

function renderTaskComments(t) {
  const comments = t.comments || [];
  const cl = el("div", { class: "comments" });
  if (!comments.length) cl.append(el("div", { class: "feed-empty" }, "No comments yet"));
  for (const cm of comments) {
    const delCm = armButton(el("button", { class: "btn-del-cm", "aria-label": "Delete comment" }, "×"),
      () => api("DELETE", "/api/tasks/" + t.id + "/comments/" + cm.id),
      (e) => alert(e.message));
    cl.append(el("div", { class: "cm" },
      el("div", { class: "cm-head" }, el("b", {}, cm.author), el("span", { class: "t" }, fmtTime(cm.created_at)), delCm),
      el("div", { class: "cbody" }, cm.body)));
  }

  const cbox = el("input", { class: "field cbox", placeholder: "Add a comment…", "aria-label": "Add a comment" });
  const submit = () => {
    const v = cbox.value.trim();
    if (!v) return;
    cbox.value = "";
    api("POST", "/api/tasks/" + t.id + "/comments", { body: v }).catch((err) => alert(err.message));
  };
  cbox.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); submit(); } };
  return [el("h3", {}, "Comments" + (comments.length ? " (" + comments.length + ")" : "")), cl,
    el("div", { class: "cm-row" }, cbox, el("button", { class: "btn-primary", onclick: submit }, "Send"))];
}

// renderTaskActions is the Release + Delete row at the foot of the modal.
function renderTaskActions(t) {
  const delBtn = armButton(el("button", { class: "btn-danger-task" }, "Delete task"),
    async () => { await api("DELETE", "/api/tasks/" + t.id); closeModal(); },
    (e) => alert(e.message));
  // One-click Release: hand the task back to the unclaimed pool (clear assignee,
  // reset to todo). Only shown when there's something to release.
  const relBtn = el("button", { class: "btn-release" }, "Release");
  relBtn.onclick = async () => {
    relBtn.disabled = true;
    try {
      await api("PATCH", "/api/tasks/" + t.id, { assignee: "", status: "todo" });
    } catch (e) {
      relBtn.disabled = false;
      alert(e.message);
    }
  };
  const showRelease = !!t.assignee || t.status !== "todo";
  return el("div", { class: "del-task-row" }, showRelease ? relBtn : null, delBtn);
}

const CONFIRM_MS = 5000; // how long an armed delete button waits for its confirming click

// armButton makes btn a two-step delete: the first click arms it ("Confirm
// delete?", .confirming) for CONFIRM_MS, after which it disarms; a click while
// armed disables it and runs confirm(). If confirm() fails, the button is
// re-enabled and disarmed and onError reports why. The comment, task and project
// deletes all use it. Returns btn.
function armButton(btn, confirm, onError) {
  const idle = btn.textContent;
  let armed = false, timer = null;
  const disarm = () => { armed = false; clearTimeout(timer); btn.textContent = idle; btn.classList.remove("confirming"); };
  btn.onclick = async () => {
    if (!armed) {
      armed = true;
      btn.textContent = "Confirm delete?";
      btn.classList.add("confirming");
      timer = setTimeout(disarm, CONFIRM_MS);
      return;
    }
    clearTimeout(timer); // the label must not revert while the delete is in flight
    btn.disabled = true;
    try {
      await confirm();
    } catch (e) {
      btn.disabled = false;
      disarm();
      onError(e);
    }
  };
  return btn;
}

function openNew() {
  openTaskId = null; // the sheet no longer shows a task: live events must not re-render one over this form
  const s = $("sheet");
  s.replaceChildren();
  s.append(el("button", { class: "x", onclick: closeModal, "aria-label": "Close" }, "✕"));
  s.append(el("div", { class: "mhead" }, "New task"));
  const title = el("input", { class: "mtitle field", placeholder: "Task title", "aria-label": "Task title" });
  const psel = el("select", { "aria-label": "Project" });
  // Offer only the projects this board shows, so the new task lands where the user can see it.
  const pool = projectsInView();
  const defaultProj = selected.size === 1 ? [...selected][0] : (pool[0] ? pool[0].slug : "");
  for (const p of pool) {
    const o = el("option", { value: p.slug }, p.name);
    if (p.slug === defaultProj) o.setAttribute("selected", "selected");
    psel.append(o);
  }
  const pri = prioSelect(2, null);
  const body = el("textarea", { class: "mbody", placeholder: "Description (optional)", "aria-label": "Description" });
  const err = el("div", { class: "ferr" });
  const save = el("button", {
    class: "save", onclick: async () => {
      if (!title.value.trim()) { err.textContent = "enter a title"; title.focus(); return; }
      if (!psel.value) { err.textContent = "create a project first (＋ in the tab bar)"; return; }
      save.disabled = true; // a second click would create a second task (POST is not deduplicated)
      try {
        const t = await api("POST", "/api/tasks", { project: psel.value, title: title.value.trim(), body: body.value, priority: Number(pri.value) });
        closeModal();
        if (selected.size === 1 && t.project !== [...selected][0]) await toggleProject(t.project);
        else { await loadBoard().catch(() => {}); loadProjects().catch(() => {}); }
      } catch (e) { save.disabled = false; err.textContent = e.message; }
    }
  }, "Create task");
  s.append(title, el("div", { class: "mrow" }, label("Project", psel), label("Priority", pri)),
    el("label", { class: "lbl" }, el("span", {}, "Description"), body), err, save);
  openModal();
  title.focus();
}

// openNewCategory mirrors openNewProject (name + auto-derived slug), but POSTs to
// /api/categories. Categories live above the project layer, so there is no scope
// picker here.
function openNewCategory() {
  openTaskId = null; // the sheet no longer shows a task: live events must not re-render one over this form
  const s = $("sheet");
  s.replaceChildren();
  s.append(el("button", { class: "x", onclick: closeModal, "aria-label": "Close" }, "✕"));
  s.append(el("div", { class: "mhead" }, "New category"));
  const name = el("input", { class: "mtitle field", placeholder: "Category name (e.g. Platform)", "aria-label": "Category name" });
  const slug = el("input", { class: "field", placeholder: "slug (auto)", "aria-label": "Slug" });
  const err = el("div", { class: "ferr" });
  let slugEdited = false;
  slug.oninput = () => { slugEdited = true; };
  name.oninput = () => { if (!slugEdited) slug.value = slugify(name.value); };
  const save = el("button", {
    class: "save", onclick: async () => {
      const sv = slugify(slug.value || name.value);
      if (!sv) { err.textContent = "enter a name"; name.focus(); return; }
      save.disabled = true; // a second click would 409 while the first succeeds
      try {
        await api("POST", "/api/categories", { slug: sv, name: name.value.trim() || sv });
        await loadOverview();
        closeModal();
      } catch (e) {
        save.disabled = false;
        err.textContent = e.message === "conflict" ? "a category with slug “" + sv + "” already exists" : e.message;
      }
    }
  }, "Create category");
  s.append(name, el("div", { class: "mrow" }, label("Slug", slug)), err, save);
  openModal();
  name.focus();
}

async function openNewProject() {
  // The category picker needs the category list; on the board views (where the
  // overview hasn't loaded) fetch it lazily so the <select> can be populated.
  if (!categories.length) {
    try { categories = await api("GET", "/api/categories"); } catch (e) { /* fall back to a single "general" option below */ }
  }
  openTaskId = null; // the sheet no longer shows a task: live events must not re-render one over this form
  const s = $("sheet");
  s.replaceChildren();
  s.append(el("button", { class: "x", onclick: closeModal, "aria-label": "Close" }, "✕"));
  s.append(el("div", { class: "mhead" }, "New project"));
  const name = el("input", { class: "mtitle field", placeholder: "Project name (e.g. Web App)", "aria-label": "Project name" });
  const slug = el("input", { class: "field", placeholder: "slug (auto)", "aria-label": "Slug" });

  // Default the picker to the current view's category, else "general" (falling back
  // to the first known category when "general" is absent).
  const slugs = categories.map((c) => c.slug);
  let defaultCat = (view === "category" && activeCategory) ? activeCategory : "general";
  if (!slugs.includes(defaultCat)) defaultCat = slugs[0] || "general";
  const csel = el("select", { "aria-label": "Category" });
  if (!categories.length) {
    csel.append(el("option", { value: "general" }, "general"));
  } else {
    for (const c of categories) {
      const o = el("option", { value: c.slug }, c.name || c.slug);
      if (c.slug === defaultCat) o.setAttribute("selected", "selected");
      csel.append(o);
    }
  }

  const err = el("div", { class: "ferr" });
  let slugEdited = false;
  slug.oninput = () => { slugEdited = true; };
  name.oninput = () => { if (!slugEdited) slug.value = slugify(name.value); };
  const save = el("button", {
    class: "save", onclick: async () => {
      const sv = slugify(slug.value || name.value);
      if (!sv) { err.textContent = "enter a name"; name.focus(); return; }
      save.disabled = true; // a second click would 409 while the first succeeds
      try {
        const p = await api("POST", "/api/projects", { slug: sv, name: name.value.trim() || sv, category: csel.value });
        await loadProjects();
        closeModal();
        toggleProject(p.slug);
      } catch (e) {
        save.disabled = false;
        err.textContent = e.message === "conflict" ? "a project with slug “" + sv + "” already exists" : e.message;
      }
    }
  }, "Create project");
  s.append(name, el("div", { class: "mrow" }, label("Slug", slug), label("Category", csel)), err, save);
  openModal();
  name.focus();
}

// ---------- manage categories + projects modal ----------

async function openManage() {
  openTaskId = null; // the sheet no longer shows a task: live events must not re-render one over this form
  const s = $("sheet");
  s.replaceChildren();
  s.append(el("button", { class: "x", onclick: closeModal, "aria-label": "Close" }, "✕"));
  s.append(el("div", { class: "mhead" }, "Manage"));
  const err = el("div", { class: "ferr" });
  s.append(err);

  s.append(el("h3", {}, "Categories"));
  const catList = el("ul", { class: "cat-manage-list", "aria-label": "Categories" });
  s.append(catList);

  s.append(el("h3", {}, "Projects"));
  const list = el("ul", { class: "proj-list", "aria-label": "Projects" });
  s.append(list);

  openModal();
  s.focus();

  await renderManageCategories(catList, err);
  await renderManageList(list, err);
}

// Back-compat alias in case anything still references the old name.
const openManageProjects = openManage;

// renderManageCategories models renderManageList: it lists every category (incl.
// archived) with an Archive/Unarchive toggle. There is no category-delete API, so
// no delete control is offered here.
async function renderManageCategories(list, err) {
  list.replaceChildren();
  let cats;
  try {
    cats = await api("GET", "/api/categories?archived=true");
  } catch (e) {
    err.textContent = e.message;
    return;
  }
  if (!cats.length) {
    list.append(el("li", { class: "feed-empty" }, "No categories yet"));
    return;
  }
  for (const c of cats) {
    const isArchived = !!c.archived_at;
    const row = el("li", { class: "cat-row" + (isArchived ? " archived" : "") });

    const nameSpan = el("span", { class: "cat-row-name" }, c.name || c.slug);
    const slugSpan = el("span", { class: "cat-row-slug" }, c.slug);
    const countSpan = el("span", { class: "cat-row-count" }, openCount(c.counts) + " open");

    const archBtn = el("button", {
      class: "btn-archive" + (isArchived ? " unarchive" : ""),
      onclick: async () => {
        archBtn.disabled = true;
        try {
          await api("POST", "/api/categories/" + encodeURIComponent(c.slug) + (isArchived ? "/unarchive" : "/archive"));
          await loadProjects();
          // The rail renders `categories`; category events never reach a scoped
          // (category/project) stream, so refresh them here in every view.
          if (view === "overview") await loadOverview();
          else await loadCategories();
          await renderManageCategories(list, err);
        } catch (e) {
          err.textContent = e.message;
          archBtn.disabled = false;
        }
      },
    }, isArchived ? "Unarchive" : "Archive");

    if (isArchived) row.append(nameSpan, slugSpan, el("span", { class: "badge-archived" }, "Archived"), countSpan, archBtn);
    else row.append(nameSpan, slugSpan, countSpan, archBtn);

    list.append(row);
  }
}

async function renderManageList(list, err) {
  list.replaceChildren();
  let all;
  try {
    all = await api("GET", "/api/projects?archived=true");
  } catch (e) {
    err.textContent = e.message;
    return;
  }
  if (!all.length) {
    list.append(el("li", { class: "feed-empty" }, "No projects yet"));
    return;
  }
  for (const p of all) {
    const isArchived = !!p.archived_at;
    const openTasks = openCount(p.counts);

    const row = el("li", { class: "proj-row" + (isArchived ? " archived" : "") });

    const nameSpan = el("span", { class: "proj-row-name" }, p.name);
    const slugSpan = el("span", { class: "proj-row-slug" }, p.slug);
    const countSpan = el("span", { class: "proj-row-count" }, openTasks + " open");

    const editBtn = el("button", { class: "btn-archive btn-edit-proj", onclick: () => openEditProject(p) }, "Edit");

    const archBtn = el("button", {
      class: "btn-archive" + (isArchived ? " unarchive" : ""),
      onclick: async () => {
        archBtn.disabled = true;
        try {
          if (isArchived) {
            await api("POST", "/api/projects/" + p.slug + "/unarchive");
          } else {
            await api("POST", "/api/projects/" + p.slug + "/archive");
            dropSelectedProject(p.slug);
          }
          // Refresh tab bar.
          await loadProjects();
          // Refresh the manage list in place.
          await renderManageList(list, err);
        } catch (e) {
          err.textContent = e.message;
          archBtn.disabled = false;
        }
      },
    }, isArchived ? "Unarchive" : "Archive");

    const rmBtn = armButton(el("button", { class: "btn-danger-proj" }, "Delete"), async () => {
      await api("DELETE", "/api/projects/" + p.slug);
      dropSelectedProject(p.slug);
      await loadProjects();
      await renderManageList(list, err);
    }, (e) => { err.textContent = e.message; });

    if (isArchived) row.append(nameSpan, slugSpan, el("span", { class: "badge-archived" }, "Archived"), countSpan, editBtn, archBtn, rmBtn);
    else row.append(nameSpan, slugSpan, countSpan, editBtn, archBtn, rmBtn);

    list.append(row);
  }
}

// openEditProject edits a project's name, slug (a safe uid-keyed rename), and the
// optional vault fields. Slug is NOT auto-derived here (it's an existing value the
// user may deliberately rename). On a slug change we follow the selection so the
// renamed project stays selected after the tab bar reloads.
function openEditProject(p) {
  openTaskId = null; // the sheet no longer shows a task: live events must not re-render one over this form
  const s = $("sheet");
  s.replaceChildren();
  s.append(el("button", { class: "x", onclick: closeModal, "aria-label": "Close" }, "✕"));
  s.append(el("div", { class: "mhead" }, "Edit project · " + p.slug));
  const name = el("input", { class: "mtitle field", value: p.name, placeholder: "Project name", "aria-label": "Project name" });
  const slug = el("input", { class: "field", value: p.slug, "aria-label": "Slug" });
  const vaultId = el("input", { class: "field", value: p.vault_project_id || "", placeholder: "vault project id (optional)", "aria-label": "Vault project id" });
  const vaultPath = el("input", { class: "field", value: p.vault_path || "", placeholder: "vault path (optional)", "aria-label": "Vault path" });
  const err = el("div", { class: "ferr" });
  const save = el("button", {
    class: "save", onclick: async () => {
      if (!name.value.trim()) { err.textContent = "name cannot be empty"; name.focus(); return; }
      const ns = slug.value.trim();
      const body = {};
      if (ns && ns !== p.slug) body.slug = ns;
      if (name.value.trim() !== p.name) body.name = name.value.trim();
      if (vaultId.value.trim() !== (p.vault_project_id || "")) body.vault_project_id = vaultId.value.trim();
      if (vaultPath.value.trim() !== (p.vault_path || "")) body.vault_path = vaultPath.value.trim();
      if (!Object.keys(body).length) { closeModal(); return; }
      try {
        await api("PATCH", "/api/projects/" + encodeURIComponent(p.slug), body);
        if (body.slug && selected.has(p.slug)) { selected.delete(p.slug); selected.add(body.slug); }
        await loadProjects();
        openManage();
      } catch (e) {
        err.textContent = e.message === "conflict" ? "slug “" + ns + "” is taken"
          : e.message === "confidential_link" ? "remove this project's links to other projects first"
          : e.message === "validation" ? "check name/slug (no spaces or /)"
          : e.message;
      }
    }
  }, "Save");
  s.append(
    el("div", { class: "mrow" }, label("Slug", slug), label("Name", name)),
    el("div", { class: "mrow" }, label("Vault project id", vaultId), label("Vault path", vaultPath)),
    err, save);
  openModal();
  name.focus();
}

// ---------- live stream ----------

// resync reloads the current view from REST (reloadView, minus the stream). The
// overview shows one global, unfiltered feed; a board view reads the feed first,
// since loadFeed sets the stream cursor.
async function resync() {
  if (view === "overview") { await loadOverview(); await loadFeed(); }
  else { await loadFeed(); await loadBoard(); }
}

// loadRail re-fetches projects + categories (their open-counts) and re-renders the rail.
async function loadRail() {
  const [ps, cs] = await Promise.all([api("GET", "/api/projects"), api("GET", "/api/categories")]);
  projects = ps;
  categories = cs;
  renderRail();
}

// resyncNow reloads the view, the rail and the open task. A live reconcile that
// fails lands here through reconcileFailed: the header stops claiming "live" and
// the reload retries with capped backoff, instead of waiting for an unrelated event.
async function resyncNow() {
  clearTimeout(resyncTimer);
  try {
    await resync();
    if (view !== "overview") await loadRail(); // loadOverview already refreshed both
    refreshModal();
    resyncDelay = 1000;
    if (es && es.readyState === 1) setStatus("live", "ok");
  } catch (e) { reconcileFailed(); }
}

function reconcileFailed() {
  setStatus("out of date — retrying…", "warn");
  clearTimeout(resyncTimer);
  resyncTimer = setTimeout(resyncNow, resyncDelay);
  resyncDelay = Math.min(resyncDelay * 2, 10000);
}

// inView reports whether an event belongs to the board on screen: the selected
// project, else the category. project.created shows everywhere; other events
// without a project (category.*) only on the unfiltered views.
function inView(ev) {
  if (ev.kind === "project.created") return true;
  const one = selected.size === 1 && projects.find((p) => selected.has(p.slug));
  if (!one && view !== "category") return true;
  if (!ev.project_id) return !ev.kind.startsWith("category.");
  return one ? ev.project_id === one.id : projectsInView().some((p) => p.id === ev.project_id);
}

function connect() {
  if (es) es.close();
  setStatus("connecting…", "");
  // Not narrowed to the view: a card on screen can be waiting on a task in any
  // other project. onEvent keeps such events out of the view's feed.
  es = new EventSource("/api/stream?since=" + cursor);
  es.onopen = () => {
    backoff = 1000;
    setStatus("live", "ok");
    // After a drop, the replay can miss events (it is capped), so reload from REST.
    if (streamDropped) { streamDropped = false; resyncNow(); }
  };
  es.onmessage = (m) => { let ev; try { ev = JSON.parse(m.data); } catch (e) { return; } onEvent(ev); };
  // The server's log no longer reaches our cursor (an older snapshot was
  // imported): drop the cursor so new, lower ids are accepted, and reload.
  es.addEventListener("reset", () => { cursor = 0; resyncNow(); });
  es.onerror = () => {
    es.close();
    streamDropped = true;
    // Surface degraded liveness clearly: once backoff has climbed (repeated
    // failures) or the browser reports offline, show a loud "offline" state in
    // the reserved error channel; otherwise the transient "reconnecting…" warn.
    if (backoff >= 8000 || (typeof navigator !== "undefined" && navigator.onLine === false)) {
      setStatus("offline — retrying…", "err");
    } else {
      setStatus("reconnecting…", "warn");
    }
    // Jitter so multiple open tabs don't reconnect in lockstep.
    setTimeout(connect, backoff + Math.random() * 250);
    backoff = Math.min(backoff * 2, 10000);
  };
}

function onEvent(ev) {
  graphMaybeRefresh(ev);
  if (ev.id <= cursor) return; // dedupe replay overlap
  cursor = ev.id;
  const elsewhere = !inView(ev);
  if (!elsewhere) {
    const fe = $("feedList").querySelector(".feed-empty");
    if (fe) fe.remove();
    $("feedList").prepend(feedItem(ev));
    trimFeed();
  } else if (selected.size !== 1 && ev.project_id && !projects.some((p) => p.id === ev.project_id)) {
    // A category board cannot place an event of a project it does not list
    // (archived, or just created): let the server's filter decide.
    coalesce("feed", () => loadFeed().catch(reconcileFailed), 250);
  }
  if (ev.kind === "project.created" || ev.kind === "project.unarchived" ||
      ev.kind === "category.archived" || ev.kind === "category.unarchived" ||
      ev.kind === "category.created" || ev.kind === "project.patched") loadProjects().catch(() => {});
  // The task modal can be open in any view (overview feed refs open it too), so
  // reconcile it before the overview early return.
  reconcileModal(ev);
  // Task, project and category kinds change open-counts (overview cards, rail).
  const countsChanged = /^(task|project|category)\./.test(ev.kind);
  // Overview view: no board to reconcile — keep the global feed live and
  // coalesce-refresh the category cards and project counts (loadOverview).
  if (view === "overview") {
    // Re-check the view at fire time: navigating away before the timer
    // elapses must not write to the now-hidden #overview element.
    if (countsChanged) coalesce("overview", () => { if (view === "overview") loadOverview().catch(reconcileFailed); }, 250);
    return;
  }
  // The coalesced board reconcile below drops an unselected project's cards.
  if (ev.kind === "project.archived" || ev.kind === "project.deleted") {
    dropSelectedProject((ev.data || {}).slug);
    loadProjects().catch(() => {});
  }
  if (ev.kind === "project.patched") {
    // A slug rename (data.slug = [old, new], e.g. from the CLI) must follow the
    // selection, or the board keeps querying a slug that no longer exists.
    const sl = (ev.data || {}).slug;
    if (Array.isArray(sl) && selected.has(sl[0])) {
      selected.delete(sl[0]);
      selected.add(sl[1]);
      connect();
    }
  }
  if (ev.kind === "task.deleted") {
    tasks.delete(ev.task_id);
    renderBoard();
    loadProjects().catch(() => {});
  }
  // Mark the touched task so the next board render flashes it once (board views
  // only — the overview has no cards). Status moves and edits are the signals
  // worth surfacing; deletes are handled above.
  if (!elsewhere && view !== "overview" && ev.task_id && /^task\./.test(ev.kind) && ev.kind !== "task.deleted") flashIds.add(ev.task_id);
  coalesce("board", () => loadBoard().catch(reconcileFailed), 250); // coalesced reconcile
  // Keep the rail's open-counts live on the board views: task moves change a
  // project's (and its category's) open count. Refresh both on the same
  // cadence as the board reconcile, but lightly — one projects+categories fetch.
  if (countsChanged) refreshRailCounts();
}

// reconcileModal keeps the open task modal in step with a live event.
function reconcileModal(ev) {
  if (!openTaskId) return;
  if (ev.kind === "task.deleted") {
    if (openTaskId === ev.task_id) { closeModal(); return; }
    if (openLinks.has(ev.task_id)) coalesce("modal", () => refreshModal(), 150);
    return;
  }
  // Refresh if the modal shows the task, the prereq being linked/unlinked, or a
  // linked task whose status, title or project changed.
  const depId = ev.kind === "task.dep_added" || ev.kind === "task.dep_removed" ? (ev.data || {}).depends_on : null;
  const linkChanged = openLinks.has(ev.task_id) && /^task\.(status|patched|moved_)/.test(ev.kind);
  if (ev.task_id === openTaskId || depId === openTaskId || linkChanged) coalesce("modal", () => refreshModal(), 150);
}

// refreshRailCounts re-fetches projects + categories (their open-counts) and
// re-renders the rail, coalesced so a burst of live events causes one refresh.
function refreshRailCounts() {
  coalesce("rail", () => {
    if (view === "overview") return; // the overview path refreshes projects + categories via loadOverview()
    loadRail().catch(reconcileFailed);
  }, 300);
}

function feedItem(ev) {
  const kind = evKind(ev);
  // The glyph carries the non-color event-kind cue; it is decorative to screen
  // readers since .ev-text already states the event in words. The k-<kind> class
  // (kept) still colors the glyph and would color a legacy .ev-dot.
  return el("li", { class: "ev k-" + kind, "data-id": ev.id },
    el("span", { class: "ev-icon", "aria-hidden": "true" }, EV_GLYPH[kind] || EV_GLYPH.other),
    evText(ev),
    el("span", { class: "ev-time", title: fullTime(ev.created_at) }, fmtTime(ev.created_at)));
}

function trimFeed() {
  // feedCap grows with each "Load older" page, so live events pop paginated rows
  // only after that many newer rows arrived, and the list stays bounded.
  const l = $("feedList");
  if (l.children.length <= feedCap) return;
  while (l.children.length > feedCap) l.removeChild(l.lastChild);
  // "Load older" must continue from the oldest row still shown, not from rows trimmed away.
  feedOldest = Number(l.lastChild.dataset.id) || feedOldest;
  if (!loadOlderBtn) setLoadOlder(true); // rows above the start marker were dropped: offer them again
}

async function loadOlderActivity() {
  if (!feedOldest || !loadOlderBtn) return;
  loadOlderBtn.disabled = true;
  const limit = 50;
  const seq = feedSeq; // a feed reload (view change) while this is in flight makes the page stale
  try {
    const params = { before: String(feedOldest), limit: String(limit) };
    const scope = viewParams();
    if (scope.project) params.project = scope.project;
    else if (scope.category) params.category = scope.category;
    const qs = new URLSearchParams(params);
    const res = await api("GET", "/api/events?" + qs.toString());
    if (seq !== feedSeq) return;
    const evs = res.events || [];
    const list = $("feedList");
    for (const ev of evs) list.append(feedItem(ev)); // already newest-first, append to bottom
    if (evs.length > 0) {
      feedOldest = evs.reduce((min, ev) => ev.id < min ? ev.id : min, evs[0].id);
      feedCap += evs.length;
    }
    if (evs.length < limit) {
      // No more older events — replace button with an end-marker.
      loadOlderBtn.replaceWith(el("div", { class: "feed-start-marker" }, "— start of activity —"));
      loadOlderBtn = null;
    } else {
      loadOlderBtn.disabled = false;
    }
  } catch (e) {
    if (seq === feedSeq) loadOlderBtn.disabled = false;
  }
}

function evKind(ev) {
  if (ev.kind === "comment.added") return "comment";
  if (ev.kind === "task.claimed") return "claimed";
  if (ev.kind === "task.reclaimed") return "claimed";
  if (ev.kind === "task.status") {
    const s = last((ev.data || {}).status);
    return s === "done" ? "done" : s === "blocked" ? "blocked" : "status";
  }
  return "other";
}

function refLink(id) {
  const open = (e) => { e.stopPropagation(); openTask(id); };
  return el("span", { class: "ref", role: "link", tabindex: "0", onclick: open, onkeydown: onActivate(open) }, "#" + id);
}

// evParts words an event once for both renderers: plain strings, {ref: id} for
// the task, and {name: slug} for a project or category. evText renders the ref as
// a link and the name in bold (the activity feed); describeText flattens both to
// text (the task modal's history). Kinds without a task ref get no ref part.
function evParts(ev) {
  const d = ev.data || {};
  const t = ev.task_id ? { ref: ev.task_id } : "";
  const slug = { name: String(d.slug || "") };
  switch (ev.kind) {
    case "task.created": return ["created ", t];
    case "task.claimed": return ["claimed ", t];
    case "task.reclaimed": return ["reclaimed ", t, " from " + ((d.assignee || [])[0] || "—")];
    case "task.status": return ["moved ", t, " → " + last(d.status)];
    case "task.assign": return ["assigned ", t, " → " + (last(d.assignee) || "—")];
    case "task.patched": return ["edited ", t, d.meta ? " (meta: " + Object.keys(d.meta).sort().join(", ") + ")" : ""];
    case "task.deleted": return ["deleted ", t];
    case "task.moved_out": return ["moved ", t, " out to ", { name: String(d.to || "") }];
    case "task.moved_in": return ["moved ", t, " in from ", { name: String(d.from || "") }];
    case "task.dep_added": return ["linked ", t, " → depends on #" + (d.depends_on || "")];
    case "task.dep_removed": return ["unlinked ", t, " dep #" + (d.depends_on || "")];
    case "task.labeled": return ["labeled ", t, " +" + (d.label || "")];
    case "task.unlabeled": return ["unlabeled ", t, " -" + (d.label || "")];
    case "comment.added": return ["commented on ", t];
    case "comment.deleted": return ["deleted a comment on ", t];
    case "project.created": return ["created project ", slug];
    case "project.archived": return ["archived project ", slug];
    case "project.unarchived": return ["unarchived project ", slug];
    case "project.patched": return ["edited project ", { name: patchedProjectSlug(ev) }];
    case "project.deleted": return ["deleted project ", slug];
    case "category.created": return ["created category ", slug];
    case "category.archived": return ["archived category ", slug];
    case "category.unarchived": return ["unarchived category ", slug];
    default: return [ev.kind, t ? " " : "", t];
  }
}

function evText(ev) {
  const span = el("span", { class: "ev-text" }, el("b", {}, ev.actor || "someone"), " ");
  for (const p of evParts(ev)) span.append(p.ref ? refLink(p.ref) : p.name != null ? el("b", {}, p.name) : p);
  return span;
}

// patchedProjectSlug names the project of a project.patched event: the new slug
// when it was renamed (data.slug = [old, new]), else the slug looked up by id.
function patchedProjectSlug(ev) {
  const s = last((ev.data || {}).slug);
  if (s) return s;
  const p = projects.find((x) => x.id === ev.project_id);
  return p ? p.slug : "";
}

function describeText(ev) {
  const parts = evParts(ev).map((p) => p.ref ? "#" + p.ref : p.name != null ? p.name : p);
  return (ev.actor || "someone") + " " + parts.join("");
}

function last(v) { return Array.isArray(v) ? v[v.length - 1] : v; }

function fmtTime(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  return isNaN(d) ? iso.slice(11, 16) : d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}
function fullTime(iso) { if (!iso) return ""; const d = new Date(iso); return isNaN(d) ? iso : d.toLocaleString(); }
function fmtDate(iso) { if (!iso) return ""; const d = new Date(iso); return isNaN(d) ? iso.slice(0, 10) : d.toLocaleDateString(); }

// ---------- activity drawer: collapse + resize ----------

function setFeedCollapsed(collapsed) {
  document.body.classList.toggle("feed-collapsed", collapsed);
  lsSet(FEED_COLLAPSED_KEY, collapsed ? "1" : "0");
  $("feedToggle").setAttribute("aria-expanded", String(!collapsed));
}
function toggleFeed() { setFeedCollapsed(!document.body.classList.contains("feed-collapsed")); }

function setFeedW(w) {
  w = Math.min(720, Math.max(240, w));
  document.documentElement.style.setProperty("--feed-w", w + "px");
  lsSet(FEED_W_KEY, String(Math.round(w)));
}

function initFeed() {
  const w = parseInt(lsGet(FEED_W_KEY) || "", 10);
  if (w >= 240 && w <= 720) document.documentElement.style.setProperty("--feed-w", w + "px");
  let saved = lsGet(FEED_COLLAPSED_KEY);
  const collapsed = saved === null ? window.innerWidth <= 1024 : saved === "1";
  setFeedCollapsed(collapsed);

  $("feedToggle").onclick = toggleFeed;
  $("feedClose").onclick = () => setFeedCollapsed(true);
  $("feedBackdrop").onclick = () => setFeedCollapsed(true);

  const handle = $("feedResize");
  let startX = 0, startW = 0;
  const onMove = (e) => setFeedW(startW + (startX - e.clientX));
  const onUp = () => {
    document.body.classList.remove("resizing");
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
  };
  handle.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    startX = e.clientX;
    startW = $("feed").getBoundingClientRect().width;
    document.body.classList.add("resizing");
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  });
  handle.addEventListener("keydown", (e) => {
    const cur = $("feed").getBoundingClientRect().width;
    if (e.key === "ArrowLeft") { e.preventDefault(); setFeedW(cur + 24); }
    else if (e.key === "ArrowRight") { e.preventDefault(); setFeedW(cur - 24); }
  });
}

// ---------- left rail: collapse (desktop) + off-canvas (mobile) ----------
//
// Two behaviors share #railToggle, switched by viewport width (the CSS rail
// breakpoint is 820px). On desktop the toggle collapses the rail to zero width
// (persisted in am.railCollapsed, mirroring the feed). On mobile the rail is
// off-canvas; the toggle (and the header hamburger #railOpen) slide it in/out
// via body.rail-open, with #railBackdrop closing it.

const RAIL_MOBILE_MAX = 820; // keep in sync with the @media breakpoint in app.css
function railIsMobile() { return window.innerWidth <= RAIL_MOBILE_MAX; }

function setRailCollapsed(collapsed) {
  document.body.classList.toggle("rail-collapsed", collapsed);
  lsSet(RAIL_COLLAPSED_KEY, collapsed ? "1" : "0");
  const t = $("railToggle");
  if (t) t.setAttribute("aria-expanded", String(!collapsed));
}

function openMobileRail() { document.body.classList.add("rail-open"); }
function closeMobileRail() { document.body.classList.remove("rail-open"); }

function toggleRail() {
  if (railIsMobile()) {
    document.body.classList.toggle("rail-open");
  } else {
    setRailCollapsed(!document.body.classList.contains("rail-collapsed"));
  }
}

function initRail() {
  // Restore the desktop collapse preference (default: expanded). On mobile the
  // rail starts off-canvas regardless; the class only affects desktop width.
  setRailCollapsed(lsGet(RAIL_COLLAPSED_KEY) === "1");
  const toggle = $("railToggle");
  if (toggle) toggle.onclick = toggleRail;
  const opener = $("railOpen");
  if (opener) opener.onclick = () => { if (railIsMobile()) openMobileRail(); else setRailCollapsed(false); };
  const backdrop = $("railBackdrop");
  if (backdrop) backdrop.onclick = closeMobileRail;
}

// ---------- light/dark theme ----------
// The inline <head> script sets data-theme before paint (FOUC guard); these only
// react to clicks and live system changes. The toggle shows the theme you'd switch
// TO: ☾ in light mode, ☀ in dark mode.

function applyTheme(theme) {
  document.documentElement.setAttribute("data-theme", theme);
  const btn = $("themeToggle");
  if (!btn) return;
  const icon = btn.querySelector(".theme-toggle-icon");
  if (icon) icon.textContent = theme === "light" ? "☾" : "☀";
  const label = theme === "light" ? "Switch to dark theme" : "Switch to light theme";
  btn.setAttribute("aria-label", label);
  btn.setAttribute("title", label);
  btn.setAttribute("aria-pressed", String(theme === "light"));
}
function currentTheme() { return document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark"; }
function toggleTheme() {
  const next = currentTheme() === "light" ? "dark" : "light";
  applyTheme(next);
  lsSet(THEME_KEY, next);
}
function initTheme() {
  applyTheme(currentTheme());
  const btn = $("themeToggle");
  if (btn) btn.onclick = toggleTheme;
  // Follow the OS only while the user hasn't made an explicit choice.
  try {
    const mq = window.matchMedia("(prefers-color-scheme: light)");
    const onChange = (e) => { if (lsGet(THEME_KEY) === null) applyTheme(e.matches ? "light" : "dark"); };
    if (mq.addEventListener) mq.addEventListener("change", onChange);
    else if (mq.addListener) mq.addListener(onChange);
  } catch (e) { /* matchMedia unavailable — explicit toggle still works */ }
}

// ---------- keyboard ----------

function onKey(e) {
  if (e.key === "Escape") {
    if (graphOpen) { closeGraphOverlay(); return; } // focus may be outside the overlay (e.g. on body)
    if (!$("filterPanel").classList.contains("hidden")) { closeFilterPanel(); $("filterBtn").focus(); return; }
    if (!$("modal").classList.contains("hidden")) { closeModal(); return; }
    if (document.body.classList.contains("rail-open")) { closeMobileRail(); return; }
    return;
  }
  trapFocus(e);
  const tag = (e.target.tagName || "").toLowerCase();
  const typing = tag === "input" || tag === "textarea" || tag === "select" || e.target.isContentEditable;
  if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
  const k = e.key.toLowerCase();
  if (graphOpen && k !== "g") return; // the other shortcuts would act on the page hidden behind the overlay
  if (k === "a") { e.preventDefault(); toggleFeed(); }
  else if (k === "n") { e.preventDefault(); openNew(); }
  else if (k === "g") { e.preventDefault(); if (graphOpen) closeGraphOverlay(); else openGraphOverlay(); }
  else if (k === "f" && view !== "overview" && $("modal").classList.contains("hidden")) { e.preventDefault(); setFeaturesMode(!featuresMode); }
  else if (k === "/") { e.preventDefault(); $("searchBox").focus(); }
}

// ---------- init ----------

$("newBtn").onclick = openNew;
$("modeBoards").onclick = () => setFeaturesMode(false);
$("modeFeatures").onclick = () => setFeaturesMode(true);
$("searchBox").oninput = (e) => {
  // Reflect "is there an active text filter" immediately so the box reads as
  // part of the filter family (shared accent), even before the debounce fires.
  e.target.classList.toggle("has-query", !!e.target.value.trim());
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    filterQ = e.target.value.trim();
    loadBoard().catch(reportBoardError);
  }, 250);
};
$("modal").onclick = (e) => { if (e.target.id === "modal") closeModal(); };
// Run a live refresh that refreshModal deferred once the sheet has no uncommitted
// text (a field committed on change, or the user emptied it).
const runDeferredRefresh = () => { if (modalRefreshDeferred && !modalDirty()) refreshModal(); };
$("sheet").addEventListener("input", runDeferredRefresh);
$("sheet").addEventListener("change", runDeferredRefresh);
$("filterBtn").onclick = (e) => { e.stopPropagation(); toggleFilterPanel(); };
document.addEventListener("keydown", onKey);

window.addEventListener("hashchange", () => { route().catch((e) => setStatus("error: " + e.message, "warn")); });

// ===================== dependency graph overlay =====================

// svg() creates an SVG element (parallel to el() for HTML). Uses createElementNS
// to produce real SVG; never uses innerHTML.
function svg(tag, attrs) {
  const ns = "http://www.w3.org/2000/svg";
  const n = document.createElementNS(ns, tag);
  if (attrs) {
    for (const k in attrs) {
      if (attrs[k] != null) n.setAttribute(k, String(attrs[k]));
    }
  }
  return n;
}

// wrapTextLines splits text into lines of at most maxChars, up to maxLines lines.
function wrapTextLines(text, maxChars, maxLines) {
  if (!text) return [""];
  const words = text.split(" ");
  const lines = [];
  let cur = "";
  for (const word of words) {
    if (lines.length >= maxLines) break;
    if (!cur) { cur = word; continue; }
    if (cur.length + 1 + word.length <= maxChars) { cur += " " + word; }
    else { lines.push(cur); cur = word; }
  }
  if (cur && lines.length < maxLines) lines.push(cur);
  if (!lines.length) lines.push("");
  return lines;
}

// --- layout ---

// computeGraphLayout: topological longest-path layering (Kahn's algorithm).
// nodes: Task[], edges: GraphEdge[] {from, to}
// Returns { nodes, edges, positions: Map<id, {x,y,w,h}>, width, height }
function computeGraphLayout(nodes, edges) {
  const nodeW = 176;
  const nodeH = 60;
  const colGap = 248;
  const rowGap = 88;
  const margin = 72;

  const ids = nodes.map((n) => n.id);
  const idSet = new Set(ids);
  const validEdges = edges.filter((e) => idSet.has(e.from) && idSet.has(e.to));

  // Partition: nodes in >=1 edge get the layered DAG; dep-free tasks go into a
  // compact grid lane below, so isolated tasks don't pile into one tall column.
  // (We still show ALL tasks — decision: graph all tasks.)
  const connectedIds = new Set();
  for (const e of validEdges) {
    connectedIds.add(e.from);
    connectedIds.add(e.to);
  }
  const connected = nodes.filter((n) => connectedIds.has(n.id));
  const isolated = nodes
    .filter((n) => !connectedIds.has(n.id))
    .sort((a, b) => a.title.localeCompare(b.title));

  const positions = new Map();

  // ---- layered DAG (longest-path / Kahn's layering) over the connected nodes ----
  let dagWidth = 0;
  let dagHeight = 0;
  if (connected.length) {
    const cids = connected.map((n) => n.id);
    const indegree = new Map(cids.map((id) => [id, 0]));
    const adjacency = new Map(cids.map((id) => [id, []]));
    for (const e of validEdges) {
      indegree.set(e.to, (indegree.get(e.to) || 0) + 1);
      adjacency.get(e.from).push(e.to);
    }
    const levels = new Map(cids.map((id) => [id, 0]));
    const queue = cids.filter((id) => (indegree.get(id) || 0) === 0);
    while (queue.length > 0) {
      const cur = queue.shift();
      for (const next of adjacency.get(cur) || []) {
        levels.set(next, Math.max(levels.get(next) || 0, (levels.get(cur) || 0) + 1));
        indegree.set(next, (indegree.get(next) || 0) - 1);
        if ((indegree.get(next) || 0) === 0) queue.push(next);
      }
    }
    const grouped = new Map();
    for (const n of connected) {
      const lv = levels.get(n.id) || 0;
      if (!grouped.has(lv)) grouped.set(lv, []);
      grouped.get(lv).push(n);
    }
    for (const list of grouped.values()) {
      list.sort((a, b) => a.title.localeCompare(b.title));
    }
    const maxLevel = Math.max(0, ...Array.from(grouped.keys()));
    const maxRows = Math.max(1, ...Array.from(grouped.values()).map((l) => l.length));
    dagWidth = margin * 2 + nodeW + maxLevel * colGap;
    dagHeight = margin * 2 + (maxRows - 1) * rowGap + nodeH;
    for (const [lv, list] of grouped.entries()) {
      const groupH = nodeH + (list.length - 1) * rowGap;
      const startY = Math.max(margin, (dagHeight - groupH) / 2);
      list.forEach((n, i) => {
        positions.set(n.id, { x: margin + lv * colGap, y: startY + i * rowGap, w: nodeW, h: nodeH });
      });
    }
  }

  // ---- compact grid lane for isolated (dependency-free) tasks ----
  let laneY = 0;
  let gridWidth = 0;
  let gridHeight = 0;
  if (isolated.length) {
    const gapX = 26;
    const gapY = 24;
    const perRow = Math.min(isolated.length, 6);
    const top = connected.length ? dagHeight + 56 : margin;
    laneY = connected.length ? dagHeight + 8 : 0; // divider position (0 = no divider)
    gridWidth = margin * 2 + perRow * nodeW + (perRow - 1) * gapX;
    isolated.forEach((n, i) => {
      const row = Math.floor(i / perRow);
      const col = i % perRow;
      positions.set(n.id, {
        x: margin + col * (nodeW + gapX),
        y: top + row * (nodeH + gapY),
        w: nodeW,
        h: nodeH,
      });
    });
    const rows = Math.ceil(isolated.length / perRow);
    gridHeight = top + rows * nodeH + (rows - 1) * gapY + margin;
  }

  const width = Math.max(440, dagWidth, gridWidth);
  const height = Math.max(440, isolated.length ? gridHeight : dagHeight);

  return { nodes, edges: validEdges, positions, width, height, laneY };
}

// --- graph state ---

let graphOpen = false;
let graphSlug = "";         // slug currently displayed
let graphData = null;       // {nodes:[], edges:[]}  (last fetched)
let graphViewState = { x: 0, y: 0, width: 1000, height: 640 };
let graphInitialView = { x: 0, y: 0, width: 1000, height: 640 };
let graphSelectedId = null; // selected node id (number)
let graphDragState = null;
let graphRefreshTimer = null;
let graphLastFocus = null;
let graphKeepView = false; // false → next renderGraph resets pan/zoom (set on open and project switch)
let graphFetchSeq = 0;     // generation of the latest graph fetch; older responses are dropped
let graphDragMoved = false; // the current/last drag moved the view, so its trailing click is not a deselect

// BFS upstream (ancestors) and downstream (descendants) from a node, O(V+E):
// edges are indexed by their start end once, and the queue is walked by index.
function graphNeighbors(nodeId, edges) {
  const walk = (at, next) => {
    const adj = new Map();
    for (const e of edges) {
      if (!adj.has(e[at])) adj.set(e[at], []);
      adj.get(e[at]).push(e);
    }
    const seen = new Set(), via = new Set(), q = [nodeId];
    for (let i = 0; i < q.length; i++) {
      for (const e of adj.get(q[i]) || []) {
        via.add(e); // every edge at a reached node lies on a path, even when its other end was already seen
        if (seen.has(e[next])) continue;
        seen.add(e[next]);
        q.push(e[next]);
      }
    }
    return [seen, via];
  };
  const [upstream, upEdges] = walk("to", "from"); // walk edges backward (to→from)
  const [downstream, downEdges] = walk("from", "to"); // walk edges forward (from→to)
  return { upstream, downstream, upEdges, downEdges };
}

function openGraphOverlay() {
  // Determine project to show.
  const slug = selected.size === 1 ? [...selected][0] : (projects[0] ? projects[0].slug : "");
  if (!slug) return;
  graphLastFocus = document.activeElement;
  graphSelectedId = null;
  $("graphOverlay").classList.remove("hidden");
  graphOpen = true;
  graphKeepView = false;
  buildGraphProjectSelect(slug);
  fetchAndRenderGraph(slug);
  $("graphClose").focus();
}

function closeGraphOverlay() {
  $("graphOverlay").classList.add("hidden");
  graphOpen = false;
  graphData = null;
  graphSelectedId = null;
  if (graphRefreshTimer) { clearTimeout(graphRefreshTimer); graphRefreshTimer = null; }
  if (graphLastFocus && graphLastFocus.focus) try { graphLastFocus.focus(); } catch (e) { /* */ }
}

function buildGraphProjectSelect(activeSlug) {
  const sel = $("graphProjectSel");
  sel.replaceChildren();
  for (const p of projects) {
    const o = el("option", { value: p.slug }, p.name);
    if (p.slug === activeSlug) o.setAttribute("selected", "selected");
    sel.append(o);
  }
  sel.onchange = () => {
    graphSelectedId = null;
    graphKeepView = false; // a different project starts from its own fitted view
    fetchAndRenderGraph(sel.value);
  };
}

async function fetchAndRenderGraph(slug) {
  graphSlug = slug;
  $("graphTitle").textContent = "Dependencies — " + slug;
  // Update select to match slug.
  const sel = $("graphProjectSel");
  if (sel.value !== slug) sel.value = slug;

  const seq = ++graphFetchSeq;
  let data;
  try {
    data = await api("GET", "/api/projects/" + encodeURIComponent(slug) + "/graph");
  } catch (e) {
    if (seq !== graphFetchSeq || !graphOpen) return;
    showGraphEmpty("Error loading graph: " + e.message);
    return;
  }
  // The overlay may have closed, or another project been picked, while this was in flight.
  if (seq !== graphFetchSeq || !graphOpen) return;
  graphData = data;
  if (!data.nodes || !data.nodes.length) {
    showGraphEmpty("No tasks in this project yet.");
    return;
  }
  renderGraph();
}

function showGraphEmpty(msg) {
  const svgEl = $("graphSvg");
  svgEl.replaceChildren();
  svgEl.setAttribute("viewBox", "0 0 600 200");
  const t = svg("text", { x: "300", y: "100", "text-anchor": "middle", class: "graph-empty-text" });
  t.textContent = msg;
  svgEl.append(t);
  $("graphDetail").replaceChildren(el("p", { class: "graph-detail-hint" }, msg));
  buildGraphLegend();
}

function renderGraph() {
  if (!graphData) return;

  const { nodes, edges, positions, width, height, laneY } = computeGraphLayout(graphData.nodes, graphData.edges);
  const nodesById = new Map(nodes.map((n) => [n.id, n]));

  // Update the initial (reset-target) viewBox from layout dims.
  graphInitialView = { x: 0, y: 0, width, height };
  // Preserve the user's current pan/zoom on live refresh; only reset on first render.
  if (!graphKeepView) { graphViewState = { ...graphInitialView }; graphKeepView = true; }

  const svgEl = $("graphSvg");
  svgEl.replaceChildren();
  svgEl.setAttribute("viewBox", viewBoxStr(graphViewState));
  svgEl.append(graphArrowDefs());

  // Pan surface (transparent background for drag/click; a click on it deselects).
  const panSurface = svg("rect", {
    x: "0", y: "0", width: String(width), height: String(height), class: "graph-pan-surface",
  });
  panSurface.addEventListener("click", () => selectGraphNode(null));
  svgEl.append(panSurface);

  // Divider + label between the dependency DAG and the dependency-free lane.
  if (laneY > 0) {
    const sep = svg("g", { class: "graph-lane-sep" });
    sep.append(svg("line", {
      x1: "24", y1: String(laneY), x2: String(width - 24), y2: String(laneY), class: "graph-lane-line",
    }));
    const lbl = svg("text", { x: "28", y: String(laneY + 22), class: "graph-lane-label" });
    lbl.textContent = "No dependencies";
    sep.append(lbl);
    svgEl.append(sep);
  }

  const edgeGroup = svg("g", { class: "gedge-group" });
  for (const e of edges) {
    const fp = positions.get(e.from), tp = positions.get(e.to);
    if (fp && tp) edgeGroup.append(drawGraphEdge(e, fp, tp, nodesById));
  }
  const nodeGroup = svg("g", { class: "gnode-group" });
  for (const n of nodes) {
    const pos = positions.get(n.id);
    if (pos) nodeGroup.append(drawGraphNode(n, pos));
  }
  svgEl.append(edgeGroup, nodeGroup);

  // A live refresh keeps graphSelectedId; this is the one place it is restored
  // (or dropped, when the node is gone) after a render.
  selectGraphNode(nodesById.has(graphSelectedId) ? graphSelectedId : null);
  buildGraphLegend();
}

// graphArrowDefs builds the arrowhead markers: cleared (green), blocking (amber),
// and the upstream/downstream path highlights.
function graphArrowDefs() {
  const defs = svg("defs");
  const arrows = [["gArrowCleared", "var(--st-done)"], ["gArrowBlocking", "var(--warn)"], ["gArrowUp", "var(--accent)"], ["gArrowDown", "var(--violet)"]];
  for (const [id, color] of arrows) {
    const m = svg("marker", {
      id, viewBox: "0 0 10 10", refX: "9", refY: "5",
      markerWidth: "6", markerHeight: "6", orient: "auto-start-reverse",
    });
    m.append(svg("path", { d: "M 0 0 L 10 5 L 0 10 z", fill: color }));
    defs.append(m);
  }
  return defs;
}

// graphEdgeCleared reports whether an edge's prerequisite is done (its resting
// arrow is then the cleared one, else the blocking one).
function graphEdgeCleared(e, nodesById) {
  const from = nodesById.get(e.from);
  return !!from && from.status === "done";
}

// drawGraphEdge draws the curve from the prerequisite (fp) to the dependent (tp).
function drawGraphEdge(e, fp, tp, nodesById) {
  const sx = fp.x + fp.w;
  const sy = fp.y + fp.h / 2;
  const tx = tp.x;
  const ty = tp.y + tp.h / 2;
  const delta = tx - sx;
  const bend = Math.max(58, Math.abs(delta) * 0.42);
  const d = delta >= 0
    ? `M ${sx} ${sy} C ${sx + bend} ${sy}, ${tx - bend} ${ty}, ${tx} ${ty}`
    : `M ${sx} ${sy} C ${sx + bend} ${sy}, ${tx - bend} ${ty - 80}, ${tx} ${ty}`;
  const cleared = graphEdgeCleared(e, nodesById);
  return svg("path", {
    d, class: "gedge " + (cleared ? "gedge-cleared" : "gedge-blocking"),
    "marker-end": cleared ? "url(#gArrowCleared)" : "url(#gArrowBlocking)",
    "data-from": String(e.from), "data-to": String(e.to),
  });
}

// drawGraphNode draws one task box (priority border, status dot, ready/blocked
// indicator, ref, wrapped title); clicking or activating it toggles its selection.
function drawGraphNode(n, pos) {
  const g = svg("g", {
    class: "gnode" + (n.status === "done" ? " gnode-done" : ""),
    transform: `translate(${pos.x}, ${pos.y})`,
    "data-id": String(n.id),
    role: "button",
    tabindex: "0",
    "aria-label": n.project + "-" + n.ref + " " + n.title + " (" + n.status + ")",
  });
  g.append(svg("rect", {
    x: "0", y: "0", width: String(pos.w), height: String(pos.h),
    rx: "9", class: "gnode-rect", stroke: prio(n.priority).color,
  }));
  g.append(svg("circle", { cx: "14", cy: "16", r: "5", class: "gnode-dot", fill: ST[n.status] || "var(--faint)" }));

  // Ready/blocked indicator text.
  const ready = n.nprereq > 0 && n.nopen === 0;
  if (n.nopen > 0 || ready) {
    const ind = svg("text", { x: String(pos.w - 10), y: "16", class: "gnode-ind " + (ready ? "gnode-ind-ready" : "gnode-ind-blocked"),
      "text-anchor": "end", "dominant-baseline": "middle" });
    ind.textContent = ready ? "✓" : "🔒";
    g.append(ind);
  }

  const refT = svg("text", { x: "26", y: "16", class: "gnode-ref", "dominant-baseline": "middle" });
  refT.textContent = n.project + "-" + n.ref;
  g.append(refT);

  const titleGroup = svg("text", { x: "8", y: "36", class: "gnode-title" });
  wrapTextLines(n.title, 22, 2).forEach((line, i) => {
    const span = svg("tspan", { x: "8", dy: i === 0 ? "0" : "14" });
    span.textContent = line;
    titleGroup.append(span);
  });
  g.append(titleGroup);

  const toggle = () => selectGraphNode(graphSelectedId === n.id ? null : n.id);
  g.addEventListener("click", (ev) => { ev.stopPropagation(); toggle(); }); // not a background (deselect) click
  g.addEventListener("keydown", onActivate(toggle));
  return g;
}

function viewBoxStr(vs) {
  return `${vs.x} ${vs.y} ${vs.width} ${vs.height}`;
}

function applyGraphFocus(nodeEls, edgeEls, edges, nodesById) {
  // Reset all.
  nodeEls.forEach((el) => el.classList.remove("gnode-sel", "gnode-up", "gnode-down", "gnode-dim"));
  edgeEls.forEach((el) => el.classList.remove("gedge-up", "gedge-down", "gedge-dim"));
  // Reset marker refs on edges to their original markers.
  edgeEls.forEach((pathEl, e) => {
    pathEl.setAttribute("marker-end", graphEdgeCleared(e, nodesById) ? "url(#gArrowCleared)" : "url(#gArrowBlocking)");
  });

  if (graphSelectedId == null) return;

  const { upstream, downstream, upEdges, downEdges } = graphNeighbors(graphSelectedId, edges);

  // Dim everything first.
  nodeEls.forEach((el) => el.classList.add("gnode-dim"));
  edgeEls.forEach((el) => el.classList.add("gedge-dim"));

  // Selected node.
  nodeEls.get(graphSelectedId)?.classList.remove("gnode-dim");
  nodeEls.get(graphSelectedId)?.classList.add("gnode-sel");

  // Upstream nodes + edges.
  for (const id of upstream) {
    nodeEls.get(id)?.classList.remove("gnode-dim");
    nodeEls.get(id)?.classList.add("gnode-up");
  }
  for (const e of upEdges) {
    const pathEl = edgeEls.get(e);
    if (pathEl) {
      pathEl.classList.remove("gedge-dim");
      pathEl.classList.add("gedge-up");
      pathEl.setAttribute("marker-end", "url(#gArrowUp)");
    }
  }

  // Downstream nodes + edges.
  for (const id of downstream) {
    nodeEls.get(id)?.classList.remove("gnode-dim");
    nodeEls.get(id)?.classList.add("gnode-down");
  }
  for (const e of downEdges) {
    const pathEl = edgeEls.get(e);
    if (pathEl) {
      pathEl.classList.remove("gedge-dim");
      pathEl.classList.add("gedge-down");
      pathEl.setAttribute("marker-end", "url(#gArrowDown)");
    }
  }
}

function clearGraphDetail() {
  const d = $("graphDetail");
  d.replaceChildren(el("p", { class: "graph-detail-hint" }, "Click a node to inspect. Scroll to zoom, drag to pan."));
}

function renderGraphDetail(node, edges, nodesById) {
  const d = $("graphDetail");
  d.replaceChildren();

  const p = prio(node.priority);
  const statusColor = ST[node.status] || "var(--faint)";

  const head = el("div", { class: "gd-head" });
  head.append(el("span", { class: "gd-ref" }, node.project + "-" + node.ref));
  head.append(el("span", { class: "gd-title" }, node.title));
  d.append(head);

  const chips = el("div", { class: "gd-chips" });
  // statusColor is a var(--st-*) reference, so the old hex-alpha trick
  // ("…22") produced an invalid value and the soft fill never painted. Mix
  // the resolved color with transparent to get a real ~14% soft background.
  chips.append(el("span", { class: "gd-chip",
    style: "background:color-mix(in srgb, " + statusColor + " 14%, transparent);color:" + statusColor }, node.status));
  chips.append(el("span", { class: "gd-chip", style: "border-color:" + p.color + ";color:" + p.color }, p.word));
  if (node.assignee) chips.append(el("span", { class: "gd-chip gd-assignee" }, node.assignee));
  d.append(chips);

  const blockedLine = el("div", { class: "gd-blocked-line" });
  if (node.nopen > 0) {
    blockedLine.append(el("span", { class: "gd-blocked" }, "🔒 Blocked — " + node.nopen + " open prereq" + (node.nopen > 1 ? "s" : "")));
  } else if (node.nprereq > 0) {
    blockedLine.append(el("span", { class: "gd-ready" }, "✓ Ready"));
  } else {
    blockedLine.append(el("span", { class: "gd-free" }, "No prerequisites"));
  }
  // The graph draws one project; say so when a prerequisite lives in another.
  const away = (node.nprereq || 0) - edges.filter((e) => e.to === node.id).length;
  if (away > 0) blockedLine.append(el("span", { class: "gd-none" }, " " + away + " in another project (open the task to see)"));
  d.append(blockedLine);

  const section = (label, deps) => {
    const sec = el("div", { class: "gd-section" }, el("div", { class: "gd-section-label" }, label + " (" + deps.length + ")"));
    if (!deps.length) sec.append(el("div", { class: "gd-none" }, "None"));
    for (const dep of deps) sec.append(graphDepRow(dep));
    return sec;
  };
  // Prerequisites are the incoming edges (from → this node), Unblocks the outgoing ones.
  d.append(section("Prerequisites", edges.filter((e) => e.to === node.id).map((e) => nodesById.get(e.from)).filter(Boolean)));
  d.append(section("Unblocks", edges.filter((e) => e.from === node.id).map((e) => nodesById.get(e.to)).filter(Boolean)));

  // Leave the graph and open the full task: close the overlay first so the task
  // modal isn't hidden behind it, then open the task on the board.
  const openBtn = el("button", { class: "gd-open-btn", onclick: () => { closeGraphOverlay(); openTask(node.id); } }, "Open task");
  d.append(openBtn);
}

// graphDepRow is one Prerequisites/Unblocks row of the detail panel; activating
// it selects that task in the graph.
function graphDepRow(n) {
  const go = () => selectGraphNode(n.id);
  return el("div", { class: "gd-dep-row", role: "link", tabindex: "0", onclick: go, onkeydown: onActivate(go) },
    el("span", { class: "gd-dep-dot", style: "background:" + (ST[n.status] || "var(--faint)") }),
    el("span", { class: "gd-dep-ref" }, n.project + "-" + n.ref),
    el("span", { class: "gd-dep-title" }, n.title),
    el("span", { class: "gd-dep-status" }, n.status === "done" ? "✓" : n.status));
}

// selectGraphNode selects a node (null clears the selection) and redraws the path
// highlight and the detail panel from graphData and the drawn SVG. Every selection
// change goes through here: node and detail-row activation, background clicks, and
// renderGraph restoring the selection after a live refresh.
function selectGraphNode(id) {
  graphSelectedId = id;
  const { nodes, edges } = graphData || { nodes: [], edges: [] };
  const nodesById = new Map(nodes.map((n) => [n.id, n]));
  // Collect the drawn elements: nodes by data-id, edges back to their edge objects by from:to.
  const svgEl = $("graphSvg");
  const nodeEls = new Map();
  svgEl.querySelectorAll(".gnode[data-id]").forEach((g) => nodeEls.set(Number(g.dataset.id), g));
  const edgeEls = new Map();
  const edgesByKey = new Map(edges.map((x) => [x.from + ":" + x.to, x]));
  svgEl.querySelectorAll(".gedge").forEach((pathEl) => {
    const e = edgesByKey.get(pathEl.getAttribute("data-from") + ":" + pathEl.getAttribute("data-to"));
    if (e) edgeEls.set(e, pathEl);
  });
  applyGraphFocus(nodeEls, edgeEls, edges, nodesById);
  const node = id == null ? null : nodesById.get(id);
  if (node) renderGraphDetail(node, edges, nodesById);
  else clearGraphDetail();
}

// installGraphPanZoom wires pan/zoom and click-to-deselect on the static #graphSvg.
// It runs once at load (below): only the svg's children are replaced per render.
function installGraphPanZoom(svgEl) {
  const setViewBox = () => svgEl.setAttribute("viewBox", viewBoxStr(graphViewState));
  // The svg keeps the default preserveAspectRatio (xMidYMid meet): one uniform
  // scale, min(rect/viewBox) on both axes, with the content centered. Pixel deltas
  // convert to viewBox units through that scale, not through per-axis ratios.
  const unitsPerPx = (rect) => 1 / Math.min(rect.width / graphViewState.width, rect.height / graphViewState.height);

  svgEl.addEventListener("wheel", (ev) => {
    ev.preventDefault();
    const rect = svgEl.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const u = unitsPerPx(rect);
    // Cursor in viewBox coordinates: offset from the element center, through the uniform scale.
    const anchorX = graphViewState.x + graphViewState.width / 2 + (ev.clientX - rect.left - rect.width / 2) * u;
    const anchorY = graphViewState.y + graphViewState.height / 2 + (ev.clientY - rect.top - rect.height / 2) * u;
    const factor = ev.deltaY < 0 ? 0.9 : 1.1;
    // One factor for both axes (keeps the viewBox aspect), clamped relative to the
    // fitted view: zoom in to 260 units wide, out to 4x the whole graph.
    const w = graphViewState.width;
    const f = Math.min(Math.max(w * factor, 260), graphInitialView.width * 4) / w;
    if (factor < 1 ? f >= 1 : f <= 1) return; // at a bound: a step never zooms the other way
    graphViewState.x = anchorX - (anchorX - graphViewState.x) * f;
    graphViewState.y = anchorY - (anchorY - graphViewState.y) * f;
    graphViewState.width = w * f;
    graphViewState.height *= f;
    setViewBox();
  }, { passive: false });

  svgEl.addEventListener("mousedown", (ev) => {
    graphDragMoved = false;
    if (!(ev.target === svgEl || ev.target.classList?.contains("graph-pan-surface"))) return;
    graphDragState = { startX: ev.clientX, startY: ev.clientY, viewX: graphViewState.x, viewY: graphViewState.y };
  });
  svgEl.addEventListener("mousemove", (ev) => {
    if (!graphDragState) return;
    const rect = svgEl.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const mx = ev.clientX - graphDragState.startX, my = ev.clientY - graphDragState.startY;
    if (Math.abs(mx) + Math.abs(my) > 3) graphDragMoved = true;
    const u = unitsPerPx(rect);
    graphViewState.x = graphDragState.viewX - mx * u;
    graphViewState.y = graphDragState.viewY - my * u;
    setViewBox();
  });
  svgEl.addEventListener("mouseup", () => { graphDragState = null; });
  svgEl.addEventListener("mouseleave", () => { graphDragState = null; graphDragMoved = false; });
  // A pan ends in a click on the surface; swallow it (capture phase, before the
  // surface/svg deselect handlers) so panning keeps the selected node and its path.
  // stopImmediatePropagation: when the pan started on bare canvas the svg itself is
  // the target, and its own deselect listener below would still run.
  svgEl.addEventListener("click", (ev) => {
    if (graphDragMoved) { graphDragMoved = false; ev.stopImmediatePropagation(); }
  }, true);
  svgEl.addEventListener("click", (ev) => { if (ev.target === svgEl) selectGraphNode(null); });
}

function buildGraphLegend() {
  const leg = $("graphLegend");
  leg.replaceChildren();

  const items = [
    ...PRIORITIES.map((p) => ({ color: p.color, label: p.word })),
    { color: "var(--st-done)", label: "Cleared edge", isLine: true },
    { color: "var(--warn)", label: "Blocking edge", isLine: true, dashed: true },
    { color: "var(--st-done)", label: "Done task", isDot: true },
    { color: "var(--warn)", label: "Blocked task", isDot: true },
  ];

  for (const item of items) {
    const row = el("div", { class: "graph-legend-row" });
    if (item.isDot) {
      row.append(el("span", { class: "graph-legend-dot", style: "background:" + item.color }));
    } else if (item.isLine) {
      const line = el("span", { class: "graph-legend-line" + (item.dashed ? " dashed" : ""), style: "background:" + item.color });
      row.append(line);
    } else {
      row.append(el("span", { class: "graph-legend-swatch", style: "border-color:" + item.color }));
    }
    row.append(el("span", { class: "graph-legend-label" }, item.label));
    leg.append(row);
  }
}

// graphMaybeRefresh is called from onEvent (below) when the graph overlay is open.
const GRAPH_REFRESH_KINDS = new Set([
  "task.dep_added", "task.dep_removed", "task.status", "task.created", "task.deleted",
  "task.assign", "task.patched", "task.reclaimed", "task.claimed", "task.moved_out", "task.moved_in",
]);

function graphMaybeRefresh(ev) {
  if (!graphOpen || !graphSlug || !graphData) return;
  if (!GRAPH_REFRESH_KINDS.has(ev.kind)) return;
  // Skip events of another project. graphData holds only this project's tasks, so
  // compare the event's project_id with the displayed project's id instead.
  const shown = projects.find((p) => p.slug === graphSlug);
  // A task there can wait on one in another project, so closings and deletions count anywhere.
  if (shown && ev.project_id !== shown.id && ev.kind !== "task.status" && ev.kind !== "task.deleted") return;
  // Coalesce a burst into one refetch without letting a steady stream postpone it.
  if (graphRefreshTimer) return;
  graphRefreshTimer = setTimeout(() => {
    graphRefreshTimer = null;
    if (graphOpen) fetchAndRenderGraph(graphSlug); // renderGraph restores the selection
  }, 350);
}

// Focus trap for graph overlay.
function graphTrapFocus(ev) {
  if (ev.key !== "Tab" || $("graphOverlay").classList.contains("hidden")) return;
  const f = $("graphOverlay").querySelectorAll('a[href],button,select,textarea,input,[tabindex]:not([tabindex="-1"])');
  const list = Array.from(f).filter((x) => !x.disabled && x.offsetParent !== null);
  if (!list.length) return;
  const first = list[0], last = list[list.length - 1];
  if (ev.shiftKey && document.activeElement === first) { ev.preventDefault(); last.focus(); }
  else if (!ev.shiftKey && document.activeElement === last) { ev.preventDefault(); first.focus(); }
}

// Wire up graph overlay controls.
installGraphPanZoom($("graphSvg"));
$("graphBtn").onclick = openGraphOverlay;
$("graphClose").onclick = closeGraphOverlay;
$("graphReset").onclick = () => {
  graphViewState = { ...graphInitialView };
  $("graphSvg").setAttribute("viewBox", viewBoxStr(graphViewState));
};
$("graphOverlay").addEventListener("keydown", (ev) => {
  if (ev.key === "Escape") { ev.stopPropagation(); closeGraphOverlay(); }
  graphTrapFocus(ev);
});

// ===================== startup =====================

// Startup runs last, after every module-level declaration above (graph state
// included) is initialized: a synchronous call from here into code that reads a
// later `let` would otherwise throw a temporal-dead-zone ReferenceError.
initFeed();
initRail();
initTheme();

(async function init() {
  featuresMode = lsGet(FEATURES_KEY) === "1";
  showMode();
  // Show loading skeletons immediately so the first paint isn't a blank board /
  // feed; the real renders replace them via replaceChildren() on data arrival.
  if (!document.body.classList.contains("view-overview")) boardSkeleton();
  feedSkeleton();
  // Load projects + categories first so the rail can render its full tree in any
  // view (the board views never call loadOverview, which is the other place that
  // populates `categories`). route() then applies the URL-hash view and opens the
  // stream; it handles its own board/overview data loads.
  try {
    await Promise.all([
      loadProjects(),
      loadCategories().catch(() => {}), // rail still works project-only if this fails
    ]);
  } catch (e) { setStatus("error: " + e.message, "warn"); }
  route().catch((e) => setStatus("error: " + e.message, "warn"));
})();
