import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";
import { setting } from "./rednode_settings.js";
import { arrowKeys, forgetArrowKeys, panelHotkey, forgetHotkeys } from "./rednode_keys.js";
import { pngTextChunks, parseParameters, parseResources, workspaceConfigInPrompt,
         summariseConfig } from "./rednode_png_meta.js";

// The vision model picked on a Workspace's AI tab, for naming a picture: the host's own
// config when it is a Workspace, else the first Workspace on the canvas. Empty lets the
// server pick.
function aiTabModel(node) {
  const own = node?._rnCfg?.auto?.model;
  if (own) return String(own);
  const ws = (app.graph?._nodes || []).find((n) => n.type === "RedNodeStudioWorkspace"
                                                    && n._rnCfg?.auto?.model);
  return String(ws?._rnCfg?.auto?.model || "");
}

// RedNode Image Review — the panel over review.py.
//
// The server side is a stock PreviewImage; everything interesting is here. Each
// `executed` event for this node carries the fresh images AND the prompt_id that made
// them, so a history entry is (files, prompt_id, time). That prompt_id unlocks Rerun:
// ComfyUI keeps the full API prompt of every queued run in /history, so re-queueing it
// verbatim reruns with the SAME seed, and rewriting its seed inputs first reruns fresh.
//
// History rides in node.properties (no widget slot taken, survives reload). Temp files
// die with a ComfyUI restart — those slots show "gone" rather than a broken image.

const NODE_NAME = "RedNodeImageReview";
const NODE_MIN_W = 340;
const MIN_PANEL_H = 220;
const MAX_KEEP = 24;                     // rolling window, overridable in settings
const THUMB_H = 64;

const css = document.createElement("style");
css.textContent = `
.rn-rv-hosted{height:620px !important;border:1px solid #2a2e35}
.rn-rv-wrap{display:flex;flex-direction:column;gap:6px;padding:8px;box-sizing:border-box;
  font:13px system-ui,sans-serif;color:#ddd;background:#16181c;border-radius:6px;width:100%;height:100%;overflow:hidden}
.rn-rv-main{flex:1;min-height:100px;display:flex;align-items:center;justify-content:center;
  background:#111316;border-radius:6px;overflow:hidden;position:relative;cursor:context-menu}
.rn-rv-main img{max-width:100%;max-height:100%;object-fit:contain}
/* One stacked corner. The tag and the size line were both pinned to the same top-left
   spot, so the tag painted over the resolution and hid it. Stacking keeps both readable
   whatever either one says, unlike a fixed offset that a longer tag breaks. */
.rn-rv-corner{position:absolute;top:5px;left:5px;display:flex;flex-direction:column;
  align-items:flex-start;gap:4px;pointer-events:none}
.rn-rv-stats{padding:2px 8px;border-radius:9px;
  background:#000a;color:#cfd4da;font-size:10.5px;letter-spacing:.02em;
  font-variant-numeric:tabular-nums}
.rn-rv-tag{background:#000c;color:#d4ffe4;font-size:10.5px;
  padding:2px 7px;border-radius:4px}
.rn-rv-tag.old{color:#f0c58a}
.rn-rv-cnt{position:absolute;top:5px;right:5px;background:#000c;color:#9aa0a8;font-size:10.5px;
  padding:2px 7px;border-radius:4px}
/* THE BATCH COLUMN: a run that made several pictures shows them down the left
   edge of the big one, under the corner tags, scrolling on its own wheel. Click
   one to view it. It floats over the picture so the strip below stays one thumb
   per run, which is what the strip is for. */
.rn-rv-batch{position:absolute;left:6px;top:50px;max-height:calc(100% - 60px);
  display:flex;flex-direction:column;gap:4px;overflow-y:auto;overflow-x:hidden;
  padding:3px;background:#000a;border-radius:6px;scrollbar-width:thin}
.rn-rv-bth{width:44px;height:44px;border-radius:4px;overflow:hidden;flex:none;
  border:2px solid #2a2e35;cursor:pointer;background:#111316}
.rn-rv-bth img{width:100%;height:100%;object-fit:cover;display:block}
.rn-rv-bth.cur{border-color:#b8283c;box-shadow:0 0 6px #b8283c66}
.rn-rv-fshost .rn-rv-bth{width:72px;height:72px}
/* The way into the big room. Bottom right so it never sits on the batch count. */
.rn-rv-fs{position:absolute;bottom:6px;right:6px;background:#000c;color:#cfd4da;
  border:1px solid #3a3d44;border-radius:5px;font-size:13px;line-height:1;padding:5px 7px;
  cursor:pointer;opacity:.75}
.rn-rv-fs:hover{opacity:1;border-color:#b8283c;color:#fff}
/* The room itself: the same look as the Workspace's full screen. */
.rn-rv-fsov{position:fixed;inset:0;z-index:9990;background:#0c0d10ee;display:flex;
  flex-direction:column;padding:14px}
.rn-rv-fsbar{display:flex;align-items:center;gap:10px;flex:none;padding:0 2px 10px}
.rn-rv-fsbar .ttl{font:600 14px system-ui,sans-serif;color:#e8ecf1;letter-spacing:.02em}
.rn-rv-fsbar .hint{font-size:11.5px;opacity:.5;color:#ddd}
.rn-rv-fsx{margin-left:auto;background:#15171b;border:1px solid #33373d;
  border-radius:5px;color:#ddd;cursor:pointer;font-size:13px;padding:7px 14px}
.rn-rv-fsx:hover{border-color:#b8283c;color:#fff}
/* The host is a .rn-rv-wrap, so render() needs no second layout; these only scale
   the furniture up to the room. The picture already fills whatever it is given. */
.rn-rv-fshost{flex:1;min-height:0;height:auto;border:1px solid #2f333a;border-radius:8px;
  padding:10px}
.rn-rv-info.kept{border:2px solid #d4a72c;box-shadow:0 0 0 1px #d4a72c55,0 10px 36px #000c}
.rn-rv-keptmark{font-size:12px;font-weight:700;color:#1b1e23;background:#d4a72c;border-radius:9px;
  padding:1px 9px;margin-left:8px;align-self:center}
.rn-rv-info{position:fixed;right:24px;top:60px;width:440px;max-height:calc(100vh - 88px);
  overflow:auto;z-index:9995;background:#16181cf5;border:1px solid #3a3f47;border-radius:12px;
  padding:16px 20px 14px;color:#e2e5ea;font:14.5px 'Segoe UI',system-ui,sans-serif;line-height:1.6;
  box-shadow:0 10px 36px #000c}
.rn-rv-info::-webkit-scrollbar{width:9px}
.rn-rv-info::-webkit-scrollbar-thumb{background:#ffffff2e;border-radius:5px}
.rn-rv-infohead{display:flex;align-items:center;gap:8px;margin-bottom:10px;padding-bottom:10px;
  border-bottom:1px solid #2a2e34}
.rn-rv-infohead b{font-size:13px;letter-spacing:.08em;text-transform:uppercase;color:#e0e4ea;flex:1}
.rn-rv-info button{background:#1d2026;border:1px solid #3a3f47;border-radius:6px;color:#d6d9de;
  cursor:pointer;font-size:12.5px;padding:5px 11px;line-height:1.2}
.rn-rv-info button:hover{border-color:#b8283c;background:#26161a;color:#fff}
.rn-rv-infosec{margin:0 0 14px}
.rn-rv-infosec .k{display:flex;align-items:center;justify-content:space-between;gap:8px;
  font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:#8f97a3;margin-bottom:4px}
.rn-rv-infosec .k .act{font-size:11.5px;padding:2px 9px;text-transform:none;letter-spacing:0}
.rn-rv-infosec .v{white-space:pre-wrap;color:#e6e9ee}
.rn-rv-infosec .v.dim,.rn-rv-infolora .dim{color:#a3aab5}
.rn-rv-infolora{display:flex;justify-content:space-between;gap:12px;padding:3px 0;
  border-bottom:1px solid #22262c}
.rn-rv-infolora:last-child{border-bottom:0}
.rn-rv-infolora .dim{font-variant-numeric:tabular-nums}
.rn-rv-infosrc{font-size:12px;color:#7f8792;margin-top:4px;padding-top:10px;border-top:1px solid #2a2e34}
.rn-rv-infotab{position:fixed;right:0;top:58px;z-index:9995;background:#16181c;border:1px solid #3a3f47;
  border-right:0;border-radius:8px 0 0 8px;color:#c2c7cd;cursor:pointer;font-size:12px;padding:10px 8px;
  writing-mode:vertical-rl}
.rn-rv-fshost .rn-rv-strip{height:auto}
.rn-rv-fshost .rn-rv-th{width:96px;height:96px}
.rn-rv-fshost .rn-rv-tag,.rn-rv-fshost .rn-rv-stats,.rn-rv-fshost .rn-rv-cnt{font-size:13px}
.rn-rv-strip{display:flex;gap:5px;overflow-x:auto;overflow-y:hidden;flex:none;height:${THUMB_H + 12}px;
  padding:3px 1px;scrollbar-width:thin}
/* uniform squares: every thumb centre-crops to the same tile, whatever its aspect.
   The big preview still shows the full frame. */
.rn-rv-th{position:relative;width:${THUMB_H}px;height:${THUMB_H}px;border-radius:4px;overflow:hidden;
  flex:none;border:2px solid #2a2e35;cursor:pointer;background:#111316}
.rn-rv-th img{width:100%;height:100%;object-fit:cover;display:block}
.rn-rv-th.cur{border-color:#b8283c;box-shadow:0 0 7px #b8283c66}
.rn-rv-th.newest{border-color:#22c55e}
.rn-rv-th.newest.cur{border-color:#b8283c}
.rn-rv-th.kept{box-shadow:inset 0 0 0 3px #d4a72c}
.rn-rv-th.kept::after{content:"\u2605";position:absolute;top:2px;right:4px;color:#f0d27a;
  font-size:13px;text-shadow:0 0 3px #000}
.rn-rv-th .gone{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;
  font-size:9px;color:#ff7b86;background:#0009}
.rn-rv-empty{opacity:.45;font-size:11.5px;text-align:center;line-height:1.5;padding:10px}
.rn-rv-menu{position:fixed;z-index:10003;min-width:230px;background:#1b1e23;border:1px solid #3a3d44;
  border-radius:7px;padding:6px;font:12.5px system-ui,sans-serif;color:#ddd;box-shadow:0 10px 30px #000c;
  display:flex;flex-direction:column;gap:3px}
.rn-rv-menu button{background:none;border:0;color:#ddd;border-radius:5px;padding:7px 9px;cursor:pointer;
  font-size:12.5px;text-align:left}
.rn-rv-menu button:hover:not(:disabled){background:#b8283c;color:#fff}
.rn-rv-menu button:disabled{opacity:.4;cursor:not-allowed}
.rn-rv-menu .sep{height:1px;background:#33373d;margin:2px 4px}
.rn-rv-menu .note{font-size:10px;opacity:.5;padding:2px 9px 4px}
.rn-rv-menu .quick{display:grid;grid-template-columns:1fr 1fr;gap:4px;padding:2px 2px 4px}
.rn-rv-menu .quick .q{background:#24282f;border:1px solid #33373d;text-align:center;padding:6px 4px;font-size:12px}
.rn-rv-menu .saved{display:flex;flex-direction:column;gap:3px}
.rn-rv-flash{position:fixed;left:50%;bottom:40px;transform:translateX(-50%);z-index:10100;
  background:#2a2110;border:1px solid #d4a72c;color:#f0d27a;border-radius:8px;padding:8px 16px;
  font:600 13px system-ui,sans-serif;box-shadow:0 8px 24px #000a;pointer-events:none}
.rn-rv-flash.bad{background:#2a1215;border-color:#b8283c;color:#f3b0ba}
.rn-rv-menu button.keep{border:1px solid #d4a72c;color:#f0d27a;background:#2a2110;text-align:center;
  font-weight:700;margin:0 2px 2px}
.rn-rv-menu button.keep.on{background:#d4a72c;color:#1b1e23}
.rn-rv-menu button.keep:hover:not(:disabled){background:#d4a72c;color:#1b1e23}
.rn-rv-menu .saved:empty{display:none}
`;
let styled = false;
function injectStyle() {
  if (styled || !document.head) return;
  document.head.appendChild(css);
  styled = true;
}

// ---- history ---------------------------------------------------------------
// entry: { files: [{filename, subfolder, type}], prompt: "<prompt_id>", ts: <ms> }
const hist = (node) => {
  node.properties = node.properties || {};
  if (!Array.isArray(node.properties.rn_review)) node.properties.rn_review = [];
  return node.properties.rn_review;
};

const fileArgs = (f) =>
  `filename=${encodeURIComponent(f.filename)}&type=${f.type || "temp"}` +
  `&subfolder=${encodeURIComponent(f.subfolder || "")}`;

const fileUrl = (f) => api.apiURL(`/view?${fileArgs(f)}`);

// The strip's version, resized SERVER side. A browser decodes an image at its natural
// size however small it is drawn, so pointing twenty 60px squares at 3480x2382 originals
// costs twenty full bitmaps in memory. /view's own preview= only re-encodes and never
// resizes, which saves nothing here, so this goes through our own route instead.
const thumbUrl = (f) => api.apiURL(`/rednode/thumb?${fileArgs(f)}&px=320`);
// the big picture on the node: a copy at the chosen size, never the original, which
// the browser would keep re-scaling on every pan. Full screen loads the original.
const nodePx = () => Math.max(256, Math.min(1024, parseInt(setting("RedNode.Review.NodePictureSize", "768")) || 768));
const nodeUrl = (f) => api.apiURL(`/rednode/thumb?${fileArgs(f)}&px=${nodePx()}`);
// the 1024 px copy the Run page's Live picture already holds: the room opens on it at
// once and swaps the file itself in when that has arrived and decoded
const roomCopyUrl = (f) => api.apiURL(`/rednode/thumb?${fileArgs(f)}&px=1024`);

// THE FIRST OPEN OF A NEW PICTURE used to wait on the file: the room asks for the
// original, a multi-megabyte PNG the browser had never fetched or decoded, and that
// one cold fetch was the pause on the first click (the second was instant, from the
// cache). So a finished picture is fetched and decoded in the background as soon as
// it lands, and the room shows the copy it already has until the file is in.
const _prefetched = new Set();
export function prefetchFullscreen(node, file) {
  if (!file?.filename) return;
  for (const url of [roomCopyUrl(file), fileUrl(file)]) {
    if (_prefetched.has(url)) continue;
    _prefetched.add(url);
    if (_prefetched.size > 64) _prefetched.delete(_prefetched.values().next().value);
    try {
      const pre = new Image();
      pre.decoding = "async";
      pre.src = url;
      pre.decode?.().catch(() => {});
    } catch (e) { /* no Image here: the test harness */ }
  }
}

function swapInWhenReady(img, url) {
  // the copy stays up until the file has loaded AND decoded, so the swap is one
  // paint; a picture navigated away from meanwhile does not swap a stale one in
  const token = (img.dataset.rnSwap = String((Number(img.dataset.rnSwap) || 0) + 1));
  const done = () => { if (img.isConnected !== false && img.dataset.rnSwap === token) img.src = url; };
  try {
    const pre = new Image();
    pre.decoding = "async";
    pre.src = url;
    if (pre.decode) pre.decode().then(done, done);
    else Promise.resolve().then(done);
  } catch (e) {
    done();
  }
}
// per node, from its right-click menu: the big picture on the node at full size
const fullOnNode = (node) => !!node.properties?.rn_full_preview;
function toggleFullOnNode(node) {
  (node.properties ||= {}).rn_full_preview = !fullOnNode(node);
  node.graph?.change?.();
  render(node);
}

// When each queued run started. ComfyUI's executed event carries no duration, but
// execution_start carries the prompt id, which is all that is needed to time it.
const runStarted = new Map();

function statsLine(entry) {
  const bits = [];
  if (entry.title) bits.push(`“${entry.title}”`);
  if (entry.dims) bits.push(entry.dims);
  if (entry.secs != null) bits.push(`${entry.secs.toFixed(2)}s`);
  if (entry.files.length > 1) bits.push(`batch of ${entry.files.length}`);
  if (entry.recovered) bits.push("from the saved file");
  return bits.join("  ·  ");
}

// WHY it could not be recovered, not just that it could not. Three different things
// used to come out as one sentence blaming the absence of a Save node, and when the
// saved index was lost that sentence was simply false: a Save node had filed the run,
// the index had stopped knowing about it. A wrong explanation costs more than none,
// because it sends you looking in the wrong place. Callers get {file} on success and
// {file: null, why, path} otherwise.
async function recover(entry, slot = 0) {
  if (!entry?.prompt) return { file: null, why: "norun" };
  try {
    const q = new URLSearchParams({ prompt_id: entry.prompt, index: String(slot) });
    const res = await api.fetchApi(`/rednode/saved_for?${q}`);
    const d = await res.json();
    if (!d.found) return { file: null, why: "unlisted" };
    if (d.missing) return { file: null, why: "deleted", path: String(d.path || "") };
    const rel = String(d.path).replace(/\\/g, "/");     // windows paths come back \-ed
    const name = rel.slice(rel.lastIndexOf("/") + 1);
    return { file: { filename: name, subfolder: d.subfolder || "", type: "output" } };
  } catch (e) {
    return { file: null, why: "unreachable" };
  }
}

// One sentence per real situation. Only "deleted" means a file actually went.
function goneText(r) {
  if (r.why === "deleted") {
    return "The preview is gone and the file this run saved is no longer at "
         + `${r.path || "the path it was filed under"}, so it has been moved or `
         + "deleted since.";
  }
  if (r.why === "unlisted") {
    return "The preview is gone, and nothing in the save index matches this run. If "
         + "the list was cleared or rebuilt, that link goes even though the picture "
         + "itself may still be in the output folder.";
  }
  if (r.why === "unreachable") {
    return "The preview is gone and the server did not answer when asked what this "
         + "run saved.";
  }
  return "This image's temp file is gone, and no RedNode Save node filed this run, "
       + "so there is nothing left to show.";
}

function pushEntry(node, images, promptId) {
  const h = hist(node);
  const began = runStarted.get(promptId);
  h.unshift({ files: images, prompt: promptId || null, ts: Date.now(),
              secs: began ? (Date.now() - began) / 1000 : null });
  // capped by PICTURES, every frame of a batch counted, and always keeping the newest
  // run whole; the server deletes this node's older temp files to the same number
  const keep = Math.max(1, parseInt(setting("RedNode.Review.ImagesKept", MAX_KEEP))
                          || MAX_KEEP);
  const count = () => h.reduce((a, e) => a + (e.files?.length || 1), 0);
  while (h.length > 1 && count() > keep) h.pop();
  node._rnView = 0;                      // a new arrival always takes the top spot
  node._rnSlot = 0;                      // ...its first frame...
  node._rnSlotFor = 0;
  node._rnJumpHome = true;               // ...and the strip scrolls back to show it
  node.graph?.change?.();
  render(node);
}

// ---- rerun -----------------------------------------------------------------
async function fetchPrompt(promptId) {
  const res = await api.fetchApi(`/history/${promptId}`);
  const d = await res.json();
  const entry = d?.[promptId];
  // history rows are [number, id, prompt, extra, outputs] or {prompt: [...]}-shaped
  const row = entry?.prompt;
  const graph = Array.isArray(row) ? row[2] : row;
  if (!graph || typeof graph !== "object") throw new Error("that run is no longer in ComfyUI's history");
  return graph;
}

function reseed(graph) {
  // every concrete seed in the API prompt gets a fresh value; control_after_generate
  // is a widget-only concept and never appears here
  const out = JSON.parse(JSON.stringify(graph));
  let touched = 0;
  for (const nid of Object.keys(out)) {
    const inputs = out[nid]?.inputs;
    if (!inputs) continue;
    for (const key of ["seed", "noise_seed"]) {
      if (typeof inputs[key] === "number") {
        inputs[key] = Math.floor(Math.random() * 0xffffffffff);
        touched++;
      }
    }
  }
  if (!touched) console.warn("[RedNode Review] no seed inputs found to change");
  return out;
}

// The Workspace rolls its seed on the server, so its config, not a seed input, decides
// a rerun's seed: pinned to the run's own seed for "same seed", Random for "new seed".
async function workspaceSeeds(graph, promptId, fresh) {
  const ws = Object.values(graph).filter((n) => n?.class_type === "RedNodeStudioWorkspace"
                                                && typeof n.inputs?.config === "string");
  if (!ws.length) return graph;
  let seed = null;
  if (!fresh) {
    try {
      const r = await api.fetchApi(`/rednode/run_seed?prompt_id=${encodeURIComponent(promptId)}`);
      const d = await r.json();
      if (d.found) seed = d.seed;
    } catch (e) { /* an older server: fall through */ }
  }
  for (const n of ws) {
    try {
      const c = JSON.parse(n.inputs.config);
      c.models ||= {};
      if (fresh) c.models.seed_random = true;
      else if (seed != null) { c.models.seed = seed; c.models.seed_random = false; }
      else if (c.models.seed_random) {
        throw new Error("the seed this run used is no longer known (ComfyUI restarted "
                        + "since); Rerun with new seeds still works");
      }
      n.inputs.config = JSON.stringify(c);
    } catch (e) {
      if (e instanceof SyntaxError) continue;
      throw e;
    }
  }
  return graph;
}

async function queuePrompt(graph) {
  const res = await api.fetchApi("/prompt", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: graph, client_id: api.clientId ?? api.socket?.clientId }),
  });
  const d = await res.json().catch(() => ({}));
  if (d.error) throw new Error(d.error?.message || JSON.stringify(d.error));
  return d;
}

async function copyImage(f) {
  const blob = await (await fetch(fileUrl(f))).blob();
  // the clipboard wants PNG; transcode through a canvas when the source is not
  if (blob.type === "image/png" && navigator.clipboard?.write) {
    await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
    return;
  }
  const img = await createImageBitmap(blob);
  const canvas = document.createElement("canvas");
  canvas.width = img.width;
  canvas.height = img.height;
  canvas.getContext("2d").drawImage(img, 0, 0);
  const png = await new Promise((r) => canvas.toBlob(r, "image/png"));
  await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
}

// ---- menu ------------------------------------------------------------------
// What RedNode Save wrote for the run that produced a given picture.
//
// Neither node knows the other exists. Both know the prompt id: Review stores it
// against every image so Rerun works, and Save records it against every file it
// writes. That shared key is the whole of the link, so "keep the one I am looking
// at" needs no wire and no matching of pixels.
// `stage`: "raw" or "before_post" for the run's stage copies, empty for the finished one
async function savedFor(entry, slot = 0, stage = "") {
  if (!entry?.prompt) return null;
  try {
    const q = new URLSearchParams({ prompt_id: entry.prompt, index: String(slot) });
    if (stage) q.set("stage", stage);
    const res = await api.fetchApi(`/rednode/saved_for?${q}`);
    const d = await res.json();
    return d.found ? d : null;
  } catch (e) {
    return null;                       // no Save node in the graph, or an older run
  }
}

async function promptFor(entry, slot = 0, nodeId = "") {
  if (!entry?.prompt) throw new Error("this entry predates prompt tracking");
  const q = new URLSearchParams({ prompt_id: entry.prompt, index: String(slot) });
  if (nodeId) q.set("node_id", nodeId);
  const res = await api.fetchApi(`/rednode/prompt_for?${q}`);
  const d = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error("the positive prompt could not be retrieved");
  return d;
}

async function writePromptClipboard(text) {
  if (typeof text !== "string" || !text.trim()) {
    throw new Error("the positive prompt is no longer available");
  }
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
  } else {
    const box = document.createElement("textarea");
    box.value = text;
    box.style.cssText = "position:fixed;left:-9999px;top:0";
    document.body.appendChild(box);
    box.focus();
    box.select();
    const copied = document.execCommand("copy");
    box.remove();
    if (!copied) throw new Error("the browser refused clipboard access");
  }
  console.log("[RedNode Review] positive prompt copied");
}

function openPromptChoices(entry, slot, choices, ev) {
  document.querySelector(".rn-rv-menu")?.remove();
  const m = document.createElement("div");
  m.className = "rn-rv-menu";
  for (const t of ["pointerdown", "click", "contextmenu"]) {
    m.addEventListener(t, (e) => e.stopPropagation());
  }
  const note = document.createElement("div");
  note.className = "note";
  note.textContent = "Choose the Prompt Combine to copy";
  m.appendChild(note);

  let close;
  const dispose = () => {
    m.remove();
    if (close) document.removeEventListener("pointerdown", close, true);
  };
  for (const choice of choices) {
    if (!choice || typeof choice.id !== "string") continue;
    const b = document.createElement("button");
    b.textContent = String(choice.label || `Prompt Combine #${choice.id}`);
    b.onclick = async () => {
      dispose();
      try {
        const selected = await promptFor(entry, slot, choice.id);
        await writePromptClipboard(selected.prompt);
      } catch (e) {
        console.error("[RedNode Review] Copy prompt failed:", e);
        alert(`Copy prompt failed: ${e.message}`);
      }
    };
    m.appendChild(b);
  }
  document.body.appendChild(m);
  const mw = 280;
  const mh = m.getBoundingClientRect().height || 160;
  const x = Number.isFinite(ev?.clientX) ? ev.clientX : (window.innerWidth || 1920) / 2;
  const y = Number.isFinite(ev?.clientY) ? ev.clientY : (window.innerHeight || 1080) / 2;
  m.style.left = Math.max(6, Math.min(x, (window.innerWidth || 1920) - mw - 6)) + "px";
  m.style.top = Math.max(6, Math.min(y, (window.innerHeight || 1080) - mh - 6)) + "px";
  close = (e) => { if (!m.contains(e.target)) dispose(); };
  setTimeout(() => document.addEventListener("pointerdown", close, true), 0);
}

async function copyPrompt(entry, slot = 0, ev = null) {
  const d = await promptFor(entry, slot);
  if (Array.isArray(d.choices) && d.choices.length) {
    openPromptChoices(entry, slot, d.choices, ev);
    return;
  }
  if (!d.found || typeof d.prompt !== "string" || !d.prompt.trim()) {
    throw new Error("the positive prompt is no longer available");
  }
  await writePromptClipboard(d.prompt);
}

async function setKept(found, kept) {
  // stale, not forgotten: the strip keeps its marks until the next draw asks again,
  // so a Keep does not flash every gold border off and on
  for (const v of KEPT.values()) v.at = 0;
  const res = await api.fetchApi("/rednode/promote", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path: found.path, keep: kept }),
  });
  const d = await res.json();
  if (d.error) throw new Error(d.error);
  return d;
}

// KEPT ON THE STRIP: which pictures are kept, asked once per picture and remembered a
// little while, so redrawing a long strip does not ask the server for every one again
const KEPT = new Map();                 // `${prompt}:${slot}:${stage}` -> {kept, at, pending}
const KEPT_TTL = 20000;
function stageOf(node) {
  const m = /:run-(raw|before)$/.exec(String(node?.id || ""));
  return m ? (m[1] === "raw" ? "raw" : "before_post") : "";
}
function markKept(entry, slot, stage, el) {
  if (!entry?.prompt) return;
  const key = `${entry.prompt}:${slot}:${stage}`;
  const c = KEPT.get(key);
  if (c && "kept" in c) el.classList.toggle("kept", !!c.kept);
  if ((c && Date.now() - c.at < KEPT_TTL) || c?.pending) return;
  KEPT.set(key, { ...(c || {}), pending: true, at: c?.at || 0 });
  savedFor(entry, slot, stage).then((found) => {
    const kept = !!(found && !found.missing && found.kept);
    KEPT.set(key, { kept, at: Date.now(), pending: false });
    el.classList.toggle("kept", kept);
  });
}

// a word on screen for a moment, for a key that does something with no menu open
function flash(text, bad = false) {
  document.querySelector(".rn-rv-flash")?.remove();
  const d = document.createElement("div");
  d.className = "rn-rv-flash" + (bad ? " bad" : "");
  d.textContent = text;
  document.body.appendChild(d);
  setTimeout(() => d.remove(), 1400);
}

// S: Keep, or Unkeep, the picture on show. Only a picture a Save filed can be kept.
export async function keepToggle(entry, slot = 0, stage = "") {
  if (!entry) return null;
  const found = await savedFor(entry, slot, stage);
  if (!found) {
    flash(stage ? `This run saved no ${stage === "raw" ? "Raw" : "Before Post"} copy to keep. `
                  + "Switch it on under Also, on the Save page."
                : "Not saved, so it cannot be kept. Switch Save on to keep pictures.", true);
    return null;
  }
  if (found.missing) { flash("The saved file is gone.", true); return null; }
  try {
    await setKept(found, !found.kept);
  } catch (e) {
    flash(`Keep failed: ${e.message}`, true);
    return null;
  }
  api.dispatchEvent?.(new CustomEvent("rednode.saved_changed"));
  flash(found.kept ? `\u2606 Back to drafts: ${found.name}` : `\u2605 Kept: ${found.name}`);
  return !found.kept;
}

// the S key on a Review panel or room: the entry and frame in view. Raw and Before Post
// rooms show versions that are not the saved picture, so they let S pass.
function keepKey(node) {
  return () => {
    // the Raw and Before Post rooms keep their own copy of the run
    const m = /:run-(raw|before)$/.exec(String(node.id));
    const stage = m ? (m[1] === "raw" ? "raw" : "before_post") : "";
    const h = hist(node);
    const at = node._rnView || 0;
    if (!h[at]) return false;
    keepToggle(h[at], m ? 0 : (node._rnSlotFor === at ? (node._rnSlot || 0) : 0), stage).then(() => {
      node.graph?.change?.();
      render(node);
      node._rnOwner?._rnKeepChanged?.();
    });
  };
}

export function openMenu(node, entry, index, ev, slot = 0, opts = {}) {
  // the Run page's Raw and Before Post rooms keep their own copy of the run
  if (opts.stage == null) {
    const sm = /:run-(raw|before)$/.exec(String(node?.id || ""));
    opts = { ...opts, stage: sm ? (sm[1] === "raw" ? "raw" : "before_post") : "" };
  }
  document.querySelector(".rn-rv-menu")?.remove();
  const m = document.createElement("div");
  m.className = "rn-rv-menu";
  for (const t of ["pointerdown", "click", "contextmenu"]) m.addEventListener(t, (e) => e.stopPropagation());

  const note = document.createElement("div");
  note.className = "note";
  const age = Math.round((Date.now() - (entry.ts || Date.now())) / 60000);
  note.textContent = (index === 0 ? "newest" : `${index + 1} back`) +
                     (age > 0 ? ` · ${age} min ago` : " · just now") +
                     (entry.secs != null ? ` · ${entry.secs.toFixed(2)}s` : "") +
                     (entry.dims ? ` · ${entry.dims}` : "") +
                     (entry.files.length > 1 ? ` · image ${slot + 1} of ${entry.files.length}` : "");

  const mk = (label, fn, { disabled = false, why = "" } = {}) => {
    const b = document.createElement("button");
    b.textContent = label;
    b.disabled = disabled;
    b.title = why;
    b.onclick = async () => {
      m.remove();
      try {
        await fn();
      } catch (e) {
        console.error(`[RedNode Review] ${label} failed:`, e);
        alert(`${label} failed: ${e.message}`);
      }
    };
    return b;
  };
  const sep = () => {
    const d = document.createElement("div");
    d.className = "sep";
    return d;
  };

  const f = entry.files[slot] || entry.files[0];
  const noPrompt = !entry.prompt;
  // THE RUN PAGE'S FORM: the four quick actions as one row of small buttons, Keep and
  // Name under them, then the two reruns. Node and history housekeeping stay on the
  // Review itself, where the strip they act on is.
  let savedBox = null;
  let keepBtn = null;
  if (opts.compact) {
    m.classList.add("compact");
    const row = document.createElement("div");
    row.className = "quick";
    const q = (label, tip, fn, disabled = false) => {
      const b = mk(label, fn, { disabled, why: tip });
      b.className = "q";
      row.appendChild(b);
    };
    q("Copy", "Copy the image.", () => copyImage(f));
    q("Prompt", noPrompt ? "this entry predates prompt tracking" : "Copy the prompt.",
      () => copyPrompt(entry, slot, ev), noPrompt);
    q("New tab", "Open the image in a new browser tab.", () => { window.open(fileUrl(f), "_blank"); });
    q("Full screen", "View it full screen.", () => {
      if (opts.fullscreen) { opts.fullscreen(); return; }
      node._rnView = index;
      openFullscreen(node);
    });
    savedBox = document.createElement("div");
    savedBox.className = "saved";
    keepBtn = document.createElement("button");
    keepBtn.className = "keep";
    keepBtn.textContent = "Keep";
    keepBtn.disabled = true;
    keepBtn.title = "Checking where this picture was saved...";
    m.append(note, row, keepBtn, savedBox, sep(),
      mk("Rerun, same seed", async () => {
        await queuePrompt(await workspaceSeeds(await fetchPrompt(entry.prompt), entry.prompt, false));
      }, { disabled: noPrompt, why: noPrompt ? "this entry predates prompt tracking" : "re-queues the exact prompt that made this image" }),
      mk("Rerun, new seed", async () => {
        await queuePrompt(await workspaceSeeds(reseed(await fetchPrompt(entry.prompt)), entry.prompt, true));
      }, { disabled: noPrompt, why: noPrompt ? "this entry predates prompt tracking" : "same prompt, every seed re-rolled" }));
    // the run page: the current Post settings on this picture, even when Post was off for the run
    if (opts.postNow) {
      m.append(sep(), mk("Run Post On This Picture", () => opts.postNow(f), {
        why: "Runs the Post tab's current settings on this picture and saves the result, even with Post off.",
      }));
    }
  } else m.append(
    note,
    mk("Copy image", () => copyImage(f)),
    mk("Copy prompt", () => copyPrompt(entry, slot, ev), {
      disabled: noPrompt,
      why: noPrompt ? "this entry predates prompt tracking"
                    : "copies the positive prompt that produced this image",
    }),
    mk("Open in a new tab", () => { window.open(fileUrl(f), "_blank"); }),
    mk(fullOnNode(node) ? "Show the smaller picture on the node" : "Show the full-size picture on the node",
       () => toggleFullOnNode(node)),
    mk(node._rnFsPrev ? "Leave full screen" : "View full screen", () => {
      if (node._rnFsPrev) { node._rnFsClose?.(); return; }
      node._rnView = index;                // the one you clicked is the one shown big
      openFullscreen(node);
    }),
    sep(),
    mk("Rerun (same seed, same everything)", async () => {
      await queuePrompt(await workspaceSeeds(await fetchPrompt(entry.prompt), entry.prompt, false));
    }, { disabled: noPrompt, why: noPrompt ? "this entry predates prompt tracking" : "re-queues the exact prompt that made this image" }),
    mk("Rerun with new seeds", async () => {
      await queuePrompt(await workspaceSeeds(reseed(await fetchPrompt(entry.prompt)), entry.prompt, true));
    }, { disabled: noPrompt, why: noPrompt ? "this entry predates prompt tracking" : "same prompt, every seed re-rolled" }),
    sep(),
    mk("Remove from history", () => {
      hist(node).splice(index, 1);
      node._rnView = Math.min(node._rnView || 0, Math.max(0, hist(node).length - 1));
      node.graph?.change?.();
      render(node);
    }),
    mk(`Clear ALL history (${hist(node).length})`, () => {
      // two clicks on purpose: this wipes every remembered run in one go
      if (!node._rnClearArmed) {
        node._rnClearArmed = true;
        setTimeout(() => { node._rnClearArmed = false; }, 4000);
        openMenu(node, entry, index, ev);            // reopen showing the armed label
        return;
      }
      node._rnClearArmed = false;
      node.properties.rn_review = [];
      node._rnView = 0;
      node.graph?.change?.();
      render(node);
    }, { why: "wipes the whole strip; the temp files themselves stay until ComfyUI restarts" }),
  );
  // The Save entry has to be asked for, so the item arrives a moment after the menu.
  // It is only inserted when this picture really was filed by a Save node.
  savedFor(entry, slot, opts.stage || "").then((found) => {
    if (keepBtn && (!found || found.missing)) {
      keepBtn.title = !found
        ? "This picture was not saved, so there is nothing to keep. Switch Save on, on the "
          + "Run tab's Save page, and the next pictures can be kept."
        : "The saved file is gone from the output folder.";
      keepBtn.textContent = !found ? "Keep (not saved)" : "Keep (file gone)";
    }
    if (!found || !m.isConnected || found.missing) return;
    // Naming is on demand only: it loads a vision model and takes a few seconds, so
    // it never taxes a normal run. Ollama rather than the workflow's CLIP, because a
    // CLIP object only exists while a run is executing and this is a right-click.
    const namer = mk(found.title ? `Rename it (now "${found.title}")` : "Name this image",
      async () => {
        const res = await api.fetchApi("/rednode/title", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ path: found.path, model: aiTabModel(node) }),
        });
        const d = await res.json();
        if (d.error) throw new Error(d.error);
        entry.title = d.title;
        node.graph?.change?.();
        render(node);
      }, { why: "Asks your Ollama vision model for a title of four words or fewer, and "
              + "writes it into the text record beside the image. Experimental and "
              + "model-dependent." });
    if (savedBox) savedBox.append(namer);
    else m.insertBefore(namer, m.children[3] || null);
    const item = mk(found.kept ? `Unkeep "${found.name}"` : `Keep "${found.name}"`,
      async () => {
        await setKept(found, !found.kept);
        // the Save panel is listening on its own; nudge it so the list agrees
        api.dispatchEvent?.(new CustomEvent("rednode.saved_changed"));
        render(node);                        // the full screen's Kept mark follows
      }, { why: found.kept
             ? "Move it back to the drafts folder."
             : "Move this image, and the records written beside it, into the keepers "
             + "folder. RedNode Save did the filing; this is the same button it has." });
    item.style.color = found.kept ? "#e6c35c" : "";
    if (keepBtn) {
      keepBtn.disabled = false;
      const which = opts.stage === "raw" ? " Raw" : opts.stage === "before_post" ? " Before Post" : "";
      keepBtn.textContent = found.kept ? `\u2605 Kept${which}, click to unkeep` : `\u2606 Keep${which}`;
      keepBtn.classList.toggle("on", !!found.kept);
      keepBtn.title = item.title;
      keepBtn.onclick = () => { item.click(); };
      if (opts.onSaved) item.addEventListener("click", () => setTimeout(opts.onSaved, 400));
      return;
    }
    m.insertBefore(item, m.children[3] || null);   // just under Open in a new tab
    m.insertBefore(sep(), m.children[4] || null);
  });

  if (node._rnClearArmed) {
    const armed = [...m.children].find((c) => (c.textContent || "").startsWith("Clear ALL"));
    if (armed) {
      armed.textContent = "Click again to really clear everything";
      armed.style.color = "#ff9aa4";
    }
  }
  document.body.appendChild(m);
  const mw = 240, mh = m.getBoundingClientRect().height || 220;
  m.style.left = Math.max(6, Math.min(ev.clientX, (window.innerWidth || 1920) - mw - 6)) + "px";
  m.style.top = Math.max(6, Math.min(ev.clientY, (window.innerHeight || 1080) - mh - 6)) + "px";
  const close = (e) => { if (!m.contains(e.target)) { m.remove(); document.removeEventListener("pointerdown", close, true); } };
  setTimeout(() => document.addEventListener("pointerdown", close, true), 0);
}

// ---- full screen -------------------------------------------------------------
// The panel over the whole window, the Workspace's way: render() draws into
// node._rnRootEl, so pointing that at an overlay host puts the picture, the strip,
// the corner tags, the right-click menu and the recovery path in the big room with
// no second implementation, and closing points it home and renders once. The node's
// own element keeps its size and nothing on the canvas moves.
// Up and down walk a batch's frames, the column down the left; left and right
// walk the history. A single picture ignores up and down.
function stepSlot(node, dir) {
  const h = hist(node);
  if (!h.length) return;
  const view = node._rnView || 0;
  const n = (h[view].files || []).length;
  if (n <= 1) return;
  const at = node._rnSlotFor === view ? (node._rnSlot || 0) : 0;
  node._rnSlot = Math.max(0, Math.min(n - 1, at + dir));
  node._rnSlotFor = view;
  render(node);
}


// ---- the info card ---------------------------------------------------------
// GENERATION DATA BESIDE THE PICTURE, in the full screen room only: the prompt
// as the run had it, the negative, the rig and model, the settings and the
// LoRAs, fixed to the right edge and unmoved by zoom or pan, folding to a tab.
// Three sources, best first: the Workspace's record of the words it queued for
// this prompt id; the saved file's own metadata (the parameters text and the
// resource list the Save node writes); and the run's setup out of ComfyUI's
// history, where the prompt is the row as typed. A picture with none of the
// three says so.
async function gatherInfo(owner, entry, slot) {
  const out = { source: "", prompt: "", negative: "", rig: "", model: "", settings: {}, loras: [], seed: null };
  const last = owner?.properties?.rn_last_prompt;
  if (last && entry?.prompt && last.promptId && last.promptId === entry.prompt) {
    out.prompt = String(last.text || ""); out.negative = String(last.negative || "");
    if (last.seed != null) out.seed = last.seed;
    out.source = "this session's run";
  }
  try {
    const r = await recover(entry, slot);
    if (r.file && /\.png$/i.test(r.file.filename)) {
      const resp = await api.fetchApi(`/view?${fileArgs(r.file)}`);
      const chunks = pngTextChunks(await resp.arrayBuffer());
      const params = parseParameters(chunks.parameters);
      const res = parseResources(chunks.civitaiResources);
      if (params) {
        if (!out.prompt) { out.prompt = params.positive; out.negative = params.negative; out.source = "the saved file"; }
        for (const [k, v] of Object.entries(params.settings)) if (v != null && v !== "") out.settings[k] = v;
        if (out.seed == null && params.settings.seed != null) out.seed = params.settings.seed;
        if (!out.model && params.settings.model) out.model = params.settings.model;
      }
      if (res.length) {
        out.loras = res.filter((x) => x.type === "lora");
        const ck = res.find((x) => x.type === "checkpoint");
        if (ck && !out.model) out.model = ck.name;
      }
    }
  } catch (e) { /* no saved file to read */ }
  try {
    if (entry?.prompt) {
      const sum = summariseConfig(workspaceConfigInPrompt(await fetchPrompt(entry.prompt)));
      if (sum) {
        out.rig = sum.rigName;
        if (!out.model) out.model = sum.model;
        for (const k of ["steps", "cfg", "sampler", "scheduler", "width", "height"]) {
          if (out.settings[k] == null || out.settings[k] === "") out.settings[k] = sum[k];
        }
        if (!out.loras.length) out.loras = sum.loras;
        if (out.seed == null && sum.seed != null) out.seed = sum.seed;
        if (!out.prompt) { out.prompt = sum.prompt; out.negative = sum.negative; out.source = "the run's setup, as typed"; }
      }
    }
  } catch (e) { /* not in history any more */ }
  return out;
}

function infoCard(node, ov) {
  const owner = node._rnOwner || node;
  const card = document.createElement("div");
  card.className = "rn-rv-info";
  const tab = document.createElement("button");
  tab.className = "rn-rv-infotab";
  tab.textContent = "Info";
  tab.title = "Show the generation data.";
  let open = true;
  try { open = localStorage.getItem("rn-rv-info-open") !== "0"; } catch (e) { /* no storage */ }
  const remember = () => { try { localStorage.setItem("rn-rv-info-open", open ? "1" : "0"); } catch (e) { /* fine */ } };
  const apply = () => { card.style.display = open ? "" : "none"; tab.style.display = open ? "none" : ""; };
  const head = document.createElement("div");
  head.className = "rn-rv-infohead";
  const ttl = document.createElement("b");
  ttl.textContent = "Generation data";
  const copyAll = document.createElement("button");
  copyAll.textContent = "Copy all";
  copyAll.title = "Copy everything on the card as text.";
  const hide = document.createElement("button");
  hide.textContent = "Hide";
  hide.title = "Fold the card to a tab at the edge.";
  hide.onclick = () => { open = false; remember(); apply(); };
  tab.onclick = () => { open = true; remember(); apply(); };
  // KEPT, beside the title, and the card's border in gold: the picture on show is kept
  const keptMark = document.createElement("span");
  keptMark.className = "rn-rv-keptmark";
  keptMark.textContent = "\u2605 Kept";
  keptMark.title = "This picture is kept. S, or Keep in its right-click menu, puts it back "
                 + "with the drafts.";
  keptMark.style.display = "none";
  head.append(ttl, keptMark, copyAll, hide);
  const body = document.createElement("div");
  body.className = "rn-rv-infobody";
  card.append(head, body);
  for (const t of ["pointerdown", "pointerup", "click", "dblclick"]) card.addEventListener(t, (e) => e.stopPropagation());
  ov.append(card, tab);
  apply();
  let plain = "";
  const sec = (label, text, dim, action) => {
    const d = document.createElement("div");
    d.className = "rn-rv-infosec";
    const k = document.createElement("div"); k.className = "k";
    const kl = document.createElement("span"); kl.textContent = label;
    k.appendChild(kl);
    if (action) {
      // the label line carries the section's one action, so a Copy sits with
      // what it copies instead of floating in the text
      const b = document.createElement("button");
      b.className = "act"; b.textContent = action.label; b.title = action.tip || "";
      b.onclick = action.run;
      k.appendChild(b);
    }
    const v = document.createElement("div"); v.className = "v" + (dim ? " dim" : ""); v.textContent = text;
    d.append(k, v);
    return d;
  };
  const draw = (rec) => {
    body.replaceChildren();
    const bits = [];
    if (rec.prompt) {
      body.appendChild(sec("Prompt", rec.prompt, false,
        { label: "Copy", tip: "Copy the prompt.", run: () => navigator.clipboard?.writeText(rec.prompt) }));
      bits.push(rec.prompt);
    }
    if (rec.negative) {
      body.appendChild(sec("Negative", rec.negative, true,
        { label: "Copy", tip: "Copy the negative.", run: () => navigator.clipboard?.writeText(rec.negative) }));
      bits.push("Negative prompt: " + rec.negative);
    }
    const modelLine = [rec.rig, rec.model].filter(Boolean).join(" \u00b7 ");
    if (modelLine) { body.appendChild(sec("Rig and model", modelLine)); bits.push("Model: " + modelLine); }
    const s = rec.settings || {};
    const parts = [];
    if (s.steps != null) parts.push(`Steps ${s.steps}`);
    if (s.cfg != null) parts.push(`CFG ${s.cfg}`);
    if (s.sampler) parts.push(String(s.sampler));
    if (s.scheduler) parts.push(String(s.scheduler));
    if (rec.seed != null) parts.push(`Seed ${rec.seed}`);
    if (s.width && s.height) parts.push(`${s.width} \u00d7 ${s.height}`);
    if (s.denoise != null) parts.push(`Denoise ${s.denoise}`);
    if (parts.length) {
      const st = sec("Settings", parts.join("  \u00b7  "));
      // the seed copies on a click
      const seedTxt = rec.seed != null ? `Seed ${rec.seed}` : "";
      const v = st.querySelector(".v");
      if (seedTxt && v) {
        v.replaceChildren();
        parts.forEach((p, i) => {
          if (i) v.append("  \u00b7  ");
          if (p !== seedTxt) { v.append(p); return; }
          const sp = document.createElement("span");
          sp.className = "rn-rv-seed";
          sp.textContent = p;
          sp.title = "Click to copy the seed.";
          sp.style.cssText = "cursor:copy;text-decoration:underline dotted";
          sp.onclick = () => navigator.clipboard?.writeText(String(rec.seed)).then(() => {
            sp.textContent = "Copied";
            setTimeout(() => { sp.textContent = seedTxt; }, 900);
          }).catch(() => {});
          v.append(sp);
        });
      }
      body.appendChild(st);
      bits.push(parts.join(", "));
    }
    if (rec.loras.length) {
      const d = document.createElement("div");
      d.className = "rn-rv-infosec";
      const k = document.createElement("div"); k.className = "k"; k.textContent = "LoRAs";
      d.appendChild(k);
      for (const l of rec.loras) {
        const row = document.createElement("div");
        row.className = "rn-rv-infolora";
        const n = document.createElement("span"); n.textContent = l.name;
        const w = document.createElement("span"); w.className = "dim"; w.textContent = Number(l.weight).toFixed(2);
        row.append(n, w);
        d.appendChild(row);
        bits.push(`LoRA: ${l.name} ${Number(l.weight).toFixed(2)}`);
      }
      body.appendChild(d);
    }
    const src = document.createElement("div");
    src.className = "rn-rv-infosrc";
    src.textContent = rec.source
      ? `From ${rec.source}.`
      : "No record for this picture: it was not saved with metadata, and its run is not in this session or in ComfyUI's history.";
    body.appendChild(src);
    plain = bits.join("\n");
  };
  copyAll.onclick = () => navigator.clipboard?.writeText(plain);
  let token = 0;
  const sm = /:run-(raw|before)$/.exec(String(node?.id || ""));
  const stage = sm ? (sm[1] === "raw" ? "raw" : "before_post") : "";
  const showKept = (on) => {
    keptMark.style.display = on ? "" : "none";
    card.classList.toggle("kept", !!on);
  };
  const refresh = async (entry, slot) => {
    const my = ++token;
    body.replaceChildren(sec("", "Reading\u2026", true));
    savedFor(entry, sm ? 0 : slot, stage).then((found) => {
      if (my === token) showKept(found && !found.missing && found.kept);
    });
    const rec = await gatherInfo(owner, entry, slot);
    if (my !== token) return;
    draw(rec);
  };
  return { refresh, dispose: () => { card.remove(); tab.remove(); } };
}

export function openFullscreen(node) {
  if (node._rnFsPrev) return;                       // already open
  const ov = document.createElement("div");
  ov.className = "rn-rv-fsov";
  for (const t of ["pointerdown", "pointermove", "pointerup", "click", "dblclick", "keydown"]) {
    ov.addEventListener(t, (e) => e.stopPropagation());
  }
  // the backdrop is not a picture: no browser menu on it
  ov.addEventListener("contextmenu", (e) => { e.preventDefault(); e.stopPropagation(); });
  const bar = document.createElement("div");
  bar.className = "rn-rv-fsbar";
  const ttl = document.createElement("span");
  ttl.className = "ttl";
  ttl.textContent = "RedNode Image Review";
  const hint = document.createElement("span");
  hint.className = "hint";
  hint.textContent = "Esc closes. Wheel over the picture zooms, drag moves it; wheel over "
                   + "the strip scrolls it. Left and right walk the history, up and down the "
                   + "frames of a batch. Right-click for the menu.";
  const x = document.createElement("button");
  x.className = "rn-rv-fsx";
  x.textContent = "Close  (Esc)";
  bar.append(ttl, hint, x);
  const fshost = document.createElement("div");
  fshost.className = "rn-rv-wrap rn-rv-fshost";
  ov.append(bar, fshost);
  document.body.appendChild(ov);
  node._rnFsCard = infoCard(node, ov);

  const step = (dir) => {
    const h = hist(node);
    if (!h.length) return;
    const at = node._rnView || 0;
    node._rnView = dir === "first" ? 0
                 : dir === "last" ? h.length - 1
                 : Math.max(0, Math.min(h.length - 1, at + dir));
    render(node);
  };
  // The wheel means two things in the room, by where the pointer is. Over the
  // strip it scrolls the strip, as shift+wheel does on the node. Over the picture
  // it zooms, and that listener is on the picture itself (roomZoom); it stops the
  // event, so nothing here can also act on it. Anywhere else it does nothing, and
  // never reaches the canvas underneath.
  ov.addEventListener("wheel", (e) => {
    if (e.target?.closest?.(".rn-rv-info")) { e.stopPropagation(); return; }   // the card scrolls itself
    e.preventDefault();
    e.stopPropagation();
    const strip = fshost.querySelector(".rn-rv-strip");
    const over = e.target === strip || e.target?.closest?.(".rn-rv-strip") === strip;
    if (strip && over) strip.scrollLeft = (strip.scrollLeft || 0) + e.deltaY;
  }, { passive: false });
  arrowKeys(fshost, step, (d) => stepSlot(node, d));
  panelHotkey(fshost, "s", keepKey(node));
  panelHotkey(fshost, "k", keepKey(node));

  // a hosted panel not shown yet (the Run tab's picture) has no root: a spare
  // one stands in, so "open" never reads as closed and Close still works
  node._rnFsPrev = node._rnRootEl || document.createElement("div");
  node._rnRootEl = fshost;
  const close = () => {
    if (!node._rnFsPrev) return;
    node._rnRootEl = node._rnFsPrev;
    node._rnFsPrev = null;
    node._rnFsClose = null;
    node._rnFsCard?.dispose?.();
    node._rnFsCard = null;
    forgetArrowKeys(fshost);
    forgetHotkeys(fshost);
    ov.remove();
    document.removeEventListener("keydown", onKey, true);
    render(node);
  };
  // Esc always closes. The arrows are handled here as well as through arrowKeys,
  // because the room appears under a pointer that has not moved yet and the hover
  // rule only takes hold once it does. rednode_keys stops the event when it acts
  // first, so a press never moves the view twice.
  const onKey = (e) => {
    const tag = (document.activeElement?.tagName || "").toLowerCase();
    if (tag === "input" || tag === "textarea" || tag === "select") return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const vert = { ArrowUp: -1, PageUp: -1, ArrowDown: 1, PageDown: 1 }[e.key];
    const dir = { ArrowLeft: -1, ArrowRight: 1, Home: "first", End: "last" }[e.key];
    if (vert === undefined && dir === undefined) return;
    e.preventDefault();
    e.stopPropagation();
    if (vert !== undefined) stepSlot(node, vert);
    else step(dir);
  };
  x.onclick = close;
  document.addEventListener("keydown", onKey, true);
  node._rnFsClose = close;
  render(node);
}

// Zoom and pan inside the room. The wheel over the picture zooms about the
// pointer, a drag moves it while zoomed, and a new picture starts back at 1:1.
// It is a transform on the img alone, so the corner tags, the batch count and
// the right-click menu stay exactly where they were.
function roomZoom(node, main, img, view) {
  const key = view + ":" + (img.src || "");
  if (node._rnZoomKey !== key) {
    node._rnZoomKey = key;
    node._rnZoom = { s: 1, x: 0, y: 0 };
  }
  const z = node._rnZoom;
  const apply = () => {
    img.style.transform = z.s === 1 ? "" : `translate(${z.x}px, ${z.y}px) scale(${z.s})`;
    main.style.cursor = z.s > 1 ? "grab" : "";
  };
  apply();
  main.addEventListener("wheel", (e) => {
    e.preventDefault();
    e.stopPropagation();
    // the point under the pointer stays under the pointer: measured from the
    // picture's centre, which is where the transform is anchored
    const r = main.getBoundingClientRect();
    const px = e.clientX - (r.left + r.width / 2);
    const py = e.clientY - (r.top + r.height / 2);
    let s2 = Math.max(1, Math.min(8, z.s * (e.deltaY < 0 ? 1.25 : 0.8)));
    if (s2 <= 1.001) s2 = 1;
    if (s2 === z.s) return;
    const k = s2 / z.s;
    z.x = px - (px - z.x) * k;
    z.y = py - (py - z.y) * k;
    z.s = s2;
    if (s2 === 1) { z.x = 0; z.y = 0; }
    apply();
  }, { passive: false });
  main.addEventListener("pointerdown", (e) => {
    if (z.s === 1 || e.button) return;            // 1:1 has nowhere to go; left only
    e.preventDefault();
    e.stopPropagation();
    let lx = e.clientX, ly = e.clientY;
    main.style.cursor = "grabbing";
    const move = (ev) => {
      z.x += ev.clientX - lx;
      z.y += ev.clientY - ly;
      lx = ev.clientX;
      ly = ev.clientY;
      apply();
    };
    const up = () => {
      document.removeEventListener("pointermove", move, true);
      document.removeEventListener("pointerup", up, true);
      apply();
    };
    document.addEventListener("pointermove", move, true);
    document.addEventListener("pointerup", up, true);
  });
}

// ---- render ----------------------------------------------------------------
function render(node) {
  const root = node._rnRootEl;
  if (!root) return;
  const h = hist(node);
  const view = Math.min(node._rnView || 0, Math.max(0, h.length - 1));
  node._rnView = view;
  // render() rebuilds the strip, which resets its scroll to the start. Clicking a
  // thumbnail you had scrolled to therefore snapped the strip back to the newest
  // image and looked like the click had landed on the wrong one. Carry the scroll
  // across the rebuild; only a NEW arrival deserves the jump home (length is the
  // wrong signal for that: at the history cap an arrival does not grow the list).
  const keepScroll = root.querySelector(".rn-rv-strip")?.scrollLeft || 0;
  const grew = !!node._rnJumpHome || !root.querySelector(".rn-rv-strip");
  node._rnJumpHome = false;
  root.replaceChildren();

  const main = document.createElement("div");
  main.className = "rn-rv-main";
  if (!h.length) {
    const empty = document.createElement("div");
    empty.className = "rn-rv-empty";
    empty.textContent = "Images land here as they are generated, newest on top; the strip "
                      + "remembers earlier runs. Right-click any of them for Copy or Rerun.";
    main.appendChild(empty);
  } else {
    const entry = h[view];
    // which frame of a batch is up: kept while the view stays, first frame on
    // a new view, and clamped in case the entry shrank underneath it
    const slot = node._rnSlotFor === view
      ? Math.max(0, Math.min(node._rnSlot || 0, entry.files.length - 1)) : 0;
    node._rnSlot = slot;
    node._rnSlotFor = view;
    const img = document.createElement("img");
    const fullPic = !!node._rnFsPrev || fullOnNode(node);
    img.decoding = "async";
    const target = fullPic ? fileUrl(entry.files[slot]) : nodeUrl(entry.files[slot]);
    if (node._rnFsPrev) {
      // the room: the copy at once, the file when it is in
      img.dataset.rnCopy = "1";
      img.src = roomCopyUrl(entry.files[slot]);
      swapInWhenReady(img, target);
    } else {
      img.src = target;
    }
    img.onerror = () => {
      // the copy the room opened on is missing: straight to the file, no verdict yet
      if (img.dataset.rnCopy) {
        delete img.dataset.rnCopy;
        img.src = target;
        return;
      }
      // the resize route first failing (an older install, no webp encoder) costs
      // sharpness, never the picture: try the original before calling it gone
      if (!fullPic && !img.dataset.rnFullTried) {
        img.dataset.rnFullTried = "1";
        img.src = fileUrl(entry.files[slot]);
        return;
      }
      const gone = document.createElement("div");
      gone.className = "rn-rv-empty";
      // A preview lives in temp and does not survive a restart. If a RedNode Save
      // node filed that same run the real output is still on disk, and the prompt id
      // both nodes already share is enough to find it.
      recover(entry, slot).then((r) => {
        if (r.file) {
          entry.files[slot] = r.file;
          entry.recovered = true;
          node.graph?.change?.();
          render(node);
          return;
        }
        gone.textContent = goneText(r);
        main.replaceChildren(gone);
      });
    };
    // THE SIZE IS THE ORIGINAL'S. On the node the picture is a resized copy, so its own
    // naturalWidth would label the copy; only a loaded original may set the size, and
    // otherwise the server reads it from the file's header. `dimsFor` says which file the
    // size belongs to, so a label saved from a copy before this is checked again once.
    const f0 = entry.files[slot];
    const setDims = (w, h) => {
      const dims = `${w} × ${h}`;
      if (entry.dims === dims && entry.dimsFor === f0.filename) return;
      entry.dims = dims;
      entry.dimsFor = f0.filename;
      node.graph?.change?.();
      if (node._rnStatsEl) node._rnStatsEl.textContent = statsLine(entry);
    };
    img.onload = () => {
      if (fullPic || img.dataset.rnFullTried) setDims(img.naturalWidth, img.naturalHeight);
    };
    if (!fullPic && entry.dimsFor !== f0.filename) {
      api.fetchApi(`/rednode/image_size?${fileArgs(f0)}`)
        .then((r) => r.json())
        .then((d) => { if (d && d.w && d.h) setDims(d.w, d.h); })
        .catch(() => { /* no size is better than the copy's size */ });
    }
    main.appendChild(img);
    if (node._rnFsPrev) roomZoom(node, main, img, view);
    if (node._rnFsPrev) node._rnFsCard?.refresh?.(entry, slot);
    const corner = document.createElement("div");
    corner.className = "rn-rv-corner";
    const tag = document.createElement("span");
    tag.className = "rn-rv-tag" + (view === 0 ? "" : " old");
    tag.textContent = view === 0 ? "latest" : `${view + 1} back`;
    const stats = document.createElement("div");
    stats.className = "rn-rv-stats";
    stats.textContent = statsLine(entry);
    node._rnStatsEl = stats;
    corner.append(tag, stats);          // tag first: the size reads under the label
    main.appendChild(corner);
    if (entry.files.length > 1) {
      const cnt = document.createElement("span");
      cnt.className = "rn-rv-cnt";
      cnt.textContent = `${slot + 1} of ${entry.files.length}`;
      cnt.title = `This run made ${entry.files.length} pictures. Click one in the column to view it.`;
      main.appendChild(cnt);
      const col = document.createElement("div");
      col.className = "rn-rv-batch";
      // its own wheel: the column scrolls, and the event goes no further, so
      // the canvas zoom under the node and the room's picture zoom stay still
      col.addEventListener("wheel", (e) => {
        e.preventDefault();
        e.stopPropagation();
        col.scrollTop = (col.scrollTop || 0) + e.deltaY;
      }, { passive: false });
      entry.files.forEach((f, k) => {
        const b = document.createElement("div");
        b.className = "rn-rv-bth" + (k === slot ? " cur" : "");
        b.title = `Picture ${k + 1} of ${entry.files.length}. Click to view.`;
        const ti = document.createElement("img");
        ti.loading = "lazy";
        ti.decoding = "async";
        ti.src = thumbUrl(f);
        ti.onerror = () => { if (!ti.dataset.rnFullTried) { ti.dataset.rnFullTried = "1"; ti.src = fileUrl(f); } };
        b.appendChild(ti);
        b.onclick = (e) => { e.stopPropagation(); node._rnSlot = k; node._rnSlotFor = view; render(node); };
        b.addEventListener("dblclick", (e) => e.stopPropagation());
        b.addEventListener("contextmenu", (e) => {
          e.preventDefault(); e.stopPropagation();
          openMenu(node, entry, view, e, k);
        });
        col.appendChild(b);
      });
      main.appendChild(col);
    }
    // Corner glyph or a double-click on the picture, the pack's gesture for "bigger".
    // The same two close it again from inside the room.
    const inRoom = !!node._rnFsPrev;
    const toggleRoom = () => { if (node._rnFsPrev) node._rnFsClose?.(); else openFullscreen(node); };
    const fs = document.createElement("button");
    fs.className = "rn-rv-fs";
    fs.textContent = inRoom ? "✕" : "⛶";
    fs.title = inRoom ? "Back to the node (Esc)."
                      : "View full screen. The strip, the arrows and the menu all come along.";
    fs.onclick = (e) => { e.stopPropagation(); toggleRoom(); };
    main.appendChild(fs);
    main.addEventListener("dblclick", (e) => {
      e.preventDefault(); e.stopPropagation();
      toggleRoom();
    });
    main.addEventListener("contextmenu", (e) => {
      e.preventDefault(); e.stopPropagation();
      openMenu(node, entry, view, e, slot);
    });
  }
  root.appendChild(main);

  const strip = document.createElement("div");
  strip.className = "rn-rv-strip";
  h.forEach((entry, i) => {
    const th = document.createElement("div");
    th.className = "rn-rv-th" + (i === view ? " cur" : "") + (i === 0 ? " newest" : "");
    markKept(entry, 0, stageOf(node), th);
    const img = document.createElement("img");
    // Fetched as the strip reaches them, and decoded off the main thread. This used to
    // pull and decode every entry in the history the moment the node drew, which across
    // two review nodes with a long history is a lot of bitmaps held in memory for
    // pictures nobody has scrolled to yet.
    img.loading = "lazy";
    img.decoding = "async";
    img.src = thumbUrl(entry.files[0]);
    img.onerror = () => {
      // The resize route before the recovery path: an older install, a missing Pillow
      // webp encoder or any 500 should cost sharpness and memory, never the picture.
      if (!img.dataset.rnFullTried) {
        img.dataset.rnFullTried = "1";
        img.src = fileUrl(entry.files[0]);
        return;
      }
      // Recover here too, not just on the big picture. Only the viewed entry ever
      // triggered the main image's error, so every OTHER slot in the strip stayed
      // "gone" even when RedNode Save still had the real file on disk.
      if (entry.recovered) {                       // already tried and failed
        th.appendChild(Object.assign(document.createElement("div"),
                                     { className: "gone", textContent: "gone" }));
        return;
      }
      recover(entry).then((r) => {
        if (!r.file) {
          // the strip has room for one word; the reason rides on the tooltip so the
          // thumbnail can still say WHY without becoming a paragraph
          th.appendChild(Object.assign(document.createElement("div"),
                                       { className: "gone", textContent: "gone",
                                         title: goneText(r) }));
          return;
        }
        entry.files[0] = r.file;
        entry.recovered = true;
        node.graph?.change?.();
        render(node);
      });
    };
    th.title = i === 0 ? "The newest image." : `${i + 1} runs back. Click to view.`;
    th.appendChild(img);
    th.onclick = () => { node._rnView = i; render(node); };
    th.addEventListener("contextmenu", (e) => {
      e.preventDefault(); e.stopPropagation();
      openMenu(node, entry, i, e);
    });
    strip.appendChild(th);
  });
  if (h.length) {
    root.appendChild(strip);
    strip.scrollLeft = grew ? 0 : keepScroll;
    // and keep the selected thumbnail visible when the view moved on its own
    // (rerun, remove, keyboard), without fighting a scroll you just made
    const cur = strip.children[view];
    const vis = Number(strip.clientWidth);
    if (cur && !grew && Number.isFinite(vis) && vis > 0) {
      const left = Number(cur.offsetLeft);
      const wide = Number(cur.offsetWidth) || THUMB_H;
      if (Number.isFinite(left)) {
        if (left < strip.scrollLeft) strip.scrollLeft = Math.max(0, left - 4);
        else if (left + wide > strip.scrollLeft + vis) {
          strip.scrollLeft = left + wide - vis + 4;
        }
      }
    }
  }

  if (node._rnWidget?.options) node._rnWidget.options.getMinHeight = () => MIN_PANEL_H;
  if (!node._rnSized) {
    node._rnSized = true;
    node.setSize([Math.max(node.size[0], NODE_MIN_W), Math.max(node.size[1], 380)]);
  }
  node.graph?.setDirtyCanvas(true, true);
}

// ---- build -----------------------------------------------------------------
function build(node) {
  if (!node.addDOMWidget || node._rnWidget) return;
  const wrap = document.createElement("div");
  wrap.className = "rn-rv-wrap";
  for (const t of ["pointerdown", "pointerup", "pointermove", "click", "dblclick", "keydown"]) {
    wrap.addEventListener(t, (e) => e.stopPropagation());
  }
  // The plain wheel over the WHOLE node is handed straight to the canvas, so zooming
  // works exactly as over empty canvas. Shift+wheel is the one exception: it scrolls
  // the thumbnail strip sideways for long histories.
  wrap.addEventListener("wheel", (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.shiftKey) {
      const strip = wrap.querySelector(".rn-rv-strip");
      if (strip) strip.scrollLeft = (strip.scrollLeft || 0) + e.deltaY;
      return;
    }
    app.canvas?.processMouseWheel?.(e);
  }, { passive: false });
  node._rnRootEl = wrap;

  const w = node.addDOMWidget("rednode_review_ui", "rednode_review_ui", wrap, {
    serialize: false,
    getMinHeight: () => MIN_PANEL_H,
  });
  w.element = wrap;
  w.options.getMinHeight = () => MIN_PANEL_H;
  w.options.minNodeSize = [NODE_MIN_W, MIN_PANEL_H + 60];
  node._rnWidget = w;

  // arrows walk the history while the pointer is over the panel, the way any photo
  // viewer behaves. 0 is the newest, so right goes back in time. Up and down walk
  // the frames of a batch instead.
  arrowKeys(wrap, (dir) => {
    const h = hist(node);
    if (!h.length) return;
    const at = node._rnView || 0;
    node._rnView = dir === "first" ? 0
                 : dir === "last" ? h.length - 1
                 : Math.max(0, Math.min(h.length - 1, at + dir));
    render(node);
  }, (dir) => stepSlot(node, dir));
  panelHotkey(wrap, "s", keepKey(node));
  panelHotkey(wrap, "k", keepKey(node));

  // The frontend assigns node.imgs from every executed event and draws them under the
  // widgets. That is the stock PreviewImage picture, which would show every image twice.
  // The panel owns display here, so the assignment is swallowed at the property level;
  // overriding onExecuted alone does not stop it on current frontends.
  try {
    Object.defineProperty(node, "imgs", {
      get() { return undefined; },
      set(v) { /* the history strip is the display */ },
      configurable: true,
    });
  } catch (e) { /* already defined: the noop onExecuted still catches most of it */ }

  render(node);
}

// THE SAME PANEL, HOSTED: the Workspace's Run tab shows this history for its own runs.
// A host is a plain object carrying what the panel keeps on a node (properties, the
// view and slot, the root element); it has no widget and no size of its own.
export function mountReviewPanel(host, el) {
  injectStyle();
  host.properties ||= {};
  host.size ||= [0, 0];
  host.setSize ||= () => {};
  host._rnSized = true;
  el.classList.add("rn-rv-wrap", "rn-rv-hosted");
  for (const t of ["pointerdown", "pointerup", "pointermove", "click", "dblclick", "keydown"]) {
    el.addEventListener(t, (e) => e.stopPropagation());
  }
  el.addEventListener("wheel", (e) => {
    if (!e.shiftKey) return;                       // the plain wheel scrolls the panel
    e.preventDefault();
    const strip = el.querySelector(".rn-rv-strip");
    if (strip) strip.scrollLeft = (strip.scrollLeft || 0) + e.deltaY;
  }, { passive: false });
  host._rnRootEl = el;
  arrowKeys(el, (dir) => {
    const h = hist(host);
    if (!h.length) return;
    const at = host._rnView || 0;
    host._rnView = dir === "first" ? 0
                 : dir === "last" ? h.length - 1
                 : Math.max(0, Math.min(h.length - 1, at + dir));
    render(host);
  }, (dir) => stepSlot(host, dir));
  render(host);
}

export function pushReviewEntry(host, images, promptId) {
  pushEntry(host, images.map((f) => ({ ...f })), promptId);
}

// every execution of one of our nodes appends to that node's history, paired with the
// prompt_id that made it — the key that unlocks Rerun later
// the clock starts when the run does; the id ties it to the arrival later
api.addEventListener("execution_start", (e) => {
  const id = e?.detail?.prompt_id;
  if (!id) return;
  runStarted.set(id, Date.now());
  if (runStarted.size > 40) runStarted.delete(runStarted.keys().next().value);
});

api.addEventListener("executed", (e) => {
  const d = e.detail || {};
  const images = d.output?.images;
  if (!Array.isArray(images) || !images.length) return;
  const targetId = d.display_node ?? d.node;
  const seen = new Set();
  const walk = (graph) => {
    if (!graph || seen.has(graph)) return;
    seen.add(graph);
    for (const n of (graph._nodes || graph.nodes || [])) {
      if (n.type === NODE_NAME && String(n.id) === String(targetId)) {
        pushEntry(n, images.map((f) => ({ ...f })), d.prompt_id ?? null);
        return;
      }
      if (n.subgraph) walk(n.subgraph);
    }
  };
  walk(app.graph);
});

app.registerExtension({
  name: "RedNode.Review",
  async beforeRegisterNodeDef(nodeType, nodeData) {
    if (nodeData?.name !== NODE_NAME) return;
    injectStyle();

    const onCreated = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function () {
      onCreated?.apply(this, arguments);
      injectStyle();
      build(this);
    };

    const onConfigure = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function () {
      onConfigure?.apply(this, arguments);
      requestAnimationFrame(() => render(this));
    };

    // a node leaving the graph (delete, workflow switch) closes its room; otherwise
    // the overlay would outlive the node and hold a render target nothing draws to
    const onRemoved = nodeType.prototype.onRemoved;
    nodeType.prototype.onRemoved = function () {
      this._rnFsClose?.();
      onRemoved?.apply(this, arguments);
    };

    // PreviewImage's own onExecuted would draw the stock image widget under our panel
    nodeType.prototype.onExecuted = function () {};

    const onMenu = nodeType.prototype.getExtraMenuOptions;
    nodeType.prototype.getExtraMenuOptions = function (canvas, options) {
      const out = onMenu?.apply(this, arguments);
      const node = this;
      (options || []).push({
        content: fullOnNode(node) ? "Show the smaller picture on the node"
                                  : "Show the full-size picture on the node",
        callback: () => toggleFullOnNode(node),
      });
      return out;
    };
  },
});
