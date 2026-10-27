import * as _appmod from "../../scripts/app.js";
const { app } = _appmod;
import { api } from "../../scripts/api.js";
import { writeCfg, render, postFinishedPicture, setupProblems, packInstalled,
         i2iQueueSpec } from "./rednode_workspace.js";
import { batchState, sourceView } from "./rednode_ws_batch.js";
import { queueAdd } from "./rednode_ws_queue.js";
import { EXTRA_PACKS, packLink, EDITOR_SUB_IDS } from "./rednode_ws_tables.js";
import { panelHotkey } from "./rednode_keys.js";
import { keepToggle } from "./rednode_review.js";
import { mountReviewPanel, pushReviewEntry, openMenu as reviewMenu,
         openFullscreen as reviewFullscreen, prefetchFullscreen } from "./rednode_review.js";
import { mountStagePanel } from "./rednode_stages.js";
import { mountSavePanel } from "./rednode_save.js";
import { allNodes } from "./rednode_graph.js";
import { overrideEntryFor } from "./rednode_shelf.js";

// the Detailer, under its name and the one older workflows still carry
const DETAILER_TYPES = new Set(["RedNodeStudioDetailer", "RedNodeStudioAdvanced"]);
// every node, subgraphs included, that is not muted or bypassed
const liveNodes = () => allNodes(app.graph).filter((n) => n.mode !== 2 && n.mode !== 4);

// The Run tab: queue the workflow and watch it go.
//
// The server tells the story through `rednode.run_stage` events (run_events.py):
// a run starting, each stage starting and ending, memory samples, and lines for the
// log. The picture forming and the step count come from the Live Preview stream and
// ComfyUI's own progress events. The page holds ONE run at a time, the way ComfyUI
// executes one prompt at a time, and every open Run tab reads it. The tab is built
// once per render and then patched in place, so a frame thirty times a run never
// rebuilds the panel.

const RUN = {
  count: 0,            // runs watched on this page
  status: "idle",      // idle, running, done, error, stopped
  t0: 0,               // when this run began (ms)
  t1: 0,               // when it ended
  node: null,          // the Workspace node the server says it belongs to
  seed: null,
  rig: "",
  stages: new Map(),   // key -> {label, state, secs, info, step, total, why}
  running: "",         // the stage steps belong to
  log: [],             // {t, level, text}
  vram: [],            // {t, used, total}
  marks: [],           // {t, level}
  models: [],          // on the card now
  total: 0,            // the card's size, MB
  frame: null,         // {src, label, step, total}
  cached: false,       // the Workspace node was not run: its stages are last run's
  outputs: [],         // {rank, images} the run's picture outputs, as they arrive
  final: null,         // the finished picture's /view URL (the frame in view)
  finals: [],          // every frame of the finished picture, a batch's worth
  finalFiles: [],      // the same as file records, for the thumbnail strip
  finalIdx: 0,
  before: null,        // the same picture before Post FX, when the run kept one
  beforeFile: null,    // its file record, for the drag payload
  raw: null,           // the render before the Detailer and Post, when Save kept one
  rawFile: null,
  batch: 1,            // the largest batch a pass sampled
  paint: false,        // a Paint tab run: the paint pass, not the render plan
  promptId: null,
};
const LOG_MAX = 200;
const VRAM_MAX = 900;
const views = new Set();

// THIS SESSION'S RUNS: a copy of each finished run's sheet, newest first, kept in
// the page only (a reload empties it). A sheet is text, numbers and picture links,
// a few KB, and it is only drawn when opened.
const HISTORY = [];
const HISTORY_MAX = 20;

const sheetSecs = (S) => (S.t0 ? (((S.t1 || Date.now()) - S.t0) / 1000) : 0);
const secs = () => sheetSecs(RUN);
// the sheet a node's Run page shows: a past run picked from History, or the live one
const shownSheet = (node) => node._rnRunSheet || RUN;
const timeOfDay = (ms) => {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

function keepSheet() {
  const ws = workspaceNodes();
  const wsn = ws.find((n) => String(n.id) === String(RUN.node)) || ws[0];
  HISTORY.unshift({
    past: true,
    count: RUN.count, status: RUN.status, t0: RUN.t0, t1: RUN.t1,
    seed: RUN.seed, rig: RUN.rig, batch: RUN.batch, cached: RUN.cached, paint: RUN.paint,
    stages: new Map([...RUN.stages].map(([k, s]) => [k, { ...s, info: { ...(s.info || {}) } }])),
    running: "", frame: null,
    log: RUN.log.map((l) => ({ ...l })),
    vram: RUN.vram.slice(), marks: RUN.marks.slice(),
    models: RUN.models.map((m) => ({ ...m })), total: RUN.total,
    final: RUN.final, finals: RUN.finals.slice(),
    finalFiles: RUN.finalFiles.map((f) => ({ ...f })), finalIdx: RUN.finalIdx,
    before: RUN.before, beforeFile: RUN.beforeFile ? { ...RUN.beforeFile } : null,
    raw: RUN.raw, rawFile: RUN.rawFile ? { ...RUN.rawFile } : null,
    promptId: RUN.promptId, limitGb: wsn?._rnCfg?.vram_gb || 0,
  });
  if (HISTORY.length > HISTORY_MAX) HISTORY.length = HISTORY_MAX;
}
const clock = (s) => {
  const m = Math.floor(s / 60);
  return `${m}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
};

function logLine(text, level = "info", t = secs(), data = null) {
  // `data` is a line with more behind it than a log should hold: an Image to Text
  // pass sends the whole prompt it read, and the row becomes one you can open.
  RUN.log.push(data ? { t, level, text, data } : { t, level, text });
  if (RUN.log.length > LOG_MAX) RUN.log.splice(0, RUN.log.length - LOG_MAX);
  if (level === "load" || level === "unload") RUN.marks.push({ t, level });
}

function resetRun() {
  RUN.count += 1;
  RUN.status = "running";
  RUN.t0 = Date.now();
  RUN.t1 = 0;
  RUN.node = null;
  RUN.seed = null;
  RUN.rig = "";
  RUN.stages = new Map();
  RUN.running = "";
  RUN.log = [];
  RUN.vram = [];
  RUN.marks = [];
  RUN.frame = null;
  RUN.cached = false;
  RUN.outputs = [];
  RUN.final = null;
  RUN.finals = [];
  RUN.finalFiles = [];
  RUN.finalIdx = 0;
  RUN.before = null;
  RUN.beforeFile = null;
  RUN.raw = null;
  RUN.rawFile = null;
  RUN.batch = 1;
  RUN.paint = false;
  for (const v of views) v.node._rnRunSheet = null;
  logLine("Run started");
}

function finishRun(status, why = "") {
  if (RUN.status !== "running") return;
  RUN.status = status;
  RUN.t1 = Date.now();
  // the schedule preview asks again now the rig is loaded (or changed)
  for (const n of workspaceNodes()) if (n._rnSched) n._rnSched = {};
  for (const [, s] of RUN.stages) {
    if (s.state === "start" || s.state === "progress") {
      s.state = status === "done" ? "done" : "error";
    }
  }
  RUN.running = "";
  logLine(status === "done" ? `Finished in ${clock(secs())}`
          : status === "stopped" ? "Stopped" : `Failed${why ? `: ${why}` : ""}`,
          status === "done" ? "done" : "warn");
  keepSheet();
}

// ---- the feed ----------------------------------------------------------------
let _refreshQueued = false;
function refreshAll() {
  if (_refreshQueued) return;
  _refreshQueued = true;
  const go = () => {
    _refreshQueued = false;
    for (const v of [...views]) {
      // a tab switched away from, or rebuilt since, is not fed any more
      if (v.node._rnTab !== "run" || (v.node._rnRunSub || "run") !== "run"
          || v.gen !== v.node._rnRunGen) { views.delete(v); continue; }
      try { refresh(v); } catch (e) { console.warn("[RedNode Run] refresh failed:", e); }
    }
    // every Workspace's rail follows the run, whichever tab is open: a class
    // toggle per row, never a redraw
    for (const n of workspaceNodes()) {
      try { n._rnRailRun?.(); } catch (e) { /* a rail mid-rebuild */ }
    }
  };
  (globalThis.requestAnimationFrame || ((f) => setTimeout(f, 16)))(go);
}

export function onRunEvent(d) {
  if (!d || typeof d !== "object") return;
  if (d.kind === "start") {
    if (RUN.status !== "running") resetRun();
    RUN.node = d.node;
    if (d.info?.draft) logLine("Draft is on: the Detailer and Post FX pass the picture through");
  } else if (d.kind === "info") {
    if (d.info?.seed != null) RUN.seed = d.info.seed;
    if (d.info?.rig) RUN.rig = d.info.rig;
    if (d.info?.paint) RUN.paint = true;
    if (d.info?.prompt != null) {
      // the words as queued: kept on the node for the Prompts tab's box
      RUN.prompt = String(d.info.prompt || "");
      const ws = workspaceNodes();
      const wsn = ws.find((n) => String(n.id) === String(d.node ?? RUN.node)) || ws[0];
      if (wsn) {
        (wsn.properties ||= {}).rn_last_prompt = {
          text: RUN.prompt, negative: String(d.info.negative || ""),
          row: String(d.info.prompt_row || ""), index: Number(d.info.prompt_index ?? -1),
          // what the Editor's Converter was handed, when it changed anything
          before: String(d.info.final_before || ""),
          seed: RUN.seed, at: Date.now(), promptId: RUN.promptId || null,
        };
        wsn._rnLastPromptChanged?.();
        wsn._rnFinalChanged?.();
      }
    }
  } else if (d.kind === "stage") {
    const s = RUN.stages.get(d.key) || { label: d.label };
    if (d.label && d.label !== d.key) s.label = d.label;
    s.info = { ...(s.info || {}), ...(d.info || {}) };
    if (d.state === "progress") {
      s.state = "progress";
      RUN.running = d.key;
    } else {
      s.state = d.state;
      if (d.state === "start") {
        s.step = 0;
        s.total = Number(d.info?.steps) || 0;
        RUN.running = d.key;
        const i = d.info || {};
        if (Number(i.batch) > RUN.batch) RUN.batch = Number(i.batch);
        const bits = [
          i.size ? `${i.size[0]} x ${i.size[1]}` : "",
          Number(i.batch) > 1 ? `batch of ${i.batch}` : "",
          i.steps ? `${i.steps} steps` : "",
          i.denoise != null && d.key.startsWith("pass") ? `denoise ${Number(i.denoise).toFixed(2)}` : "",
          i.rig ? `on ${i.rig}` : "",
        ].filter(Boolean);
        logLine(`${s.label || d.key} started${bits.length ? ` · ${bits.join(", ")}` : ""}`,
                "info", d.t ?? secs());
      } else {
        if (d.secs != null) s.secs = d.secs;
        if (RUN.running === d.key) RUN.running = "";
        if (d.state === "done") {
          logLine(`${s.label || d.key} done in ${Number(d.secs || 0).toFixed(1)} s`, "done", d.t ?? secs());
        } else if (d.state === "skip") {
          s.why = d.info?.why || "";
          logLine(`${s.label || d.key} skipped${s.why ? `: ${s.why}` : ""}`, "skip", d.t ?? secs());
        } else if (d.state === "error") {
          logLine(`${s.label || d.key} failed${d.info?.error ? `: ${d.info.error}` : ""}`,
                  "warn", d.t ?? secs());
        }
      }
    }
    RUN.stages.set(d.key, s);
  } else if (d.kind === "note") {
    logLine(d.text, d.level || "info", d.t ?? secs(), d.data || null);
  } else if (d.kind === "vram") {
    const v = d.vram || {};
    if (v.total) {
      RUN.total = v.total;
      if (RUN.status === "running") {
        RUN.vram.push({ t: d.t ?? secs(), used: v.used });
        if (RUN.vram.length > VRAM_MAX) RUN.vram.splice(0, RUN.vram.length - VRAM_MAX);
      }
    }
    if (Array.isArray(d.models)) RUN.models = d.models;
  }
  refreshAll();
}

function onFrame(d) {
  if (!d?.data || RUN.status !== "running") return;
  RUN.frame = { src: d.data, label: d.label || "", step: Number(d.step) || 0,
                total: Number(d.total) || 0 };
  const s = RUN.stages.get(RUN.running);
  if (s) { s.step = RUN.frame.step; s.total = RUN.frame.total || s.total; }
  refreshAll();
}

function onProgress(d) {
  if (RUN.status !== "running" || !d) return;
  const s = RUN.stages.get(RUN.running);
  if (!s) return;
  s.step = Number(d.value) || 0;
  s.total = Number(d.max) || s.total;
  refreshAll();
}

let _listening = false;
export function listenRun() {
  if (_listening || !api?.addEventListener) return;
  _listening = true;
  api.addEventListener("rednode.run_stage", (e) => onRunEvent(e?.detail));
  api.addEventListener("rednode-live-frame", (e) => onFrame(e?.detail));
  api.addEventListener("progress", (e) => onProgress(e?.detail));
  api.addEventListener("execution_start", (e) => {
    resetRun();
    RUN.promptId = e?.detail?.prompt_id ?? null;
    refreshAll();
  });
  api.addEventListener("executed", (e) => onExecuted(e?.detail));
  api.addEventListener("execution_cached", (e) => {
    const ids = (e?.detail?.nodes || []).map(String);
    const ws = workspaceNodes().map((n) => String(n.id));
    if (ws.some((id) => ids.includes(id))) {
      RUN.cached = true;
      logLine("The Workspace is unchanged, so its render is reused from the last run");
      refreshAll();
    }
  });
  api.addEventListener("execution_success", () => {
    const best = bestOutput();
    if (best) {
      RUN.finals = best.map(viewUrl);
      RUN.finalFiles = best.map((f) => ({ ...f }));
      RUN.finalIdx = 0;
      RUN.final = RUN.finals[0];
      for (const ws of workspaceNodes()) pushReviewEntry(reviewHost(ws), best, RUN.promptId);
    }
    finishRun("done");
    refreshAll();
  });
  api.addEventListener("execution_error", (e) => {
    finishRun("error", String(e?.detail?.exception_message || "").slice(0, 160));
    refreshAll();
  });
  api.addEventListener("execution_interrupted", () => { finishRun("stopped"); refreshAll(); });
  setInterval(() => { if (RUN.status === "running" && views.size) refreshAll(); }, 1000);
}

// ---- what the run should need ---------------------------------------------------
const VRAM_TIER_FOR = { 8: "low", 12: "low", 16: "low", 24: "medium", 32: "high" };
const HEADROOM_GB = 0.5;
const _estCache = { key: "", data: null };

// THE SERVER DECIDES (vram_hold.decide) and says why; this only words it. An
// answer from before 1.4.2 carries neither, and falls back to peak against limit.
// spared: over the limit with everything resident, but the sampler's own need
// fits and the limit is the card, so ComfyUI drops the rest by itself.
function holdVerdict(cfg, d, lim) {
  const e = d.estimate;
  const mode = cfg.vram_hold_mode || "auto";
  const over = lim ? e.peak > lim : false;
  const held = typeof d.hold === "boolean" ? d.hold : (over && mode !== "off");
  const spared = over && !held && d.why === "droppable";
  return { mode, over, held, spared, need: Number(e.need ?? e.peak) };
}

export function estimateText(cfg, d) {
  if (!d || d.error) return "";
  const lim = cfg.vram_gb ? cfg.vram_gb - HEADROOM_GB : null;
  const e = d.estimate;
  if (!e) {
    return lim ? `Limit ${lim} GB. No estimate: the Workspace is not rendering with its `
                 + "own sampler." : "";
  }
  const parts = e.parts.map(([n, g]) => `${n} ${Number(g).toFixed(1)}`).join(", ");
  let verdict = "";
  const hv = holdVerdict(cfg, d, lim);
  if (lim) {
    const { over, mode } = hv;
    verdict = hv.spared
      ? ` Over the ${lim} GB limit with everything resident, but the sampler needs about `
        + `${hv.need.toFixed(1)} GB: ComfyUI drops the text encoder and SAM3 by itself when `
        + "the card fills, so it runs at full speed."
      : over
      ? (mode === "off" ? ` Over the ${lim} GB limit, and Hold is Off, so it may run out.`
         : ` Over the ${lim} GB limit, so it will hold: slower, and it stays near the line.`)
      : (mode === "on" ? ` Under the ${lim} GB limit; Hold is On, so it holds anyway.`
         : ` Under the ${lim} GB limit, so it runs at full speed.`);
  }
  // a run with an edit stage peaks at the larger stage, not the sum of the parts
  const st = Array.isArray(e.stages) && e.stages.length > 1
    ? ` at its largest stage (${e.stages.map(([n, g]) => `${n} ${Number(g).toFixed(1)}`).join(", ")})`
    : "";
  // NOT "estimated peak": this is what the run would need with nothing held, which
  // is the number Hold reads to decide whether to hold at all. Once it holds, the
  // peak you actually see is far below it. Calling both a peak, with the measured
  // one on the chart beside it, read as the estimate having been wrong by tens of GB.
  const held = !!lim && hv.held && hv.over;
  return `Needs about ${e.peak.toFixed(1)} GB unheld${st} (${parts}).${verdict} `
         + (held ? "Holding keeps the peak well under that, so the measured peak on the "
                 + "chart is the one to read. " : "")
         + "Captioners are not counted.";
}

// "Your own nodes" rigs name their files in the loaders wired into a RedNode Rig
// Model node, not on the Models tab; the estimate reads them from the canvas
// (matching workspace.graph_rig_files, which reads the queued workflow)
const RIG_FILE_KEYS = {
  model: ["unet_name", "ckpt_name"],
  clip: ["clip_name", "clip_name1", "clip_name2", "clip_name3", "ckpt_name"],
  vae: ["vae_name", "ckpt_name"],
};
function upstreamOf(n, input) {
  const g = n?.graph;
  if (!g || input?.link == null) return null;
  const l = g.links?.get?.(input.link) ?? g.links?.[input.link];
  return l ? (g.getNodeById?.(l.origin_id) ?? null) : null;
}
export function graphRigFiles() {
  const out = {};
  for (const n of liveNodes()) {
    if (n.type !== "RedNodeRigModel") continue;
    const rig = String(n.widgets?.find((w) => w.name === "rig")?.value || "").trim() || "My rig";
    const rec = (out[rig] ||= {});
    for (const [sock, keys] of Object.entries(RIG_FILE_KEYS)) {
      const queue = [upstreamOf(n, (n.inputs || []).find((i) => i.name === sock))];
      const seen = new Set();
      while (queue.length && seen.size < 40) {
        const u = queue.shift();
        if (!u || seen.has(u)) continue;
        seen.add(u);
        const hits = (u.widgets || []).filter((w) => keys.includes(w.name)
          && typeof w.value === "string" && w.value);
        if (hits.length) {
          for (const w of hits) {
            if (w.name === "ckpt_name") rec.checkpoint = w.value;
            else if (w.name === "unet_name") rec.unet ||= w.value;
            else if (w.name === "vae_name") rec.vae ||= w.value;
            else if (!(rec.clips ||= []).includes(w.value)) rec.clips.push(w.value);
          }
          continue;
        }
        for (const inp of u.inputs || []) queue.push(upstreamOf(u, inp));
      }
    }
  }
  return out;
}

let _estTimer = null;
function fetchEstimate(node, line) {
  let files = {};
  try { files = graphRigFiles(); } catch (e) { files = {}; }
  const cfgStr = JSON.stringify(node._rnCfg || {});
  const key = cfgStr + JSON.stringify(files);
  if (_estCache.key === key && _estCache.data) {
    renderEstimate(node._rnCfg, _estCache.data, line);
    return;
  }
  clearTimeout(_estTimer);
  _estTimer = setTimeout(async () => {
    try {
      const res = await api.fetchApi("/rednode/vram_estimate", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ config: cfgStr, rig_files: files }),
      });
      const d = await res.json();
      _estCache.key = key;
      _estCache.data = d;
      renderEstimate(node._rnCfg, d, line);
    } catch (e) { /* the card stays empty: an estimate is a nicety */ }
  }, 150);
}

// THE ESTIMATE AS A CARD under the pipeline: one big number, what the run needs
// with nothing held; a bar against the card with the limit marked on it; a
// verdict chip; the parts as chips; and the stage line and the caveat as a
// note. The sentence estimateText builds stays as the card's title, so a
// hover reads the whole story in one line.
export function renderEstimate(cfg, d, host) {
  if (!host) return;
  host.replaceChildren();
  host.title = estimateText(cfg, d);
  if (!d || d.error) return;
  const e = d.estimate;
  const lim = cfg.vram_gb ? cfg.vram_gb - HEADROOM_GB : null;
  const card = Number(d.card) || 0;
  if (!e) {
    host.appendChild(el("div", "rn-ws-note", lim
      ? `Limit ${lim} GB. No estimate: the Workspace is not rendering with its own sampler.`
      : "No estimate: the Workspace is not rendering with its own sampler."));
    return;
  }
  const hv = holdVerdict(cfg, d, lim);
  const { mode, over } = hv;
  const tone = !lim ? "plain" : hv.spared ? "green"
    : over ? (mode === "off" ? "red" : "amber") : "green";
  const verdict = !lim ? ""
    : hv.spared ? `The sampler needs ${hv.need.toFixed(1)} GB, under the ${lim} GB limit: full speed`
    : over ? (mode === "off" ? `Over the ${lim} GB limit, Hold is Off: it may run out`
                              : `Over the ${lim} GB limit: it will hold, slower, near the line`)
    : (mode === "on" ? `Under the ${lim} GB limit; Hold is On, so it holds anyway`
                     : `Under the ${lim} GB limit: full speed`);
  // FOLDED: one line, the number and the verdict, and a Show. Open: the bar,
  // the parts and the note under it, and a Hide. The choice rides the config.
  const folded = !!cfg.vram_est_folded;
  const big = el("div", "rn-run-estbig");
  big.appendChild(el("span", "num", `${e.peak.toFixed(1)} GB`));
  big.appendChild(el("span", "lbl", "needed, nothing held"));
  if (verdict) big.appendChild(el("span", `rn-run-estchip ${tone}`, verdict));
  const fold = el("button", "rn-run-estfold", folded ? "Show" : "Hide");
  fold.title = folded ? "Show the bar, the parts and the note." : "Fold the estimate to this one line.";
  fold.onclick = (ev) => {
    ev.stopPropagation();
    cfg.vram_est_folded = !folded;
    host._rnWrite?.();
    renderEstimate(cfg, d, host);
  };
  big.appendChild(fold);
  host.appendChild(big);
  if (folded) return;
  // the bar: the card is the width, the limit a mark on it, the need the fill
  const scale = Math.max(card || 0, e.peak, lim || 0) || 1;
  const bar = el("div", `rn-run-estbar ${tone}`);
  const fill = el("i", "fill");
  fill.style.width = `${Math.min(100, (e.peak / scale) * 100).toFixed(1)}%`;
  bar.appendChild(fill);
  if (lim) {
    const mark = el("i", "mark");
    mark.style.left = `${Math.min(100, (lim / scale) * 100).toFixed(1)}%`;
    mark.title = `Limit ${lim} GB`;
    bar.appendChild(mark);
  }
  host.appendChild(bar);
  const sc = el("div", "rn-run-estscale");
  sc.appendChild(el("span", null, "0"));
  sc.appendChild(el("span", null, lim ? `Limit ${lim} GB` : ""));
  sc.appendChild(el("span", null, card ? `Card ${card.toFixed(1)} GB` : ""));
  host.appendChild(sc);
  const parts = el("div", "rn-run-estparts");
  for (const [n, g] of (e.parts || [])) parts.appendChild(el("span", "rn-ws-chip", `${n} ${Number(g).toFixed(1)} GB`));
  host.appendChild(parts);
  const notes = [];
  if (Array.isArray(e.stages) && e.stages.length > 1) {
    notes.push("Peaks at its largest stage: " + e.stages.map(([n, g]) => `${n} ${Number(g).toFixed(1)}`).join(", ") + ".");
  }
  if (hv.spared) {
    notes.push("The big number is everything resident at once. The text encoder and SAM3 are not "
      + "needed while the sampler runs, and ComfyUI drops them by itself when the card fills, so "
      + "this run is not held.");
  } else if (over && hv.held) {
    notes.push("Holding keeps the peak well under that, so the measured peak on the chart is the one to read.");
  }
  notes.push("Captioners are not counted.");
  host.appendChild(el("div", "rn-ws-note", notes.join(" ")));
}

// ---- the finished picture ------------------------------------------------------
// Which node's pictures count as the run's result, best first: what Save filed,
// then what Review or Live Preview showed, then any stock preview.
const OUTPUT_RANK = { RedNodeSave: 4, RedNodeImageReview: 3, RedNodeLivePreview: 2 };

function nodeById(id) {
  const seen = new Set();
  const find = (g) => {
    if (!g || seen.has(g)) return null;
    seen.add(g);
    for (const n of (g._nodes || g.nodes || [])) {
      if (String(n.id) === String(id)) return n;
      const sub = n.subgraph && find(n.subgraph);
      if (sub) return sub;
    }
    return null;
  };
  return find(app.graph);
}

function onExecuted(d) {
  const filed = d?.output?.rn_run_images;
  if (Array.isArray(filed) && filed.length && RUN.status === "running") {
    RUN.outputs.push({ rank: 5, images: filed.map((f) => ({ ...f })) });
  }
  // no Save this run: the result the built-in chain would have saved, kept so the
  // Live picture and the Review are never empty just because nothing was written
  // to disk. Lowest rank: a real save, a wired Save node, the Review or Live
  // Preview on the canvas all outrank it.
  const kept = d?.output?.rn_final_images;
  if (Array.isArray(kept) && kept.length && RUN.status === "running") {
    RUN.outputs.push({ rank: 0, images: kept.map((f) => ({ ...f })) });
  }
  // the copy Save writes before Post FX runs, when that is switched on: the page
  // can then show the run either way round
  const pre = d?.output?.rn_before_post;
  if (Array.isArray(pre) && pre.length && RUN.status === "running") {
    RUN.beforeFile = { ...pre[0] };
    RUN.before = viewUrl(pre[0]);
  }
  // the render as it left the sampler, before the Detailer and Post FX, when the
  // Save tab's raw copy is on
  const raw = d?.output?.rn_raw;
  if (Array.isArray(raw) && raw.length && RUN.status === "running") {
    RUN.rawFile = { ...raw[0] };
    RUN.raw = viewUrl(raw[0]);
  }
  const images = d?.output?.images;
  if (!Array.isArray(images) || !images.length || RUN.status !== "running") return;
  const n = nodeById(d.display_node ?? d.node);
  RUN.outputs.push({ rank: OUTPUT_RANK[n?.type] ?? 1, images: images.map((f) => ({ ...f })) });
}

function bestOutput() {
  let best = null;
  for (const o of RUN.outputs) if (!best || o.rank >= best.rank) best = o;
  return best ? best.images : null;
}

const fileQuery = (f) => new URLSearchParams({
  filename: f.filename || "", subfolder: f.subfolder || "", type: f.type || "output",
});
const viewUrl = (f) => api.apiURL(`/view?${fileQuery(f)}`);
// the strip's copies come resized from the server, so a batch of eight does not
// decode eight full pictures for eight small squares
const thumbUrl = (f) => api.apiURL(`/rednode/thumb?${fileQuery(f)}&px=160`);
// what the Live picture card draws: a 1024 px copy, so three versions of a big render
// are not each held decoded at full size; full screen still opens the file itself
const showUrl = (f) => api.apiURL(`/rednode/thumb?${fileQuery(f)}&px=1024`);

const workspaceNodes = () => allNodes(app.graph)
  .filter((n) => n.type === "RedNodeStudioWorkspace");

// The Review and Stages sub-tabs keep their panel state on a host of their own, so it
// never meets the Workspace's own fields; the history rides the node's properties.
function reviewHost(node) {
  node.properties ||= {};
  node.properties.rn_run_review ||= {};
  node._rnReviewHost ||= { id: `${node.id}:run`, type: "RedNodeImageReview" };
  node._rnReviewHost.properties = node.properties.rn_run_review;
  node._rnReviewHost.graph = node.graph;
  node._rnReviewHost._rnOwner = node;   // the Workspace behind it, for its run records
  // hosted from the start: full screen from the picture can render it before the
  // Review sub-tab ever mounted it
  node._rnReviewHost.size ||= [0, 0];
  node._rnReviewHost.setSize ||= () => {};
  node._rnReviewHost._rnSized = true;
  return node._rnReviewHost;
}

// RAW and BEFORE POST as Review rooms of their own: this session's runs that kept that
// version, newest first, so full screen steps through them like the finished pictures
function versionHost(node, stage) {
  const key = stage === "raw" ? "rawFile" : "beforeFile";
  const host = ((node._rnVersionHosts ||= {})[stage] ||=
    { id: `${node.id}:run-${stage}`, type: "RedNodeImageReview" });
  host.graph = node.graph;
  host.size ||= [0, 0];
  host.setSize ||= () => {};
  host._rnSized = true;
  host._rnOwner = node;
  host.properties = { rn_review: HISTORY.filter((H) => H[key]).map((H) => ({
    files: [{ ...H[key] }], prompt: H.promptId || null, ts: H.t1 || H.t0 || null,
  })) };
  return host;
}

function stageHost(node) {
  node._rnStageHost ||= { id: `${node.id}:stages`, type: "RedNodeStageView" };
  node._rnStageHost.graph = node.graph;
  return node._rnStageHost;
}

// ---- the taps ------------------------------------------------------------------
const TAP_POINTS = [
  ["refs", "References", "The Subject and Scene pictures as the model gets them."],
  ["source", "Img2Img source", "The source picture before Re-angle and Swap."],
  ["editor", "Tools", "The Tools source picture as its stages get it."],
  ["reangle", "Re-angle", "The re-shot picture."],
  ["realism", "Re-render", "The Re-render result, on the Tools source or on the render."],
  ["swap", "Swap", "The picture after the face or person swap."],
  ["render", "Render", "The model's first picture, before the Editor's stages on it, the Detailer and Post FX."],
  ["passes", "Each pass", "Every pass's result, drawn by the small preview decoder."],
  ["post", "Post FX", "The picture after Post FX."],
  ["final", "Final picture", "The finished picture, after the Detailer and Post FX."],
];
// the list a workflow saved before Editor, Realism, Render and Post existed carries:
// it meant everything, so it still does (workspace.py's _normalise_taps agrees)
const OLD_TAP_ALL = ["refs", "source", "reangle", "swap", "passes", "final"];
const TAP_SIZES = [[320, "320 px"], [512, "512 px"], [768, "768 px"], [1024, "1024 px"],
                   [1536, "1536 px"], [0, "Full size"]];

function tapsCard(node) {
  const cfg = node._rnCfg;
  const T = (cfg.taps && typeof cfg.taps === "object") ? cfg.taps : (cfg.taps = {});
  if (typeof T.on !== "boolean") T.on = false;
  if (!TAP_SIZES.some(([v]) => v === T.px)) T.px = 768;
  if (!Array.isArray(T.points)) T.points = TAP_POINTS.map(([v]) => v);
  if (JSON.stringify([...new Set(T.points)].sort()) === JSON.stringify([...OLD_TAP_ALL].sort())) {
    T.points = TAP_POINTS.map(([v]) => v);
  }
  const card = el("div", "rn-ws-card rn-run-taps");
  card.appendChild(el("div", "ch", "TAPS"));
  // the Workspace's own
  const row = el("div", "rn-ws-row");
  row.style.flexWrap = "wrap";
  const sw = el("button", "rn-ws-sw" + (T.on ? " on" : ""));
  sw.dataset.choice = "ws_taps";
  sw.title = "Photograph moments of the Workspace's run for the strip below.";
  sw.onclick = () => { T.on = !T.on; writeCfg(node); render(node); };
  const size = el("select", "rn-ws-res");
  for (const [v, label] of TAP_SIZES) {
    const o = el("option", "", label);
    o.value = String(v);
    o.selected = T.px === v;
    size.appendChild(o);
  }
  size.title = "The size each tap is kept at for the big view. The strip stays small.";
  size.onchange = () => { T.px = parseInt(size.value, 10); writeCfg(node); };
  row.append(sw, el("span", "rn-ws-swlabel rn-run-tapname", "Workspace"), size);
  const chips = el("div", "rn-ws-seg rn-ws-switch rn-run-tappoints");
  chips.dataset.choice = "tap_points";
  for (const [v, label, tip] of TAP_POINTS) {
    const on = T.points.includes(v);
    const b = el("button", "rn-ws-segb" + (on ? " on" : ""), label);
    b.title = tip + (on ? " Click to leave it out." : " Click to tap it.");
    b.disabled = !T.on;
    b.onclick = () => {
      const next = on ? T.points.filter((x) => x !== v) : [...T.points, v];
      T.points = TAP_POINTS.map(([x]) => x).filter((x) => next.includes(x));
      writeCfg(node);
      render(node);
    };
    chips.appendChild(b);
  }
  row.appendChild(chips);
  card.appendChild(row);
  // BURN CHECK: one line on this log per render, the share clipped to pure white or
  // black, and a warning past a tenth. Off by default.
  {
    const brow = el("div", "rn-ws-row");
    const bsw = el("button", "rn-ws-sw" + (cfg.burn_check ? " on" : ""));
    bsw.dataset.choice = "burn_check";
    bsw.title = "After each render, note on this log how much of the picture is clipped to "
              + "pure white or black. A few percent is normal; past a tenth the line says "
              + "the render may be burned and points at the sampler and scheduler. Anime "
              + "renders clip their highlights on purpose, so read it as a hint.";
    bsw.onclick = () => { cfg.burn_check = !cfg.burn_check; writeCfg(node); render(node); };
    brow.append(bsw, el("span", "rn-ws-swlabel", "Burn check"));
    card.appendChild(brow);
  }
  // THE BUILT-IN DETAILER'S OWN SWITCH, the same one as the Taps button on its page:
  // its input, a frame after every pass and its output. It lived only on the
  // Detailer page, so a strip with the Workspace taps on still showed no passes
  // (you, 2026-09-25).
  const D = (cfg.detailer && typeof cfg.detailer === "object") ? cfg.detailer : (cfg.detailer = {});
  const brow = el("div", "rn-ws-row");
  const bsw = el("button", "rn-ws-sw" + (D.taps ? " on" : ""));
  bsw.dataset.choice = "det_taps";
  bsw.title = "The built-in Detailer's taps: its input, a frame after every pass and its "
            + "output. The same switch as the Taps button on the Detailer page.";
  bsw.onclick = () => {
    D.taps = !D.taps;
    if (D.taps && D.tap_px === undefined) D.tap_px = T.px;
    writeCfg(node);
    render(node);
  };
  brow.append(bsw, el("span", "rn-ws-swlabel rn-run-tapname", "Detailer"),
              el("span", "rn-ws-note", "Its input, every pass and its output"));
  card.appendChild(brow);
  // each Detailer's own switch, written into that node's settings
  const dets = allNodes(app.graph).filter((n) => DETAILER_TYPES.has(n.type));
  for (const d of dets) {
    const w = d.widgets?.find((x) => x.name === "config");
    let dc = {};
    try { dc = JSON.parse(w?.value || "{}"); } catch (e) { dc = {}; }
    const drow = el("div", "rn-ws-row");
    const dsw = el("button", "rn-ws-sw" + (dc.taps ? " on" : ""));
    dsw.dataset.detailer = String(d.id);
    dsw.title = "The Detailer's own taps: its input, a frame after every pass, its output.";
    dsw.onclick = () => {
      dc.taps = !dc.taps;
      if (w) w.value = JSON.stringify(dc);
      d.graph?.setDirtyCanvas?.(true, false);
      d._rnAdvRender?.();
      render(node);
    };
    drow.append(dsw, el("span", "rn-ws-swlabel rn-run-tapname",
                        d.title && d.title !== "RedNode Studio Detailer" ? d.title : `Detailer ${d.id}`),
                el("span", "rn-ws-note", "Its input, every pass and its output"));
    card.appendChild(drow);
  }
  const nTaps = liveNodes().filter((n) => n.type === "RedNodeStageTap").length;
  card.appendChild(el("div", "rn-ws-note",
    (nTaps ? `${nTaps} Stage Tap node${nTaps === 1 ? "" : "s"} in the workflow also record. ` : "")
    + "Taps show after the next run. A RedNode Stage Tap node can photograph any other "
    + "point of the graph. Each pass is decoded through the rig's VAE so it looks like "
    + "the finished picture, which costs a fraction of a second per pass."));
  return card;
}

// ---- what this workflow will run -------------------------------------------------
const PASS_LABEL = (i, latent) => `Pass ${i} · ${i > 1 ? "Refine" : latent ? "Generate" : "Img2Img"}`;

export function plannedStages(node, cfg) {
  const out = [];
  const tabs = cfg.tabs || {};
  // AN UPSCALE RUN HAS ITS OWN SHAPE. It renders nothing, so the ordinary plan
  // sat there with Encode, the passes and Decode all at waiting for stages that
  // never fire (the user, 2026-09-20). The tab says when one of its runs is in
  // flight and the plan follows it.
  if (node?._rnRunKind === "upscale") {
    const U = cfg.upscale || {};
    const A = U.after || {};
    if (U.pre_size) out.push(["resize", "Resize"]);
    if (U.stage?.type !== "none") {
      out.push(["upscale", "Upscale"]);
    } else if (!U.pre_size) {
      out.push(["upscale", "Pass through"]);
    }
    if (!A.manual) {
      if (A.detailer) out.push(["detailer", "Detailer"]);
      if (A.post) out.push(["post", "Post FX"]);
      if (A.save) out.push(["save", "Save"]);
    }
    return out;
  }
  const captions = Object.values(tabs).some((t) => t?.on && t.auto?.on
    && (t.images?.length || 0) > 0);
  if (captions) out.push(["captions", "Captions"]);
  const internal = cfg.models?.sampler_mode === "internal";
  const I = tabs.i2i || {};
  const i2iRun = I.on && !I.prompt_only && ((I.images?.length || 0) > 0 || I.canvas !== "gallery"
                                            || !!overrideEntryFor(cfg, "i2i"));
  // THE EDITOR'S SOURCE STAGES, in the order workspace.py runs them, on the Editor's
  // own picture. They need that picture, not Img2Img; their result IS the output, so
  // with the built-in sampler no encode, pass or decode follows them.
  const RA = I.reangle || {};
  // a shelf override on the Tools source is the picture, and turns the on stages
  // onto it for the run (apply_shelf_override), so the plan says the same
  const ovr = !!overrideEntryFor(cfg, "editor_src");
  const ovrTurn = ovr && !overrideEntryFor(cfg, "i2i");   // Img2Img ticked too: the render is the shelf picture
  const edPic = ovr || (tabs.editor_src?.images?.length || 0) > 0;
  const onSrc = (X) => !!(X?.on && (ovrTurn || (X.target || "source") === "source"));
  const edRuns = edPic && [RA, I.realism, I.swap].some(onSrc);
  if (edPic && onSrc(RA)) out.push(["reangle", "Re-angle"]);
  if (edPic && onSrc(I.realism)) out.push(["realism", "Re-render"]);
  if (edPic && onSrc(I.swap)) out.push(["swap", "Swap"]);
  if (internal && edRuns) {
    // nothing: the edited picture is the render
  } else if (internal) {
    out.push(["encode", "Encode"]);
    const n = Math.max(1, Math.round(Number(i2iRun ? I.passes : cfg.latent?.passes) || 1));
    for (let i = 1; i <= n; i++) out.push([`pass${i}`, PASS_LABEL(i, !i2iRun)]);
    out.push(["decode", "Decode"]);
  } else {
    // the Workspace itself renders nothing on External sampler; without this the
    // pipeline was just empty, with no reason
    out.push(["external", "Render"]);
  }
  // a swap on the render runs whatever the pass mode (workspace.py swaps the
  // finished render), so Prompt only does not stand it down
  if (RA.on && RA.target === "render" && !ovrTurn) {
    out.push(["reangle", "Re-angle"]);
    if (RA.polish !== false && internal) out.push(["reangle_polish", "Re-angle polish"]);
  }
  if (I.realism?.on && I.realism.target === "render" && !ovrTurn) out.push(["realism", "Re-render"]);
  const SW = tabs.i2i?.swap || {};
  if (SW.on && SW.target === "render" && !ovrTurn) {
    out.push(["swap", "Swap"]);
    if (SW.polish !== false && internal) out.push(["swap_polish", "Swap polish"]);
  }
  const types = new Set(liveNodes().map((n) => n.type));
  const detOn = !!(cfg.detailer_on && (cfg.detailer?.stages || []).some((s) => s.on && s.type !== "title"));
  const postOn = cfg.post_on !== false && Object.values(cfg.post || {}).some((f) => f?.on);
  if (detOn || [...DETAILER_TYPES].some((t) => types.has(t))) out.push(["detailer", "Detailer"]);
  if (postOn || types.has("RedNodePostProcess")) out.push(["post", "Post FX"]);
  if (cfg.save_on || types.has("RedNodeSave")) out.push(["save", "Save"]);
  return out;
}

// ---- jumping to where a thing is set ----------------------------------------------
// A pipeline box or a log line opens the page of the workspace that decides it:
// the encode is the Prompts tab, a pass is the Passes page, a caption is that
// tab's Auto prompt, a rig is the Models tab.
export function goTo(node, t) {
  if (!t) return;
  // the editing stages and Upscale moved to the Editor tab; a link written for
  // their old home still lands on the right page
  if (t.tab === "i2i" && EDITOR_SUB_IDS.includes(t.sub)) t = { ...t, tab: "editor" };
  if (t.tab === "upscale") t = { tab: "editor", sub: "upscale" };
  // Realism is the Re-render tab, the Moodboard is a Krea 2 Identity page (2026-09-25)
  if ((t.tab === "i2i" || t.tab === "editor") && t.sub === "realism") t = { tab: "rerender" };
  if (t.tab === "moodboard") t = { tab: "identity", sub: "moodboard", mb: t.sub };
  const p = (node.properties ||= {});
  node._rnTab = t.tab;
  p.rn_tab = t.tab;
  if (t.tab === "i2i") {
    node._rnI2iSub = t.sub || "source"; p.rn_i2i_sub = node._rnI2iSub;
    if (t.auto) { node._rnI2iAuto = t.auto; p.rn_i2i_auto = t.auto; }
    if (t.side) { node._rnTextSide = t.side; p.rn_text_side = t.side; }
  } else if (t.tab === "editor") {
    node._rnEdSub = t.sub || "reangle"; p.rn_editor_sub = node._rnEdSub;
  } else if (t.tab === "latent") {
    node._rnLatSub = t.sub || "canvas"; p.rn_latent_sub = node._rnLatSub;
  } else if (t.tab === "identity") {
    node._rnIdSub = t.sub || "subject"; p.rn_identity_sub = node._rnIdSub;
    if (t.inner) { (node._rnIdInner ||= {})[node._rnIdSub] = t.inner; p["rn_identity_" + node._rnIdSub] = t.inner; }
    if (t.sub === "moodboard") { node._rnMbSub = t.mb || "gallery"; p.rn_moodboard_sub = node._rnMbSub; }
  } else if (t.tab === "moodboard") {
    node._rnMbSub = t.sub || "gallery"; p.rn_moodboard_sub = node._rnMbSub;
  } else if (t.tab === "run") {
    node._rnRunSub = t.sub || "run"; p.rn_run_sub = node._rnRunSub;
  }
  render(node);
}

export const autoPageOf = (tabName) => (
  tabName === "subject" || tabName === "scene" ? { tab: "identity", sub: tabName, inner: "auto" }
  : tabName === "moodboard" ? { tab: "identity", sub: "moodboard", mb: "auto" }
  : tabName === "i2i" ? { tab: "i2i", sub: "auto", auto: "i2i" }
  : tabName.startsWith("text_") ? { tab: "i2i", sub: "auto", auto: "text", side: tabName }
  : null);

function passesPage(cfg) {
  const I = cfg.tabs?.i2i || {};
  const i2iRun = I.on && !I.prompt_only && ((I.images?.length || 0) > 0 || I.canvas !== "gallery"
                                            || !!overrideEntryFor(cfg, "i2i"));
  return i2iRun ? { tab: "i2i", sub: "passes" } : { tab: "latent", sub: "passes" };
}

/** WHERE THE RUN IS, as the rail sees it: the tab (and page) whose stage is
 *  running now, and the tabs whose stages have finished this run. The pipeline
 *  strip on the Run tab says the same thing; this is the same answer for the
 *  rail, so a run can be followed from any tab (you, 2026-09-25). */
export function railRunState(cfg) {
  const target = (key) => {
    if (key === "upscale") return { tab: "editor", sub: "upscale" };
    const t = jumpForStage(key, cfg || {});
    if (!t) return null;
    // the Tools pages were once the Img2Img tab's; the rail lists them under Tools
    if (t.tab === "i2i" && ["reangle", "swap", "upscale", "converter"].includes(t.sub)) {
      return { tab: "editor", sub: t.sub };
    }
    return t;
  };
  const ran = new Set();
  if (RUN.status === "running" || RUN.stages.size) {
    for (const [k, s] of RUN.stages) {
      if (s.state === "done" || s.state === "cached") { const t = target(k); if (t) ran.add(t.tab); }
    }
  }
  const now = RUN.status === "running" && RUN.running ? target(RUN.running) : null;
  return { now, ran, running: RUN.status === "running" };
}

export function jumpForStage(key, cfg) {
  if (key === "captions") {
    const first = ["subject", "scene", "moodboard", "i2i", "text_style", "text_subject", "text_scene"]
      .find((n) => cfg.tabs?.[n]?.on && cfg.tabs[n].auto?.on && (cfg.tabs[n].images?.length || 0) > 0);
    return autoPageOf(first || "i2i");
  }
  if (key === "encode") return { tab: "prompts" };
  if (/^pass\d+$/.test(key)) return passesPage(cfg);
  if (key === "decode" || key === "external" || key.startsWith("rig:")) return { tab: "models" };
  if (key === "swap" || key === "swap_polish") return { tab: "i2i", sub: "swap" };
  if (key === "realism") return { tab: "rerender" };
  if (key === "reangle" || key === "reangle_polish") return { tab: "i2i", sub: "reangle" };
  if (key === "paint") return { tab: "paint" };
  if (key === "detailer") return { tab: "detailer" };
  if (key === "post") return { tab: "post" };
  if (key === "save") return { tab: "run", sub: "save" };
  return null;
}

export const CAPTION_TABS = [["Subject", "subject"], ["Scene", "scene"], ["Krea 2 Moodboard", "moodboard"],
                      ["Img2Img", "i2i"], ["Image to text Style", "text_style"],
                      ["Image to text Subject", "text_subject"], ["Image to text Scene", "text_scene"]];

export function jumpForLine(text, cfg) {
  const t = String(text || "");
  const cap = CAPTION_TABS.find(([label]) => t.startsWith(label + " caption"));
  if (cap) return autoPageOf(cap[1]);
  if (/^Captions /.test(t)) return jumpForStage("captions", cfg);
  if (/^Encode /.test(t)) return { tab: "prompts" };
  if (/^Pass \d+/.test(t)) return passesPage(cfg);
  if (/^Decode /.test(t)) return { tab: "models" };
  if (/^Swap /.test(t)) return { tab: "i2i", sub: "swap" };
  if (/^Re-angle /.test(t)) return { tab: "i2i", sub: "reangle" };
  if (/^Paint[ :]/.test(t)) return { tab: "paint" };
  if (/^Detailer/.test(t)) return { tab: "detailer" };
  if (/^Post FX/.test(t)) return { tab: "post" };
  if (/^Save /.test(t)) return { tab: "run", sub: "save" };
  if (/^Load Rig|loaded from disk|already in RAM|dropped from RAM|^Rig /.test(t)) return { tab: "models" };
  if (/Text encoder|^VAE|^Krea 2|loaded \(|unloaded \(/.test(t)) return { tab: "models" };
  if (/^Draft is on/.test(t)) return { tab: "detailer" };
  return null;
}

// ---- the tab ---------------------------------------------------------------------
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};

/** THE WHOLE OF WHAT A LOG LINE CARRIES, big enough to read and take away.
 *
 *  An Image to Text pass reads a paragraph off the picture and the log can only
 *  hold a line of it. This is where the rest of it lives. The box is a real
 *  textarea, so selecting half of it, dragging it into a prompt box and Ctrl+A
 *  all behave the way they do everywhere else; it is read-only because the pass
 *  has already handed these words on, and editing them here would change nothing.
 */
export function promptSheet(data) {
  const text = String(data?.prompt || "");
  if (!text) return null;
  const ov = el("div", "rn-run-textov");
  const panel = el("div", "rn-run-textpanel");
  const head = el("div", "rn-run-texthead");
  head.append(el("span", "t", data.title || "Image to Text"),
              el("span", "w", data.what ? `Read ${data.what}` : ""));
  const box = document.createElement("textarea");
  box.className = "rn-run-textbox";
  box.readOnly = true;
  box.value = text;
  const row = el("div", "rn-run-textrow");
  const copy = el("button", "rn-ws-btn rn-run-textcopy", "Copy");
  copy.onclick = () => {
    try { box.select?.(); } catch (err) { /* nothing to select is not a failure */ }
    navigator.clipboard?.writeText?.(text);
    copy.textContent = "Copied";
    setTimeout(() => { copy.textContent = "Copy"; }, 1200);
  };
  const close = el("button", "rn-ws-btn rn-run-textclose", "Close");
  const shut = () => { ov.remove(); window.removeEventListener("keydown", esc, true); };
  const esc = (e) => { if (e.key === "Escape") shut(); };
  close.onclick = shut;
  row.append(el("span", "n", `${text.length} characters`), copy, close);
  panel.append(head, box, row);
  ov.appendChild(panel);
  // the panel keeps its own clicks: only the dark around it closes the sheet
  panel.addEventListener("pointerdown", (e) => e.stopPropagation());
  ov.addEventListener("pointerdown", (e) => { if (e.target === ov) shut(); });
  window.addEventListener("keydown", esc, true);
  document.body.appendChild(ov);
  box.focus?.();
  return ov;
}

export async function queueWorkflow(btn) {
  btn.disabled = true;
  try {
    const cmd = app.extensionManager?.command;
    if (cmd?.execute) await cmd.execute("Comfy.QueuePrompt");
    else if (typeof app.queuePrompt === "function") await app.queuePrompt(0, 1);
    else throw new Error("this ComfyUI has no queue command the tab can use");
  } catch (e) {
    alert(`Could not queue: ${e.message}`);
  } finally {
    btn.disabled = false;
  }
}

export const RUN_SUBS = [
  // "Live", not "Run": the tab is Run, and a page called Run under a tab called
  // Run under a title reading Run said nothing (you, 2026-09-25). This page is
  // the run as it happens.
  ["run", "LIVE", "Queue the workflow and watch the stages, the picture and the memory."],
  // REVIEW CARRIES THE STAGES: the finished pictures first, and under them what
  // the taps photographed on the way, so one page reads the run start to finish
  // (you, 2026-09-25). A saved "stages" page opens here.
  ["review", "REVIEW", "Every finished picture from this Workspace's runs, newest first, "
                       + "and under them what each Stage Tap and the Detailer's taps "
                       + "photographed in the last run, with a wipe to compare two."],
  ["save", "SAVE", "Where and how the Workspace files each finished picture."],
];

// A stand-in node for a panel hosted on the Workspace: its config widget reads and
// writes one key of the Workspace's settings, so the panel's own code saves there.
export function configHost(node, key, type) {
  node._rnHosts ||= {};
  const h = (node._rnHosts[key] ||= { id: node.id, type });
  node.properties ||= {};
  const pk = `rn_${key}_panel`;
  node.properties[pk] ||= {};
  h.properties = node.properties[pk];
  h.graph = node.graph;
  h.size ||= [640, 480];
  h.computeSize ||= () => h.size;
  h.setSize ||= () => {};
  h.widgets = [{
    name: "config",
    get value() { return JSON.stringify(node._rnCfg?.[key] || {}); },
    set value(v) {
      try { node._rnCfg[key] = JSON.parse(v || "{}"); } catch (e) { return; }
      writeCfg(node);
      // the page that hosts the panel may keep a summary of it (the Detailer's
      // pass count) that reads from the settings just written
      if (typeof h.afterWrite === "function") h.afterWrite();
    },
  }];
  return h;
}

export function runTabBody(node, body) {
  listenRun();
  const props = (node.properties ||= {});
  let sub = node._rnRunSub || props.rn_run_sub || "run";
  if (sub === "stages") sub = "review";           // the Stages page lives under Review now
  if (!RUN_SUBS.some(([id]) => id === sub)) sub = "run";
  node._rnRunSub = sub;
  const strip = el("div", "rn-ws-sub");
  strip.dataset.rnbar = "1";
  strip.classList.add("rn-barstrip");
  for (const [id, label, tip] of RUN_SUBS) {
    const b = el("button", "rn-ws-subt" + (id === sub ? " cur" : ""));
    b.dataset.sub = id;
    b.title = tip;
    // each light says its page is doing something: a run going, taps on, filing on
    const cfg0 = node._rnCfg || {};
    const lit = id === "run" ? RUN.status === "running"
      : id === "save" ? !!cfg0.save_on
      : id === "review" ? !!(cfg0.taps?.on && (cfg0.taps.points || []).length)
      : false;
    const lt = el("span", "lt" + (lit ? " on" : ""));
    b.append(lt, el("span", "", label));
    b.onclick = () => { node._rnRunSub = id; props.rn_run_sub = id; render(node); };
    strip.appendChild(b);
  }
  body.appendChild(strip);
  if (sub === "review") {
    const host = el("div");
    body.appendChild(host);
    mountReviewPanel(reviewHost(node), host);
    // THE STAGES, under the pictures: the taps card, then the Stage View strip
    const sh = el("div", "rn-ws-sub2head");
    sh.dataset.section = "stages";
    sh.textContent = "STAGES";
    sh.title = "What each Stage Tap and the Detailer's taps photographed in the last run, "
             + "with a wipe to compare two.";
    body.appendChild(sh);
    body.appendChild(tapsCard(node));
    const shost = el("div");
    body.appendChild(shost);
    mountStagePanel(stageHost(node), shost);
    return;
  }
  if (sub === "save") {
    const cfg = node._rnCfg;
    const bar = el("div", "rn-ws-status");
    const on = el("button", "rn-ws-sw" + (cfg.save_on ? " on" : ""));
    on.dataset.choice = "save_on";
    on.title = cfg.save_on
      ? "The Workspace files every finished picture with these settings. Click to stop."
      : "Off: nothing is filed by the Workspace. A RedNode Save node on the canvas still files.";
    on.onclick = () => { cfg.save_on = !cfg.save_on; writeCfg(node); render(node); };
    bar.append(on, el("span", "nm", "Save"),
               el("span", "rn-ws-chip", cfg.save_on ? "Files each finished picture" : "Off"));
    body.appendChild(bar);
    const host = el("div");
    body.appendChild(host);
    mountSavePanel(configHost(node, "save", "RedNodeSave"), host);
    return;
  }
  runPage(node, body);
}

function runPage(node, body) {
  const cfg = node._rnCfg;
  // THE RUNS COLUMN, down the left of the whole page: this session's runs as
  // pictures, each with its own line under it, always open and scrolling on its
  // own (you, 2026-09-23). It used to be a fold under the log, which meant the
  // runs were both hidden and a page away from the picture they belong to.
  const shell = el("div", "rn-run-shell");
  const side = el("div", "rn-run-side");
  side.appendChild(el("div", "ch", "RUNS"));
  const histList = el("div", "rn-run-hist");
  side.appendChild(histList);
  const root = el("div", "rn-run");
  node._rnRunGen = (node._rnRunGen || 0) + 1;
  const view = { node, root, refs: {}, gen: node._rnRunGen };

  // TOP ROW: Full or Draft, the VRAM limit, the run's facts on the right. Generate
  // is not here any more: it sits in the page bar above, where every page keeps it
  // (you, 2026-09-23). The folder batch below stays, because it queues something
  // else: one run per picture in the folder.
  const top = el("div", "rn-ws-card rn-run-top");
  // THE FOLDER BATCH, here too, when Img2Img is on and its source is the folder.
  // Generate above queues the workflow ONCE, which is one picture however many
  // are in the folder, so without this the Run page cannot start the thing the
  // Img2Img tab is set up to do (the user, 2026-09-20).
  const i2iOn = !!cfg.tabs?.i2i?.on;
  const bst = batchState(node, "i2i");
  const batchGo = (i2iOn && sourceView(node, "i2i") === "batch" && bst.files.length)
    ? el("button", "rn-run-go rn-run-go-batch", `Add Batch To Queue (${bst.sel?.size || bst.files.length})`)
    : null;
  if (batchGo) {
    batchGo.title = "Add the Img2Img folder to its Queue, one run per picture, with the settings as they are now. "
                  + "Generate beside it renders once, from the gallery.";
    batchGo.onclick = () => queueAdd(node, "i2i", i2iQueueSpec,
                                     bst.sel?.size ? [...bst.sel].sort((a, b) => a - b) : bst.files.map((_, i) => i))
      .catch((e) => alert(`Add To Queue failed: ${e.message}`));
  }
  const mode = el("div", "rn-ws-seg rn-ws-switch rn-run-mode");
  mode.dataset.choice = "draft";
  for (const [v, label, tip] of [
    [false, "Full", "The whole chain: the render, the Detailer passes and Post FX."],
    [true, "Draft", "The base render alone: the Detailer and Post FX pass the picture "
                    + "through, so a seed is cheap to judge."],
  ]) {
    const b = el("button", "rn-ws-segb" + (!!cfg.draft === v ? " on" : ""), label);
    b.title = tip;
    b.onclick = () => { if (!!cfg.draft !== v) { cfg.draft = v; writeCfg(node); render(node); } };
    mode.appendChild(b);
  }
  const tierWrap = el("label", "rn-run-tier");
  tierWrap.appendChild(el("span", "rn-ws-note", "VRAM limit"));
  const tier = el("select", "rn-ws-res");
  tier.dataset.choice = "vram_gb";
  for (const [v, label] of [[0, "Free range"], [32, "32 GB+ card"], [24, "24 GB card"],
                            [16, "16 GB card"],
                            [12, "12 GB card"], [8, "8 GB card"]]) {
    const o = el("option", "", label);
    o.value = String(v);
    o.selected = (cfg.vram_gb || 0) === v;
    tier.appendChild(o);
  }
  tier.title = "Your card's VRAM. The run is kept half a GB under it, the expensive "
             + "dials are held to what that card can take, and Hold decides whether "
             + "ComfyUI keeps the rest of the card free. Free range lifts it all.";
  tier.onchange = () => {
    cfg.vram_gb = parseInt(tier.value, 10) || 0;
    cfg.vram_tier = VRAM_TIER_FOR[cfg.vram_gb] || "high";
    writeCfg(node);
    render(node);
  };
  tierWrap.appendChild(tier);
  if (cfg.vram_gb) {
    const lim = cfg.vram_gb - HEADROOM_GB;
    const hold = el("div", "rn-ws-seg rn-ws-switch rn-run-hold");
    hold.dataset.choice = "vram_hold_mode";
    for (const [v, label, tip] of [
      ["auto", "Auto", `Holds only when the estimated peak is over ${lim} GB, so a run that `
                       + "fits keeps its speed."],
      ["on", "On", `Always holds under ${lim} GB: ComfyUI keeps the rest of the card free, `
                   + "a model that does not fit loads in part, and the text encoder leaves "
                   + "the card before sampling. Slower."],
      ["off", "Off", "Never holds: the limit only holds the dials down, and the models load "
                     + "whole."],
    ]) {
      const b = el("button", "rn-ws-segb" + ((cfg.vram_hold_mode || "auto") === v ? " on" : ""),
                   label);
      b.title = tip;
      b.onclick = () => { cfg.vram_hold_mode = v; writeCfg(node); render(node); };
      hold.appendChild(b);
    }
    tierWrap.append(el("span", "rn-ws-note", "Hold"), hold);
  }
  const facts = el("div", "rn-run-facts");
  view.refs.facts = facts;
  if (batchGo) top.append(batchGo);
  top.append(mode, tierWrap, facts);
  root.appendChild(top);
  const banner = el("div", "rn-ws-card rn-run-past");
  const bannerText = el("span", "tx");
  const liveBtn = el("button", "rn-ws-btn rn-run-live", "Back to live");
  liveBtn.title = "Show the run happening now.";
  liveBtn.onclick = () => { node._rnRunSheet = null; refreshAll(); };
  banner.append(bannerText, liveBtn);
  root.appendChild(banner);
  view.refs.banner = banner;
  view.refs.bannerText = bannerText;
  const probs = setupProblems(node, cfg) || [];
  if (probs.length) {
    const pc = el("div", "rn-ws-card rn-ws-note rn-ws-peoplewarn rn-run-probs");
    pc.textContent = probs.join(" ");
    root.appendChild(pc);
  }

  // PIPELINE
  const pipe = el("div", "rn-ws-card rn-run-pipe");
  pipe.appendChild(el("div", "ch", "PIPELINE"));
  const boxes = el("div", "rn-run-boxes");
  pipe.appendChild(boxes);
  // VRAM, under the stages it belongs to: what the run needs, against the card
  const estCard = el("div", "rn-run-estcard");
  estCard.dataset.est = "1";
  estCard._rnWrite = () => writeCfg(node);   // the fold choice is saved with the config
  pipe.appendChild(estCard);
  view.refs.est = estCard;
  fetchEstimate(node, estCard);
  // the measured peak beside the estimate, so the two can be compared
  const estMeasured = el("div", "rn-ws-note rn-run-estmeasured");
  pipe.appendChild(estMeasured);
  view.refs.estMeasured = estMeasured;
  view.refs.boxes = boxes;
  root.appendChild(pipe);

  // PICTURE and MEMORY side by side
  const cols = el("div", "rn-run-cols");
  const pic = el("div", "rn-ws-card rn-run-pic");
  pic.appendChild(el("div", "ch", "LIVE PICTURE"));
  // BEFORE / AFTER POST, only when Save kept the picture as it went into Post FX.
  // Same run, same frame, two versions: this is the comparison that says whether the
  // grade helped, and it was only reachable by opening the two saved files.
  const postSeg = el("div", "rn-ws-seg rn-run-postseg");
  postSeg.dataset.choice = "run_show_post";
  for (const [value, label, tip] of [
    ["raw", "Raw", "The model's own output, before the Editor's edits, the Detailer and Post FX. "
                   + "Kept only while Also: raw output is on, on the Save tab."],
    ["before", "Before Post", "The same picture as it went into Post FX. Kept only while "
                              + "Also: before Post FX is on, on the Save tab."],
    ["after", "After Post", "The finished picture, Post FX and all."],
  ]) {
    const b = el("button", "rn-ws-segb", label);
    b.title = tip;
    b.dataset.value = value;
    b.onclick = () => { node._rnRunShowStage = value; refreshAll(); };
    postSeg.appendChild(b);
  }
  view.refs.postSeg = postSeg;
  const img = el("img", "rn-run-img");
  img.alt = "";
  // the Review entry of the run on show: the newest for the live run, the one
  // with its prompt id for a past one (gone once the Review has dropped it)
  const entryAt = () => {
    const hist = node.properties?.rn_run_review?.rn_review || [];
    const S = shownSheet(node);
    if (!S.past) return hist.length ? 0 : -1;
    return S.promptId ? hist.findIndex((e) => e.prompt === S.promptId) : -1;
  };
  const showBig = () => {
    const S = shownSheet(node);
    const at = entryAt();
    const stage = node._rnRunShownStage || "after";
    if (S.final && stage !== "after") {
      // Raw or Before Post: that version's own Review room, with its history
      const host = versionHost(node, stage);
      const hist = host.properties.rn_review;
      const i = hist.findIndex((x) => x.prompt && x.prompt === S.promptId);
      if (i >= 0) {
        host._rnView = i;
        host._rnSlot = 0;
        host._rnSlotFor = i;
        reviewFullscreen(host);
        return;
      }
      // the live run before it joins the history: a plain full screen of it
      const ov = el("div", "rn-run-fsov");
      ov.style.cssText = "position:fixed;inset:0;z-index:10050;background:#0c0d10ee;"
        + "display:flex;align-items:center;justify-content:center;cursor:zoom-out";
      const big = el("img");
      big.src = stage === "raw" ? S.raw : S.before;
      big.style.cssText = "max-width:96vw;max-height:96vh;object-fit:contain";
      ov.append(big, el("div", "rn-run-fscap", runCaption(S, stage)));
      ov.addEventListener("pointerdown", () => ov.remove());
      document.body.appendChild(ov);
      return;
    }
    if (S.final && at >= 0) {
      const host = reviewHost(node);
      host._rnView = at;
      host._rnSlot = S.finalIdx;             // the frame in view here is the one shown big
      host._rnSlotFor = at;
      reviewFullscreen(host);
      return;
    }
    const src = S.final || S.frame?.src;
    if (!src) return;
    // A FRAME STILL FORMING: a plain full screen of it, and a LIVE one. The live
    // frame is a small preview, so it is shown at most of the screen's height
    // rather than at its own few hundred pixels; the page's refresh keeps its
    // source current, and when the run finishes the finished picture takes over
    // at its own size, without closing and opening the view again (you,
    // 2026-09-25).
    const ov = el("div", "rn-run-fsov");
    ov.style.cssText = "position:fixed;inset:0;z-index:10050;background:#0c0d10ee;"
      + "display:flex;align-items:center;justify-content:center;cursor:zoom-out";
    const big = el("img");
    big.src = src;
    big.style.cssText = "max-width:96vw;max-height:96vh;object-fit:contain"
      + (S.final ? "" : ";height:82vh");
    ov.appendChild(big);
    ov.addEventListener("pointerdown", () => { ov.remove(); node._rnRunFsLive = null; });
    node._rnRunFsLive = { ov, big };
    document.body.appendChild(ov);
  };
  img.addEventListener("error", () => {
    const full = img.dataset.full;
    if (full && img.src !== full && img.dataset.want) { img.dataset.want = ""; img.src = full; }
  });
  img.style.cursor = "zoom-in";
  img.addEventListener("click", showBig);
  img.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    e.stopPropagation();
    const S = shownSheet(node);
    const at = entryAt();
    const entry = at >= 0 ? node.properties.rn_run_review.rn_review[at] : null;
    if (!S.final || !entry) return;
    reviewMenu(reviewHost(node), entry, at, e, S.finalIdx,
               { compact: true, fullscreen: showBig, onSaved: () => { forgetSaved(S); refreshAll(); },
                 stage: SAVE_STAGE[node._rnRunShownStage || "after"],
                 postNow: (f) => postFinishedPicture(node, { ...f }) });
  });
  // S keeps the run on show, or puts it back with the drafts
  node._rnKeepChanged = () => { SAVED.clear(); refreshAll(); };
  const keepPic = () => {
    const S = shownSheet(node);
    const at = entryAt();
    const entry = at >= 0 ? node.properties.rn_run_review.rn_review[at] : null;
    if (!S.final || !entry) return false;
    keepToggle(entry, S.finalIdx || 0, SAVE_STAGE[node._rnRunShownStage || "after"])
      .then(() => { forgetSaved(S); refreshAll(); });
  };
  panelHotkey(pic, "s", keepPic);
  panelHotkey(pic, "k", keepPic);
  const picEmpty = el("div", "rn-ws-note rn-run-picempty", "The picture appears here while it renders.");
  const picLabel = el("div", "rn-run-piclabel");
  // a batch: every finished frame as a thumbnail under the picture; click one to
  // put it up, the Review's strip in miniature
  const strip = el("div", "rn-run-strip");
  const picFoot = el("div", "rn-run-picfoot");
  const picSave = el("span", "rn-run-picsave");
  const capRow = el("div", "rn-run-caprow");
  capRow.append(picLabel, picSave);
  picFoot.append(capRow, postSeg);
  view.refs.picSave = picSave;
  pic.append(img, picEmpty, picFoot, strip);
  view.refs.strip = strip;
  view.refs.img = img;
  view.refs.picEmpty = picEmpty;
  view.refs.picLabel = picLabel;
  const mem = el("div", "rn-ws-card rn-run-mem");
  mem.appendChild(el("div", "ch", "VRAM"));
  const chart = el("canvas", "rn-run-chart");
  chart.height = 260;
  const memLine = el("div", "rn-ws-note rn-run-memline");
  const legend = el("div", "rn-run-legend");
  for (const [cls, text] of [["use", "In use"], ["load", "Model loaded"],
                             ["unload", "Model unloaded"], ["cap", "Card size"],
                             ["tgt", "VRAM limit"]]) {
    const k = el("span", "k " + cls);
    k.appendChild(el("i"));
    k.appendChild(document.createTextNode(text));
    legend.appendChild(k);
  }
  const onCard = el("div", "rn-run-oncard");
  const onCardHead = el("div", "rn-run-sub", "ON THE CARD NOW");
  mem.append(chart, memLine, legend, onCardHead, onCard);
  view.refs.onCardHead = onCardHead;
  view.refs.chart = chart;
  view.refs.memLine = memLine;
  view.refs.onCard = onCard;
  cols.append(pic, mem);
  root.appendChild(cols);

  // WHAT'S HAPPENING
  const logCard = el("div", "rn-ws-card rn-run-logcard");
  logCard.appendChild(el("div", "ch", "WHAT'S HAPPENING"));
  const log = el("div", "rn-run-log");
  logCard.appendChild(log);
  view.refs.log = log;
  root.appendChild(logCard);
  view.refs.histList = histList;
  const keepRun = () => {
    const b = histList.querySelector(".rn-run-histitem:hover");
    const sheet = b?._rnSheet;
    if (!sheet?.promptId) return false;
    const hist = node.properties?.rn_run_review?.rn_review || [];
    const at = hist.findIndex((x) => x.prompt === sheet.promptId);
    if (at < 0) return false;
    keepToggle(hist[at], sheet.finalIdx || 0).then(() => { forgetSaved(sheet); refreshAll(); });
  };
  panelHotkey(histList, "s", keepRun);
  panelHotkey(histList, "k", keepRun);
  view.refs.side = side;

  shell.append(side, root);
  body.appendChild(shell);
  // one view per node: a re-render replaces the last one
  for (const v of [...views]) if (v.node === node) views.delete(v);
  views.add(view);
  refresh(view);
}

const STATE_TEXT = { waiting: "Waiting", start: "Running", progress: "Running", done: "Done",
                     skip: "Skipped", error: "Failed", notrun: "Not run", cached: "Reused" };

/** The pipeline as rows, for anywhere that wants to show it.
 *
 *  Exported so the Upscale tab can carry the same strip: two readings of the same
 *  run, computed twice, would disagree the moment one of them was forgotten.
 */
export function runStageRows(node, forceKind) {
  if (!forceKind) return stageRows(node);
  // the Upscale tab's own strip is always about an upscale, running or not: an
  // idle one was showing Encode, the passes and Decode, which that tab never does
  const was = node._rnRunKind;
  node._rnRunKind = forceKind;
  try { return stageRows(node); } finally { node._rnRunKind = was; }
}

function stageRows(node) {
  const cfg = node._rnCfg;
  const S = shownSheet(node);
  // a past run: what it reported, in order; today's settings are not its plan.
  // A paint run too: it is the paint pass, not the render the plan describes
  if (S.past || S.paint) {
    return [...S.stages].map(([key, s]) => ({ key, label: s.label || key, s, state: s.state }));
  }
  const plan = plannedStages(node, cfg);
  const rows = plan.map(([key, label]) => ({ key, label }));
  // stages the server reported that the plan did not foresee
  for (const [key, s] of RUN.stages) {
    if (!rows.some((r) => r.key === key)) {
      const at = key.startsWith("pass") ? rows.findIndex((r) => r.key === "decode")
        : key.startsWith("rig:") ? rows.findIndex((r) => r.key === "encode" || r.key.startsWith("pass"))
        : -1;
      const row = { key, label: s.label || key };
      if (at >= 0) rows.splice(at, 0, row); else rows.push(row);
    }
  }
  const wsKeys = new Set(["captions", "encode", "decode"]);
  const EXTERNAL_WHY = "External sampler renders nothing here. Choose Built-in sampler "
                      + "on the Models tab, or take the picture from your own KSampler.";
  return rows.map((r) => {
    // never reported by the server: it names why the plan itself is empty, always
    if (r.key === "external") return { ...r, s: { why: EXTERNAL_WHY }, state: "skip" };
    const s = RUN.stages.get(r.key);
    let state = s?.state || "waiting";
    if (!s && RUN.cached && (wsKeys.has(r.key) || r.key.startsWith("pass"))) state = "cached";
    else if (!s && RUN.status !== "running" && RUN.status !== "idle") state = "notrun";
    else if (!s && cfg.draft && (r.key === "detailer" || r.key === "post")) state = "skip";
    return { ...r, s, state };
  });
}

// DRAFT OR FINAL: what the Save filed this run's picture as, when the Save tab splits
// drafts and keepers. null while unknown or when the split is off.
const SAVED = new Map();
// the Run page's versions as the Save names its copies
const SAVE_STAGE = { raw: "raw", before: "before_post", after: "" };
function savedState(S, stage = "") {
  const pid = S?.promptId;
  if (!pid || S.status !== "done") return null;
  const key = `${pid}:${S.finalIdx || 0}:${stage}`;
  const c = SAVED.get(key);
  const fresh = c && Date.now() - c.at < 4000;
  if (!fresh && !c?.pending) {
    SAVED.set(key, { ...(c || {}), pending: true, at: c?.at || 0 });
    const q = new URLSearchParams({ prompt_id: pid, index: String(S.finalIdx || 0) });
    if (stage) q.set("stage", stage);
    api.fetchApi(`/rednode/saved_for?${q}`).then((r) => r.json()).catch(() => ({}))
      .then((d) => {
        const ok = d?.found && !d.missing;
        const val = ok && d.kept ? "kept" : ok && d.split ? "draft" : null;
        const title = ok ? String(d.title || "") : "";
        const was = SAVED.get(key);
        SAVED.set(key, { at: Date.now(), val, title, pending: false });
        const moved = ok && repointSheet(S, stage, d);
        if (moved || val !== was?.val || title !== (was?.title || "")) refreshAll();
      });
  }
  return c?.val || null;
}
// KEEP MOVES THE FILE. A run remembers where its saved picture was; once Keep or
// Unkeep moves it between drafts and keepers that place is empty and the picture
// cannot load. The Save's answer says where it is now, and the run follows it.
function repointSheet(S, stage, d) {
  const file = { filename: String(d.name || ""), subfolder: String(d.subfolder || ""), type: "output" };
  if (!file.filename) return false;
  const same = (f) => f && f.type === "output" && f.filename === file.filename
                      && (f.subfolder || "") === file.subfolder;
  if (stage === "raw") {
    if (!S.rawFile || S.rawFile.type !== "output" || same(S.rawFile)) return false;
    S.rawFile = file; S.raw = viewUrl(file);
    return true;
  }
  if (stage === "before_post") {
    if (!S.beforeFile || S.beforeFile.type !== "output" || same(S.beforeFile)) return false;
    S.beforeFile = file; S.before = viewUrl(file);
    return true;
  }
  const i = S.finalIdx || 0;
  const cur = S.finalFiles?.[i];
  if (!cur || cur.type !== "output" || same(cur)) return false;
  S.finalFiles[i] = file;
  if (S.finals) S.finals[i] = viewUrl(file);
  S.final = viewUrl(file);
  return true;
}

const savedTitle = (S) => (S?.promptId && SAVED.get(`${S.promptId}:${S.finalIdx || 0}:`)?.title) || "";
// forget a run's saved state, every version, so the next draw asks again
const forgetSaved = (S) => {
  if (!S?.promptId) return;
  for (const k of [...SAVED.keys()]) if (k.startsWith(`${S.promptId}:`)) SAVED.delete(k);
};
// a run's kept versions for the runs column: "Kept Raw", "Kept BP", "Kept AP", or
// plain "Kept" for a run that saved only the finished picture
function keptMarks(S) {
  const has = { raw: !!S.rawFile, before: !!S.beforeFile, after: true };
  const multi = has.raw || has.before;
  const out = [];
  for (const [v, short] of [["raw", "Raw"], ["before", "BP"], ["after", "AP"]]) {
    if (!has[v]) continue;
    const st = savedState(S, SAVE_STAGE[v]);
    if (st === "kept") out.push(multi ? `Kept ${short}` : "Kept");
  }
  return out;
}
function saveBadge(state) {
  const b = el("span", `rn-run-savebadge ${state}`, state === "kept" ? "Kept" : "Draft");
  b.title = state === "kept" ? "Kept. Right-click the picture to move it back to drafts."
                             : "Filed as a draft. Right-click the picture to keep it.";
  return b;
}

// "Run 171 · Raw render": the caption under the picture and on its full screen
function runCaption(S, stage) {
  const what = stage === "raw" ? "Raw Render"
             : stage === "before" ? "Before Post FX" : "Finished Render";
  return S.count ? `Run ${S.count} · ${what}` : what;
}

// a seed chip copies its number, and says so for a moment
export function copySeed(chipEl, seed) {
  const was = chipEl.textContent;
  navigator.clipboard?.writeText(String(seed)).then(() => {
    chipEl.textContent = "Copied";
    setTimeout(() => { chipEl.textContent = was; }, 900);
  }).catch(() => {});
}

function refresh(view) {
  const { node, refs } = view;
  const S = shownSheet(node);
  const took = sheetSecs(S);
  // which run this is
  refs.banner.style.display = S.past ? "" : "none";
  if (S.past) {
    refs.bannerText.textContent = `Showing Run ${S.count} from ${timeOfDay(S.t0)}, `
      + `a past run. ${RUN.status === "running" ? "A run is going now." : ""}`.trim();
  }
  // facts
  const f = refs.facts;
  f.replaceChildren();
  const chip = (text, cls = "") => f.appendChild(el("span", "rn-ws-chip " + cls, text));
  if (!S.count) chip("No run yet");
  if (S.seed != null) {
    const sc = chip(`Seed ${S.seed}`, "rn-run-seed");
    sc.title = "Click to copy the seed.";
    sc.onclick = () => copySeed(sc, S.seed);
  }
  if (S.batch > 1) chip(`Batch of ${S.batch}`);
  if (S.paint) chip("Paint run", "rn-run-paint");
  chip(S.status === "running" ? `Running ${clock(took)}`
       : S.status === "done" ? `Done in ${clock(took)}`
       : S.status === "error" ? "Failed" : S.status === "stopped" ? "Stopped" : "Idle",
       "rn-run-status " + S.status);

  // pipeline
  refs.boxes.replaceChildren();
  for (const r of stageRows(node)) {
    const b = el("div", `rn-run-box ${r.state}`);
    b.dataset.stage = r.key;
    const target = jumpForStage(r.key, node._rnCfg);
    if (target) {
      b.classList.add("link");
      b.title = "Open where this is set.";
      b.onclick = () => goTo(node, target);
    }
    b.appendChild(el("div", "t", r.s?.label || r.label));
    const st = el("div", "st");
    let text = STATE_TEXT[r.state] || r.state;
    if (r.state === "done" && r.s?.secs != null) text = `Done · ${Number(r.s.secs).toFixed(1)} s`;
    if (r.state === "skip" && (r.s?.why || (!r.s && node._rnCfg.draft))) {
      text = `Skipped · ${r.s?.why || "Draft is on"}`;
    }
    if (r.state === "start" || r.state === "progress") {
      const i = r.s?.info || {};
      if (r.s?.total) text = `Step ${r.s.step || 0} of ${r.s.total}`;
      else if (i.of) text = `Pass ${i.current} of ${i.of}${i.what ? ` · ${i.what}` : ""}`;
      const bar = el("div", "bar");
      const fill = el("i");
      const frac = r.s?.total ? (r.s.step || 0) / r.s.total : (i.of ? (i.current - 1) / i.of : 0);
      fill.style.width = `${Math.round(Math.max(0.03, Math.min(1, frac)) * 100)}%`;
      bar.appendChild(fill);
      b.appendChild(bar);
    }
    st.textContent = text;
    b.appendChild(st);
    refs.boxes.appendChild(b);
  }

  // the full-screen view of a run in progress follows the run: the newest frame
  // while it renders, the finished picture as soon as there is one
  const live = node._rnRunFsLive;
  if (live) {
    if (live.ov.isConnected === false) node._rnRunFsLive = null;
    else {
      const want = S.final || S.frame?.src;
      if (want && live.big.src !== want) live.big.src = want;
      if (S.final) live.big.style.height = "";
    }
  }
  // picture
  const fr = S.frame;
  // WHICH VERSION OF THE RUN: only the ones this run actually kept are offered,
  // and a run that kept only the finished picture has no switch at all
  const done = !!(S.final && S.status === "done");
  const have = { raw: done && !!S.raw, before: done && !!S.before, after: done };
  let stage = String(node._rnRunShowStage || "after");
  if (!have[stage]) stage = "after";
  refs.postSeg.style.display = (have.raw || have.before) ? "" : "none";
  for (const b of refs.postSeg.children || []) {
    const v = b.dataset.value;
    b.style.display = have[v] ? "" : "none";
    b.className = "rn-ws-segb" + (v === stage ? " on" : "");
  }
  if (done) {
    const full = stage === "raw" ? S.raw : stage === "before" ? S.before : S.final;
    const file = stage === "raw" ? S.rawFile
               : stage === "before" ? S.beforeFile : S.finalFiles[S.finalIdx];
    const src = file ? showUrl(file) : full;
    if (refs.img.dataset.want !== src) {
      refs.img.dataset.want = src;
      refs.img.dataset.full = full;
      refs.img.src = src;
      // the file the room will open: fetched and decoded now, in the background,
      // so the first click is as quick as the second
      if (file) prefetchFullscreen(reviewHost(node), file);
    }
    dragPicture(refs.img, stage === "raw" ? S.rawFile
                : stage === "before" ? S.beforeFile : S.finalFiles[S.finalIdx]);
    refs.img.style.display = "";
    refs.picEmpty.style.display = "none";
    const n = S.finals.length;
    node._rnRunShownStage = stage;
    const what = runCaption(S, stage);
    const sv = savedState(S, SAVE_STAGE[stage]);
    refs.picSave.replaceChildren(...(sv ? [saveBadge(sv)] : []));
    refs.img.classList.toggle("kept", sv === "kept");
    refs.picLabel.textContent = n > 1 && stage === "after"
      ? `${what} ${S.finalIdx + 1} of ${n}` : what;
    refs.strip.replaceChildren();
    refs.strip.style.display = n > 1 ? "" : "none";
    if (n > 1) {
      S.finalFiles.forEach((f, i) => {
        const t = el("img", "rn-run-thumb" + (i === S.finalIdx ? " cur" : ""));
        t.src = thumbUrl(f);
        t.alt = "";
        t.title = `Frame ${i + 1} of ${n}`;
        t.onclick = () => { S.finalIdx = i; S.final = S.finals[i]; refreshAll(); };
        refs.strip.appendChild(t);
      });
    }
  } else if (S.past) {
    refs.img.style.display = "none";
    refs.picEmpty.style.display = "";
    refs.picEmpty.textContent = "This run left no finished picture.";
    refs.picLabel.textContent = "";
    refs.picSave.replaceChildren();
    refs.img.classList.remove("kept");
    refs.strip.style.display = "none";
  } else if (fr?.src) {
    refs.strip.style.display = "none";
    if (refs.img.src !== fr.src) { refs.img.src = fr.src; refs.img.dataset.want = ""; }
    refs.img.style.display = "";
    refs.picEmpty.style.display = "none";
    const s = RUN.stages.get(RUN.running);
    const step = fr.total ? `Step ${fr.step} of ${fr.total}` : "";
    refs.picLabel.textContent = [s?.label || fr.label, step].filter(Boolean).join(" · ");
    refs.picSave.replaceChildren();
    refs.img.classList.remove("kept");
  } else {
    refs.img.style.display = "none";
    refs.picEmpty.style.display = "";
    refs.picEmpty.textContent = "The picture appears here while it renders.";
    refs.picLabel.textContent = "";
    refs.picSave.replaceChildren();
    refs.strip.style.display = "none";
  }

  // memory
  const limitGb = S.past ? S.limitGb : (node._rnCfg.vram_gb || 0);
  drawChart(refs.chart, limitGb, S);
  const last = S.vram[S.vram.length - 1];
  const gb = (mb) => `${(mb / 1024).toFixed(1)} GB`;
  // THE RUN'S PEAK, not the card's state before it: what the last run left
  // on the card is there at the first sample and goes at the first unload, so
  // the peak is read from that unload on. With no unload it is the whole run.
  const firstUnload = (S.marks || []).find((m) => m.level === "unload");
  const from = firstUnload ? firstUnload.t : -1;
  const peak = S.vram.reduce((m, v) => (v.t >= from ? Math.max(m, v.used) : m), 0)
            || S.vram.reduce((m, v) => Math.max(m, v.used), 0);
  const tgt = limitGb ? limitGb - HEADROOM_GB : 0;
  if (refs.estMeasured) {
    refs.estMeasured.textContent = peak
      ? `Measured peak ${S.past ? "of that run" : "this run"}: ${gb(peak)}.`
        + (firstUnload ? " Read from the first unload on, so what the run before left on the card is not counted." : "")
      : "";
  }
  refs.onCardHead.textContent = S.past ? "ON THE CARD AT THE END" : "ON THE CARD NOW";
  refs.memLine.textContent = S.total
    ? `${last ? gb(last.used) : "-"} of ${gb(S.total)} in use${peak ? ` · peak ${gb(peak)}` : ""}`
      + (tgt ? ` · limit ${tgt} GB${peak > tgt * 1024 ? `, went over by ${gb(peak - tgt * 1024)}` : ""}` : "")
    : "Memory figures arrive with the first run.";
  refs.onCard.replaceChildren();
  if (!S.models.length) {
    refs.onCard.appendChild(el("div", "rn-ws-note", "Nothing ComfyUI tracks is loaded."));
  }
  for (const m of S.models) {
    const row = el("div", "rn-run-model");
    row.appendChild(el("span", "n", m.name));
    const bar = el("span", "bar");
    const fill = el("i");
    fill.style.width = `${S.total ? Math.round(Math.min(1, m.mb / S.total) * 100) : 0}%`;
    bar.appendChild(fill);
    row.append(bar, el("span", "mb", gb(m.mb)));
    refs.onCard.appendChild(row);
  }

  // log
  const atBottom = refs.log.scrollHeight - refs.log.scrollTop - refs.log.clientHeight < 30;
  refs.log.replaceChildren();
  if (!S.log.length) refs.log.appendChild(el("div", "rn-ws-note", "Press Generate to start a run."));
  for (const l of S.log) {
    const row = el("div", `rn-run-line ${l.level}`);
    const tx = el("span", "tx", l.text);
    // A LINE NAMING A PACK THAT IS NOT HERE says where to find it. The link only
    // opens the page; installing stays with ComfyUI Manager.
    const miss = EXTRA_PACKS.find((p) => l.text.includes(p.name)
      && (/not installed/.test(l.text) || packInstalled(p) === false));
    if (miss) {
      const a = document.createElement("a");
      a.href = packLink(miss);
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.className = "rn-run-getlink";
      a.textContent = "Where to get it";
      a.title = `${miss.name}: ${packLink(miss)}`;
      a.onclick = (e) => e.stopPropagation();   // the row's own jump stays put
      tx.append(el("span", "", " "), a);
    }
    // A LINE CARRYING A PROMPT opens it rather than jumping anywhere: an Image to
    // Text pass writes a paragraph, and reading and copying it is the whole reason
    // to click the line (you, 2026-09-23).
    if (l.data?.prompt) {
      const read = el("button", "rn-run-readbtn", "Read it");
      read.title = "See the whole prompt this pass wrote, and copy it.";
      read.onclick = (e) => { e.stopPropagation(); promptSheet(l.data); };
      tx.append(el("span", "", " "), read);
    }
    row.append(el("span", "tm", clock(l.t)), el("i", "dot"), tx);
    const target = jumpForLine(l.text, node._rnCfg);
    if (l.data?.prompt) {
      row.classList.add("link", "hasprompt");
      row.title = "See the whole prompt this pass wrote, and copy it.";
      row.onclick = () => promptSheet(l.data);
    } else if (target) {
      row.classList.add("link");
      row.title = "Open where this is set.";
      row.onclick = () => goTo(node, target);
    }
    refs.log.appendChild(row);
  }
  if (atBottom) refs.log.scrollTop = refs.log.scrollHeight;

  // the runs column: this session's runs as pictures, newest first, always open
  refs.histList.replaceChildren();
  const item = (label, meta, cur, onPick, cls = "", sheet = null) => {
    const b = el("button", "rn-run-histitem" + (cur ? " cur" : "") + (cls ? " " + cls : ""));
    const file = sheet?.finalFiles?.[sheet.finalIdx || 0];
    if (file) {
      // The picture is drawn from the server's small copy, but the DRAG is bound to
      // the holder, not the img: Chromium attaches its own payload for a dragged
      // image's src, and a Load Image node took that instead of ours, uploading the
      // 160px thumbnail (you, 2026-09-23).
      const hold = el("div", "rn-run-histhold");
      const th = el("img", "rn-run-histth");
      th.src = thumbUrl(file);
      th.alt = "";
      th.draggable = false;
      hold.appendChild(th);
      dragPicture(hold, file, th);   // onto the Paint pane, a node, or out to a folder
      b.appendChild(hold);
    }
    const named = sheet ? savedTitle(sheet) : "";
    const n = el("span", "n", label);
    if (named) n.appendChild(el("span", "nm", ` · ${named}`));
    b.append(n, el("span", "m", meta));
    if (sheet?.promptId) {
      b.addEventListener("contextmenu", (e) => {
        const hist = node.properties?.rn_run_review?.rn_review || [];
        const at = hist.findIndex((x) => x.prompt === sheet.promptId);
        if (at < 0) return;                  // the Review no longer holds this run
        e.preventDefault();
        e.stopPropagation();
        reviewMenu(reviewHost(node), hist[at], at, e, sheet.finalIdx || 0,
                   { compact: true, onSaved: () => { forgetSaved(sheet); refreshAll(); },
                     postNow: (f) => postFinishedPicture(node, { ...f }) });
      });
      b.title = "Click to show this run. Right-click for open in a new tab, rerun and more. "
              + "S keeps it.";
      b._rnSheet = sheet;
    }
    const kept = sheet ? keptMarks(sheet) : [];
    const sv = kept.length ? "kept" : sheet ? savedState(sheet) : null;
    if (sv) b.classList.add("saved-" + sv);
    if (kept.length) {
      const row = el("span", "rn-run-keptrow");
      for (const k of kept) {
        const m = saveBadge("kept");
        m.textContent = k;
        row.appendChild(m);
      }
      b.appendChild(row);
    } else if (sv) b.appendChild(saveBadge(sv));
    b.onclick = onPick;
    refs.histList.appendChild(b);
  };
  for (const H of HISTORY) {
    const how = H.status === "done" ? `Done in ${clock(sheetSecs(H))}`
      : H.status === "stopped" ? "Stopped" : "Failed";
    const bits = [timeOfDay(H.t0), how, H.paint ? "paint" : "",
                  H.batch > 1 ? `batch of ${H.batch}` : "",
                  H.seed != null ? `seed ${H.seed}` : ""].filter(Boolean);
    item(`Run ${H.count}`, bits.join(" · "), S === H,
         () => { node._rnRunSheet = H; refreshAll(); }, H.status, H);
  }
  if (!HISTORY.length) {
    refs.histList.appendChild(el("div", "rn-ws-note rn-run-histempty",
                                 "Finished runs collect here."));
  }
}

/** Drag a picture off the Run page: onto the Paint pane, or out to a folder. The
 *  payload is the record the result pane already sends, so both ends agree. */
function dragPicture(elm, file, preview) {
  if (!elm || !file) return;
  elm.draggable = true;
  // the picture changes on every refresh and the element does not, so the file
  // rides the element and the listener is bound once
  elm._rnDragFile = file;
  if (elm._rnDragBound) return;
  elm._rnDragBound = true;
  elm.addEventListener("dragstart", (ev) => {
    const f = elm._rnDragFile;
    if (!f) return;
    const rec = { filename: f.filename, subfolder: f.subfolder || "",
                  type: f.type || "output", rand: (Math.random() * 1e9) | 0 };
    ev.dataTransfer?.setData?.("application/x-rednode-result", JSON.stringify(rec));
    const base = window.location?.href;
    const url = viewUrl(rec);
    const abs = base ? new URL(url, base).href : url;
    // A dragged <img> carries its own src by default, and in the runs column that
    // src is the small server-made thumbnail. Anything that reads a URL rather than
    // the record above has to get the real picture, so both are overwritten.
    ev.dataTransfer?.setData?.("text/uri-list", abs);
    ev.dataTransfer?.setData?.("text/plain", abs);
    if (base && ev.dataTransfer?.setData) {
      // Chromium's drag-out: dropping on a folder downloads the file there
      const name = String(rec.filename || "rednode_result.png").split("/").pop();
      const mime = /\.webp$/i.test(name) ? "image/webp"
                 : /\.jpe?g$/i.test(name) ? "image/jpeg" : "image/png";
      ev.dataTransfer.setData("DownloadURL", `${mime}:${name}:${abs}`);
    }
    // a picture dropped on a node: ComfyUI reads the HTML payload, so it has to
    // name the full render too, not the copy the column draws
    ev.dataTransfer?.setData?.("text/html", `<img src="${abs}">`);
    if (preview && ev.dataTransfer?.setDragImage) {
      try { ev.dataTransfer.setDragImage(preview, 20, 20); } catch (e) { /* no preview, no matter */ }
    }
    if (ev.dataTransfer) ev.dataTransfer.effectAllowed = "copy";
  });
}

// What each VRAM limit is sized for. The limit itself only holds the expensive dials
// down; these are the cards it suits, drawn so a run that goes past one shows it.


function niceStep(maxGb) {
  for (const s of [1, 2, 4, 8, 16, 32]) if (maxGb / s <= 5) return s;
  return 64;
}

function drawChart(cv, cardGb, S = RUN) {
  const ctx = cv.getContext?.("2d");
  if (!ctx) return;
  const w = Math.max(240, Math.round(cv.clientWidth || cv.parentNode?.clientWidth || 360));
  const h = cv.height;
  if (cv.width !== w) cv.width = w;
  ctx.clearRect(0, 0, w, h);
  const total = S.total || 1;
  const pts = S.vram;
  const tMax = Math.max(10, sheetSecs(S), pts.length ? pts[pts.length - 1].t : 0);
  const L = 38, Rm = 8, T = 10, B = 20;             // room for the axis labels
  const x = (t) => L + (t / tMax) * (w - L - Rm);
  const y = (mb) => h - B - (mb / total) * (h - B - T);
  const gb = (mb) => mb / 1024;
  const txt = (s, px, py, align = "left", color = "#8a919b") => {
    if (!ctx.fillText) return;
    ctx.fillStyle = color;
    ctx.textAlign = align;
    ctx.fillText(s, px, py);
  };
  ctx.font = "10px sans-serif";
  ctx.lineWidth = 1;
  // the GB scale, with faint grid lines
  const step = niceStep(gb(total));
  for (let g = 0; g <= gb(total) + 0.01; g += step) {
    const yy = y(g * 1024);
    ctx.strokeStyle = "#1f2329";
    ctx.beginPath();
    ctx.moveTo(L, yy);
    ctx.lineTo(w - Rm, yy);
    ctx.stroke();
    txt(`${g} GB`, L - 5, yy + 3, "right");
  }
  // the time along the bottom
  for (const f of [0, 0.5, 1]) txt(clock(tMax * f), x(tMax * f), h - 5,
                                     f === 0 ? "left" : f === 1 ? "right" : "center");
  // the card's size
  ctx.strokeStyle = "#6b7280";
  ctx.setLineDash?.([4, 4]);
  ctx.beginPath();
  ctx.moveTo(L, y(total));
  ctx.lineTo(w - Rm, y(total));
  ctx.stroke();
  txt(`Card ${gb(total).toFixed(1)} GB`, L + 4, y(total) + 11, "left");
  // the VRAM limit's target card, when one is set
  const target = cardGb ? cardGb - HEADROOM_GB : 0;
  if (target && target * 1024 < total) {
    const ty = y(target * 1024);
    ctx.strokeStyle = "#e0a84a";
    ctx.beginPath();
    ctx.moveTo(L, ty);
    ctx.lineTo(w - Rm, ty);
    ctx.stroke();
    txt(`${cardGb} GB card: limit ${target} GB`, L + 4, ty + 11, "left", "#e0a84a");
  }
  ctx.setLineDash?.([]);
  // loads and unloads
  for (const m of S.marks) {
    ctx.strokeStyle = m.level === "load" ? "#22c55e" : "#e0a84a";
    ctx.beginPath();
    ctx.moveTo(x(m.t), T);
    ctx.lineTo(x(m.t), h - B);
    ctx.stroke();
  }
  // in use, its peak and where it is now
  if (pts.length) {
    ctx.strokeStyle = "#e0435a";
    ctx.lineWidth = 2;
    ctx.beginPath();
    pts.forEach((p, i) => (i ? ctx.lineTo(x(p.t), y(p.used)) : ctx.moveTo(x(p.t), y(p.used))));
    ctx.stroke();
    ctx.lineWidth = 1;
    const peak = pts.reduce((m, p) => (p.used > m.used ? p : m), pts[0]);
    ctx.fillStyle = "#e0435a";
    ctx.beginPath?.();
    ctx.arc?.(x(peak.t), y(peak.used), 3, 0, Math.PI * 2);
    ctx.fill?.();
    const px = x(peak.t);
    const py = y(peak.used);
    // above the dot unless that would sit on the card's line, then below it
    const labelY = py - 6 < y(total) + 4 ? py + 14 : py - 6;
    txt(`Peak ${gb(peak.used).toFixed(1)}`, px, labelY,
        px < L + 40 ? "left" : px > w - 60 ? "right" : "center", "#f3b0ba");
    const last = pts[pts.length - 1];
    if (last !== peak) {
      txt(`${gb(last.used).toFixed(1)}`, Math.min(x(last.t) + 4, w - Rm), y(last.used) + 12,
          x(last.t) > w - 40 ? "right" : "left", "#f3b0ba");
    }
  }
}

export const RUN_CSS = `
.rn-run{display:flex;flex-direction:column;gap:10px}
.rn-run-top{flex-direction:row;align-items:center;gap:12px;flex-wrap:wrap}
.rn-run-go{background:#b8283c;border:1px solid #d0344a;color:#fff;font-weight:800;
  font-size:14px;letter-spacing:.04em;border-radius:8px;padding:9px 22px;cursor:pointer}
.rn-run-go:hover{background:#cf2f45}
.rn-run-go:disabled{opacity:.6;cursor:wait}
/* the folder batch is the blue the batch buttons use everywhere else, so the red
   Generate beside it stays the one that renders once */
.rn-run-go-batch{background:#2b3a4d;border-color:#3d5570;color:#cfe6ff}
.rn-run-go-batch:hover{background:#365072}
.rn-run-tier{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.rn-run-estcard{margin-top:8px;padding-top:8px;border-top:1px solid #2a2e34;display:flex;flex-direction:column;gap:4px}
.rn-run-estbig{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.rn-run-estbig .num{font-size:15px;font-weight:700;color:#e8ecf1}
.rn-run-estbig .lbl{font-size:11px;color:#8f97a3}
.rn-run-estchip{margin-left:auto;font-size:10.5px;font-weight:600;padding:2px 8px;border-radius:9px;border:1px solid}
.rn-run-estfold{background:#111316;border:1px solid #33373d;border-radius:5px;color:#9aa0a8;cursor:pointer;font-size:10.5px;padding:2px 8px}
.rn-run-estfold:hover{border-color:#b8283c;color:#fff}
.rn-run-estchip.green{background:#15301f;border-color:#2b6b41;color:#a7f3c0}
.rn-run-estchip.amber{background:#3a2a10;border-color:#8a6a1e;color:#ffd48a}
.rn-run-estchip.red{background:#3a1418;border-color:#b8283c;color:#ffb3bd}
.rn-run-estbar{position:relative;height:7px;border-radius:4px;background:#111316;border:1px solid #2a2e34;overflow:visible}
.rn-run-estbar .fill{position:absolute;left:0;top:0;bottom:0;border-radius:5px;background:#3c9a5f}
.rn-run-estbar.amber .fill{background:#c9922e}
.rn-run-estbar.red .fill{background:#b8283c}
.rn-run-estbar .mark{position:absolute;top:-4px;bottom:-4px;width:2px;background:#e8ecf1;border-radius:1px}
.rn-run-estscale{display:flex;justify-content:space-between;font-size:10px;color:#7f8792}
.rn-run-estparts{display:flex;gap:5px;flex-wrap:wrap}
.rn-run-estparts .rn-ws-chip{font-size:10.5px;padding:1px 7px}
.rn-run-estcard .rn-ws-note{font-size:10.5px}
.rn-run-estmeasured{font-size:10.5px;margin-top:2px}
.rn-run-facts{margin-left:auto;display:flex;gap:6px;flex-wrap:wrap}
.rn-run-status.running{border-color:#4a8fe0;color:#cfe0f5}
.rn-run-status.done{border-color:#2e7d4f;color:#9fe0b4}
.rn-run-status.error,.rn-run-status.stopped{border-color:#b8283c;color:#f3b0ba}
.rn-run-boxes{display:flex;gap:8px;flex-wrap:wrap}
.rn-run-box{flex:1 1 100px;min-width:96px;background:#15171b;border:1px solid #33373d;
  border-radius:8px;padding:8px 10px;display:flex;flex-direction:column;gap:5px}
.rn-run-box .t{font-weight:700;font-size:12.5px;color:#e8ecf1}
.rn-run-box .st{font-size:11.5px;color:#9aa0a8}
.rn-run-box.done{border-color:#2e7d4f}
.rn-run-box.done .st{color:#9fe0b4}
.rn-run-box.start,.rn-run-box.progress{border-color:#4a8fe0;background:#16202c}
.rn-run-box.start .st,.rn-run-box.progress .st{color:#cfe0f5}
.rn-run-box.skip,.rn-run-box.notrun,.rn-run-box.cached{opacity:.6}
.rn-run-box.error{border-color:#b8283c;background:#26161a}
.rn-run-box.error .st{color:#f3b0ba}
.rn-run-box .bar,.rn-run-model .bar{height:5px;border-radius:3px;background:#262a30;overflow:hidden}
.rn-run-box .bar i,.rn-run-model .bar i{display:block;height:100%;background:#4a8fe0}
.rn-run-shell{display:flex;gap:10px;align-items:flex-start}
.rn-run-shell>.rn-run{flex:1 1 auto;min-width:0}
.rn-run-side{flex:0 0 208px;display:flex;flex-direction:column;gap:8px;
  position:sticky;top:0;max-height:760px;overflow-y:auto;box-sizing:border-box;
  background:#101216;border:1px solid #23262c;border-radius:10px;padding:9px}
.rn-run-side>.ch{position:sticky;top:-9px;background:#101216;padding:2px 0;z-index:1;
  font-size:11px;font-weight:700;letter-spacing:.08em;color:#8a919b}
.rn-run-histhold{cursor:grab;line-height:0}
.rn-run-histth{width:100%;height:138px;object-fit:contain;border-radius:5px;
  background:#0f1114;pointer-events:none}
.rn-run-histempty{padding:10px 2px}
.rn-run-postseg{width:auto;flex:none}
.rn-run-postseg .rn-ws-segb{padding:0 10px;font-size:11.5px}
.rn-run-cols{display:flex;gap:10px;flex-wrap:wrap}
.rn-run-pic{flex:1 1 300px;min-width:0}
.rn-run-mem{flex:1 1 300px;min-width:0}
.rn-run-img{width:100%;max-height:420px;object-fit:contain;border-radius:6px;background:#0f1114}
.rn-run-picempty{padding:40px 0;text-align:center}
.rn-run-picfoot{display:flex;flex-direction:column;align-items:center;gap:6px}
.rn-run-caprow{display:flex;align-items:center;justify-content:center;gap:8px;flex-wrap:wrap}
.rn-run-img.kept{outline:3px solid #d4a72c;outline-offset:2px;border-radius:4px}
.rn-run-seed{cursor:copy}
.rn-run-savebadge{font-size:10.5px;font-weight:700;padding:1px 7px;border-radius:9px;border:1px solid}
.rn-run-savebadge.kept{color:#f0d27a;border-color:#d4a72c;background:#2a2110}
.rn-run-savebadge.draft{color:#e8c890;border-color:#7a5a20;background:#251d10}
.rn-run-histitem.saved-kept{border-color:#d4a72c !important;box-shadow:0 0 0 1px #d4a72c}
.rn-run-histitem .nm{color:#f0d27a;font-weight:600}
.rn-run-keptrow{display:flex;gap:4px;flex-wrap:wrap}
.rn-run-histitem .rn-run-savebadge{align-self:flex-start}
.rn-run-fscap{position:fixed;bottom:14px;left:0;right:0;text-align:center;color:#cfe0f5;font-size:13px;pointer-events:none}
.rn-run-strip{display:flex;gap:6px;flex-wrap:wrap;justify-content:center;margin-top:6px}
.rn-run-thumb{width:72px;height:72px;object-fit:cover;border-radius:5px;cursor:pointer;
  border:2px solid #2a2e35;background:#0f1114}
.rn-run-thumb:hover{border-color:#8fa8c8}
.rn-run-thumb.cur{border-color:#b8283c}
.rn-run-box.link,.rn-run-line.link{cursor:pointer}
.rn-run-box.link:hover{border-color:#8fa8c8}
.rn-run-line.link:hover .tx{color:#fff;text-decoration:underline}
.rn-run-getlink{color:#8fc0ff;white-space:nowrap}
.rn-run-piclabel{font-size:12px;color:#cfe0f5;text-align:center}
.rn-run-chart{width:100%;height:260px;background:#0f1114;border-radius:6px;display:block}
.rn-run-legend{display:flex;gap:12px;flex-wrap:wrap;font-size:11px;color:#9aa0a8}
.rn-run-legend .k{display:inline-flex;align-items:center;gap:5px}
.rn-run-legend i{display:inline-block;width:14px;height:0;border-top:2px solid}
.rn-run-legend .use i{border-color:#e0435a}
.rn-run-legend .load i{border-color:#22c55e}
.rn-run-legend .unload i{border-color:#e0a84a}
.rn-run-legend .cap i{border-top:2px dashed #6b7280}
.rn-run-legend .tgt i{border-top:2px dashed #e0a84a}
.rn-run-sub{font-size:10.5px;font-weight:700;letter-spacing:.08em;color:#8a919b;margin-top:4px}
.rn-run-oncard{display:flex;flex-direction:column;gap:5px}
.rn-run-model{display:grid;grid-template-columns:minmax(80px,1fr) 2fr auto;gap:8px;
  align-items:center;font-size:12px;color:#c8ccd2}
.rn-run-model .bar i{background:#a855f7}
.rn-run-taps .rn-ws-row{gap:8px;align-items:center}
.rn-run-tapname{min-width:90px;font-weight:600;color:#c8ccd2}
.rn-run-tappoints .rn-ws-segb:disabled{opacity:.45;cursor:default}
.rn-run-model .mb{color:#9aa0a8;font-variant-numeric:tabular-nums}
.rn-ws-sub2head{font-size:11px;font-weight:700;letter-spacing:.08em;color:#8a919b;margin:14px 2px 6px;padding-top:10px;border-top:1px solid #2a2e35}
.rn-run-log{max-height:260px;overflow:auto;display:flex;flex-direction:column;gap:3px}
.rn-run-line{display:grid;grid-template-columns:44px 10px 1fr;gap:8px;align-items:center;
  font-size:12.5px;color:#c8ccd2}
.rn-run-line .tm{color:#7b828c;font-variant-numeric:tabular-nums}
.rn-ws-chip.rn-run-paint{border-color:#b8283c;color:#f3b0ba}
.rn-run-past{flex-direction:row;align-items:center;gap:10px;border-color:#8fa8c8;
  background:#1a2230}
.rn-run-past .tx{flex:1;color:#cdd9ea}
.rn-run-live{width:auto;padding:7px 18px;font-size:13px;font-weight:700;
  background:#b8283c;border-color:#d0283c;color:#fff}
.rn-run-live:hover{background:#d0283c}
.rn-run-histrow{display:flex;margin-top:8px}
.rn-run-histbtn{width:auto;padding:0 12px}
.rn-run-hist{display:flex;flex-direction:column;gap:6px}
.rn-run-histitem{display:flex;flex-direction:column;gap:4px;align-items:stretch;
  text-align:left;cursor:pointer;height:auto;min-height:0;line-height:1.35;
  background:#15171b;border:1px solid #2a2e35;border-radius:6px;padding:7px;
  color:#d6d9de;overflow:hidden;word-break:break-word}
.rn-run-histitem:hover{border-color:#8fa8c8}
.rn-run-histitem.cur{border-color:#b8283c;background:#221519}
.rn-run-histitem .n{font-weight:600}
.rn-run-histitem .m{font-size:11px;white-space:normal}
.rn-run-histitem .m{color:#8a919b;font-variant-numeric:tabular-nums}
.rn-run-histitem.error .m,.rn-run-histitem.stopped .m{color:#e0a84a}
.rn-run-line .dot{width:8px;height:8px;border-radius:50%;background:#4a8fe0}
.rn-run-line.done .dot{background:#22c55e}
.rn-run-line.load .dot{background:#a855f7}
.rn-run-line.unload .dot{background:#e0a84a}
.rn-run-line.skip .dot{background:#6b7280}
.rn-run-line.warn .dot{background:#e0435a}
.rn-run-line.hasprompt .dot{background:#8fc0ff}
.rn-run-line.hasprompt .tx{color:#e6ebf2}
.rn-run-readbtn{background:#1d2735;border:1px solid #3d5a80;color:#9ecbff;
  border-radius:5px;padding:1px 8px;font-size:11.5px;cursor:pointer;white-space:nowrap}
.rn-run-readbtn:hover{border-color:#8fc0ff;color:#fff}
.rn-run-textov{position:fixed;inset:0;z-index:10050;background:#0c0d10cc;display:flex;
  align-items:center;justify-content:center}
.rn-run-textpanel{width:min(820px,94vw);max-height:84vh;background:#16181c;color:#e2e5ea;
  border:1px solid #3a3f47;border-radius:10px;padding:18px 20px;display:flex;
  flex-direction:column;gap:12px}
.rn-run-texthead{display:flex;align-items:baseline;gap:10px;flex-wrap:wrap}
.rn-run-texthead .t{font-weight:700;font-size:16px}
.rn-run-texthead .w{color:#9aa0a8;font-size:12.5px}
.rn-run-textbox{flex:1;min-height:38vh;max-height:60vh;resize:none;background:#111316;
  border:1px solid #2a2e34;border-radius:6px;padding:12px 14px;color:#d6d9de;
  font-size:14px;line-height:1.55;white-space:pre-wrap;font-family:inherit}
.rn-run-textrow{display:flex;align-items:center;gap:8px;justify-content:flex-end}
.rn-run-textrow .n{flex:1;color:#8a919b;font-size:12px}
.rn-run-textcopy,.rn-run-textclose{width:auto;padding:0 18px;min-height:34px;font-size:13px}
.rn-ws-tab.g-run{--rn-g:#e0435a}
.rn-ws-tab.cur.g-run{border-color:#e0435a;background:#e0435a1a}
@media (max-width:560px){.rn-run-facts{margin-left:0}}
`;

export const runLit = () => RUN.status === "running";
export const _RUN_FOR_TESTS = RUN;
