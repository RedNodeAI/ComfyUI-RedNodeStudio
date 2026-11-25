import * as _appmod from "../../scripts/app.js";
const { app } = _appmod;
import { api } from "../../scripts/api.js";
import { writeCfg, render, promptKeyFor, pruneToNode, advanceSeeds } from "./rednode_workspace.js";
import { batchState, batchStrip, sourceView, waitForRun, liveState, liveNode } from "./rednode_ws_batch.js";

// THE BATCH QUEUE, shared by every tab whose folder batch feeds it (MOSS Remake, Img2Img, Upscale). The folder adds
// runs, each a snapshot of the prompt as it was when added (the folder picture put in by the tab's own copy, each
// repeat on the next seed unless the seed is random), so settings can change and another batch be added behind. The
// queue hands one run to ComfyUI at a time and waits for it to end, so waiting runs can be reordered, held or removed.
// It lives in the page (a reload empties it); what each folder picture made is kept on the node, a few each.
//
// A tab describes itself with a spec:
//   choice      data-choice prefix (the tab key when left out)
//   precheck    (node) => why the batch cannot be added, or ""
//   confirm     (node, n) => a warning the user may overrule, or ""
//   copy        (node, base, file, k) => { prompt, seed }: the queued copy for one picture and repeat k
//   repeats     { get(node), set(node, n) } when repeats mean anything (a seeded render), else left out
//   onSubmit    (node, pid, item) after ComfyUI took a run, for a tab that claims its result
//   chain       { get(node), feed(c, entry, prompt) } when a run may repeat on its own result: get is how many
//               times (0 is off), feed puts the finished picture into a queued copy's config as the picture
//   loadImages  (node) => whether the strip may load thumbnails
const HIST_KEEP = 8;
const KEEP_DONE = 30;
export const CHAIN_MAX = 10;

function Q(node, key) {
  const all = node._rnQ ||= liveState(node).q;     // shared with a rebuilt node (rednode_ws_batch.js)
  return all[key] ||= { line: [], now: null, done: [], spec: null };
}
export const queueLine = (node, key) => Q(node, key).line;
export const queueDone = (node, key) => Q(node, key).done;
export const queueNow = (node, key) => Q(node, key).now;
export const queueCount = (node, key) => Q(node, key).line.length + (Q(node, key).now ? 1 : 0);
export function queueHist(node, key) {
  const p = node.properties ||= {};
  const all = p.rn_batch_hist ||= {};
  // the MOSS Remake kept its own before the queue was shared
  if (key === "moss_mood" && p.rn_moss_hist) { all[key] ||= p.rn_moss_hist; delete p.rn_moss_hist; }
  return all[key] ||= {};
}
export const queuePaused = (node, key) => !!node.properties?.rn_batch_paused?.[key];
export function setQueuePaused(node, key, on) {
  ((node.properties ||= {}).rn_batch_paused ||= {})[key] = !!on;
}
const cp = (key, spec) => spec?.choice || key;
const shortName = (f) => String(f).split(/[\\/]/).pop();
export const queueFileUrl = (r, px) => {
  const q = new URLSearchParams({ filename: r.filename || "", subfolder: r.subfolder || "", type: r.type || "output" });
  return api.apiURL(px ? `/rednode/thumb?${q}&px=${px}` : `/view?${q}`);
};
const showing = (node, key) => sourceView(node, key, [["queue"]]) === "queue";
const repeatsOf = (node, spec) => (spec?.repeats
  ? Math.max(1, Math.min(20, Math.round(+spec.repeats.get(node) || 1))) : 1);
const chainOf = (node, spec) => (spec?.chain
  ? Math.max(0, Math.min(CHAIN_MAX, Math.round(+spec.chain.get(node) || 0))) : 0);
// a finished picture as the galleries name one ("sub/name.png [output]"), and such a name back as its parts
const entryOf = (r) => {
  const name = r.subfolder ? `${r.subfolder}/${r.filename}` : r.filename;
  return r.type && r.type !== "input" ? `${name} [${r.type}]` : name;
};
const entryFile = (f) => {
  const m = /^(.*?)(?:\s*\[(input|output|temp)\])?$/.exec(String(f));
  const name = (m?.[1] || "").trim().replace(/\\/g, "/"), at = name.lastIndexOf("/");
  return { filename: at < 0 ? name : name.slice(at + 1), subfolder: at < 0 ? "" : name.slice(0, at),
           type: m?.[2] || "input" };
};

// REPEAT ON RESULT: the run that follows `item`, the same prompt with the picture it made put in by the tab's
// feed. It goes to the front of the line, so one picture's repeats finish before the next picture starts.
function chainItem(spec, item, result) {
  const entry = entryOf(result);
  const p = JSON.parse(JSON.stringify(item.prompt));
  const c = JSON.parse(p[item.wsKey].inputs.config || "{}");
  spec.chain.feed(c, entry, p);
  p[item.wsKey].inputs.config = JSON.stringify(c);
  return { qid: `q${Date.now().toString(36)}c${item.step + 1}`, file: item.file, src: entry, rep: item.rep,
           reps: item.reps, seed: item.seed, prompt: p, wsKey: item.wsKey, held: false,
           chain: item.chain - 1, step: item.step + 1, steps: item.steps };
}

/** The prompt as it is now, cut to this Workspace: the base each queued copy starts from. */
export async function queueBase(node) {
  const { output } = await app.graphToPrompt();
  const wsKey = promptKeyFor(output, node);
  if (!wsKey) throw new Error("the Workspace is not in the queued graph");
  return { pruned: pruneToNode(output, wsKey), wsKey };
}
/** The queued copy's Workspace config, edited by fn, and the copy itself. */
export function queueCopyConfig({ pruned, wsKey }, fn) {
  const p = JSON.parse(JSON.stringify(pruned));
  const c = JSON.parse(p[wsKey].inputs.config || "{}");
  const extra = fn(c) || {};
  p[wsKey].inputs.config = JSON.stringify(c);
  return { prompt: p, ...extra };
}
/** The seed for repeat k: the next one along, unless the seed is random. */
export function queueSeed(c, k) {
  const m = c.models ||= {};
  if (k > 0 && !m.seed_random) m.seed = ((Number(m.seed) || 0) + k) % 4294967296;
  return m.seed_random ? "Random" : m.seed;
}
async function submit(prompt) {
  const res = await api.fetchApi("/prompt", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt, client_id: api.clientId ?? api.socket?.clientId }),
  });
  const d = await res.json().catch(() => ({}));
  if (!res.ok || d.error) throw new Error(d.error?.message || d.error || `queue refused it (${res.status})`);
  return String(d.prompt_id || "");
}

/** Add the folder pictures at `order` to the queue, each with its repeats, from the settings as they are now. */
export async function queueAdd(node, key, spec, order) {
  const st = batchState(node, key);
  const n = await queueAddFiles(node, key, spec, order.map((i) => st.files[i]));
  if (n) {
    st.note = `Added ${n} run${n === 1 ? "" : "s"} to the queue: ${order.length} picture${order.length === 1 ? "" : "s"}`
            + (n > order.length ? ` x ${n / order.length}` : "") + ". Change settings and add again to queue another batch.";
    render(node);
  }
}
/** The same for pictures named directly, a single picture included; how many runs were added. */
export async function queueAddFiles(node, key, spec, files) {
  const q = Q(node, key);
  q.spec = spec;
  const why = spec.precheck?.(node);
  if (why) { alert(why); return 0; }
  if (!files.length) return 0;
  const doubt = spec.confirm?.(node, files.length);
  if (doubt && !confirm(doubt)) return 0;
  const reps = repeatsOf(node, spec);
  const chain = chainOf(node, spec);
  const base = await queueBase(node);
  let n = 0;
  for (const file of files) {
    for (let k = 0; k < reps; k++) {
      const { prompt, seed } = spec.copy(node, base, file, k);
      q.line.push({ qid: `q${Date.now().toString(36)}${(n++).toString(36)}`, file,
                    rep: k + 1, reps, seed: seed ?? "", prompt, held: false,
                    wsKey: base.wsKey, chain, step: 0, steps: chain });
    }
  }
  advanceSeeds(base.pruned, Object.keys(base.pruned));
  render(node);
  queueAdvance(node, key);
  return n;
}

// the picture a finished run made, as the run page ranks them: a saved copy, then a preview, then the kept result
async function runPicture(pid) {
  const res = await api.fetchApi(`/history/${encodeURIComponent(pid)}`);
  const d = await res.json().catch(() => ({}));
  let best = null, rank = -1;
  for (const o of Object.values(d?.[pid]?.outputs || {})) {
    for (const [k, rk] of [["rn_run_images", 5], ["images", 1], ["rn_final_images", 0]]) {
      const arr = o?.[k];
      if (Array.isArray(arr) && arr.length && rk > rank) { best = arr[0]; rank = rk; }
    }
  }
  return best ? { filename: best.filename, subfolder: best.subfolder || "", type: best.type || "output" } : null;
}

/** A run ComfyUI took from its own Run button, past this queue: when it ends, its picture goes on the queue as
 *  the first repeat. `run` is { prompt, wsKey, seed, chain }, the prompt cut to the Workspace as it was queued. */
export async function queueChainAfter(node, key, spec, pid, run) {
  if (!(run.chain > 0) || !spec?.chain) return;
  liveState(node);                                  // so a workflow switch before the end still finds the node
  const { ok } = await waitForRun(pid);
  if (!ok) return;
  let result = null;
  try { result = await runPicture(pid); } catch (e) { result = null; }
  if (!result) return;
  node = liveNode(node);
  const q = Q(node, key);
  q.spec = spec;
  q.line.unshift(chainItem(spec, { file: "", rep: 1, reps: 1, seed: run.seed ?? "", prompt: run.prompt,
                                   wsKey: run.wsKey, chain: run.chain, step: 0, steps: run.chain }, result));
  if (showing(node, key) || node._rnTab === key) render(node);
  queueAdvance(node, key);
}

/** Hand the next waiting run to ComfyUI when nothing of this queue is running and it is not paused. */
export function queueAdvance(node, key) {
  const q = Q(node, key);
  if (q.now || queuePaused(node, key)) return;
  const next = q.line.find((x) => !x.held);
  if (!next) return;
  q.line.splice(q.line.indexOf(next), 1);
  q.now = next;
  next.state = "Queued";
  if (showing(node, key)) render(node);
  (async () => {
    let ok = false, why = "";
    try {
      next.pid = await submit(next.prompt);
      q.spec?.onSubmit?.(liveNode(node), next.pid, next);
      next.state = "Running";
      if (showing(liveNode(node), key)) render(liveNode(node));
      ({ ok, why } = await waitForRun(next.pid));
    } catch (e) {
      why = e?.message || String(e);
    }
    // the workflow may have been switched away and back while this ran: the rebuilt node is the one to update
    node = liveNode(node);
    const st = batchState(node, key);
    const i = st.files.indexOf(next.file);
    const rec = { file: next.file, src: next.src, step: next.step, steps: next.steps, rep: next.rep,
                  reps: next.reps, seed: next.seed, ok, why, ts: Date.now() };
    if (ok) {
      try { rec.result = await runPicture(next.pid); } catch (e) { rec.result = null; }
      if (rec.result && next.file) {
        const h = queueHist(node, key);
        (h[next.file] ||= []).unshift({ ...rec.result, ts: rec.ts });
        h[next.file].length = Math.min(h[next.file].length, HIST_KEEP);
      }
      if (next.chain > 0 && q.spec?.chain) {
        // the picture it made goes back in, ahead of the other waiting runs
        if (rec.result) q.line.unshift(chainItem(q.spec, next, rec.result));
        else rec.note = "No Picture Came Back To Repeat On";
      }
      if (i >= 0 && !st.done.includes(i)) st.done.push(i);
      if (i >= 0) st.failed = st.failed.filter((x) => x !== i);
    } else {
      if (i >= 0 && !st.failed.includes(i)) { st.failed.push(i); st.why[i] = why || "the run failed"; }
      // a stop or an error holds the queue, so the next run does not start on its heels
      setQueuePaused(node, key, q.line.length > 0);
    }
    q.done.unshift(rec);
    q.done.length = Math.min(q.done.length, KEEP_DONE);
    q.now = null;
    render(node);
    queueAdvance(node, key);
  })();
}

/** The batch strip's options for a queue-fed folder: no run buttons, a run count on each picture, earlier runs. */
export function queueStripOpts(node, key, spec, extra = {}) {
  const hist = queueHist(node, key);
  return {
    title: "BATCH FOLDER",
    ...extra,
    runButtons: false,               // the folder adds to the Queue; the Queue runs them
    loadImages: spec.loadImages ? spec.loadImages(node) : true,
    badge: (f) => (hist[f]?.length ? String(hist[f].length) : ""),
    peekExtra: (at, host) => {
      const f = batchState(node, key).files[at];
      const runs = hist[f] || [];
      const row = document.createElement("div");
      row.style.cssText = "display:flex;flex-wrap:wrap;gap:3px";
      row.dataset.choice = `${cp(key, spec)}_peek_runs`;
      for (const r of runs) {
        const im = document.createElement("img");
        im.loading = "lazy";
        im.src = queueFileUrl(r, 64);
        im.title = `${new Date(r.ts).toLocaleString()}. Click to open it full size.`;
        im.style.cssText = "width:32px;height:32px;object-fit:cover;border-radius:3px;cursor:pointer;"
                         + "border:1px solid #2a2e35";
        im.onclick = () => window.open(queueFileUrl(r), "_blank");
        row.appendChild(im);
      }
      const cap = document.createElement("div");
      cap.className = "hint";
      cap.style.cssText = "font-size:10.5px";
      cap.textContent = runs.length ? `Earlier runs (${runs.length})` : "No runs of this picture yet";
      host.append(cap, row);
    },
  };
}

/** The source switch's Queue view, with its count. */
export const queueView = (node, key) => ["queue", `Queue (${queueCount(node, key)})`,
  "The runs waiting, the one on now and the ones done: reorder, hold or remove them."];

/** The folder strip, then the add row: Repeats Per Picture where they mean something, Add All, Add Selected. */
export function queueBatchBox(node, key, body, spec, stripExtra) {
  Q(node, key).spec = spec;
  batchStrip(node, key, body, queueStripOpts(node, key, spec, stripExtra));
  const st = batchState(node, key);
  const c = cp(key, spec);
  const row = document.createElement("div");
  row.className = "rn-ws-row";
  row.style.cssText = "gap:8px;align-items:center;flex-wrap:wrap";
  if (spec.repeats) {
    const lab = document.createElement("span");
    lab.className = "rn-ws-note";
    lab.style.cssText = "flex:none";
    lab.textContent = "Repeats Per Picture";
    const rep = document.createElement("input");
    rep.type = "number";
    rep.className = "rn-ws-filebox";
    rep.style.cssText = "flex:none;width:64px";
    rep.min = 1; rep.max = 20; rep.step = 1;
    rep.value = String(repeatsOf(node, spec));
    rep.dataset.choice = `${c}_batch_repeats`;
    rep.title = "How many times each picture runs, each on the next seed, for more results from one picture.";
    rep.addEventListener("change", () => {
      spec.repeats.set(node, Math.max(1, Math.min(20, Math.round(+rep.value || 1))));
      writeCfg(node); render(node);
    });
    row.append(lab, rep);
  }
  const add = (label, choice, order, tip) => {
    const q = document.createElement("button");
    q.className = "rn-ws-btn";
    q.style.cssText = "width:auto;padding:4px 14px;background:#2b3a4d;color:#cfe6ff;border-color:#3d5570";
    q.textContent = label;
    q.dataset.choice = choice;
    q.disabled = !order.length;
    q.title = tip;
    q.onclick = () => queueAdd(node, key, spec, order).catch((e) => alert(`Add To Queue failed: ${e.message}`));
    return q;
  };
  const sel = [...(st.sel || [])].sort((x, y) => x - y);
  row.appendChild(add("Add All To Queue", `${c}_batch_queue`, st.files.map((_, i) => i),
    "Add every picture to the Queue with the settings as they are now. Change settings and add again for "
    + "another batch behind it."));
  if (sel.length) {
    row.appendChild(add(`Add Selected (${sel.length})`, `${c}_batch_queue_sel`, sel,
                        "Add the pictures you have selected to the Queue."));
  }
  const n = queueCount(node, key);
  const qn = document.createElement("span");
  qn.className = "hint";
  qn.style.cssText = "font-size:11px";
  qn.textContent = n ? `${n} in the Queue${queuePaused(node, key) ? ", paused" : ""}` : "The Queue is empty";
  row.appendChild(qn);
  body.appendChild(row);
}

/** The Queue view: the run on now, the waiting runs with Up, Down, Hold and Remove, and the ones done. */
export function queuePage(node, key, body, spec) {
  const q = Q(node, key);
  if (spec) q.spec = spec;
  const c = cp(key, q.spec);
  const line = q.line, now = q.now, paused = queuePaused(node, key);
  const card = document.createElement("div");
  card.className = "rn-ws-card";
  const ch = document.createElement("div");
  ch.className = "ch";
  ch.textContent = "QUEUE";
  card.appendChild(ch);
  const top = document.createElement("div");
  top.className = "rn-ws-row";
  top.style.cssText = "gap:6px;flex-wrap:wrap;align-items:center";
  const tb = (label, choice, tip, fn, disabled) => {
    const b = document.createElement("button");
    b.className = "rn-ws-btn";
    b.style.cssText = "width:auto;padding:3px 12px;flex:none";
    b.textContent = label;
    b.title = tip;
    b.disabled = !!disabled;
    b.dataset.choice = choice;
    b.onclick = () => { fn(); render(node); };
    top.appendChild(b);
    return b;
  };
  tb(paused ? "Resume" : "Pause", `${c}_q_pause`,
     paused ? "Hand the next waiting run over as soon as nothing runs." : "The run on now finishes; nothing else starts.",
     () => { setQueuePaused(node, key, !paused); queueAdvance(node, key); });
  tb("Clear Waiting", `${c}_q_clear`, "Take every waiting run off the Queue. The run on now carries on.", () => {
    if (confirm(`Take all ${line.length} waiting runs off the Queue?`)) line.length = 0;
  }, !line.length);
  tb("Clear Done", `${c}_q_cleardone`, "Empty the list of finished runs. Each picture keeps its own earlier runs.",
     () => { q.done.length = 0; }, !q.done.length);
  const say = document.createElement("span");
  say.className = "hint";
  say.style.cssText = "font-size:11px";
  say.textContent = `${line.length} waiting` + (paused ? ", paused" : "")
                  + (now ? `, 1 ${now.state === "Running" ? "running" : "starting"}` : "");
  top.appendChild(say);
  card.appendChild(top);

  const thumb = (url, px, title, onclick) => {
    const im = document.createElement("img");
    im.loading = "lazy";
    im.src = url;
    im.title = title || "";
    im.style.cssText = `width:${px}px;height:${px}px;object-fit:cover;border-radius:4px;flex:none;`
                     + "border:1px solid #2a2e35" + (onclick ? ";cursor:pointer" : "");
    if (onclick) im.onclick = onclick;
    return im;
  };
  const srcUrl = (f) => queueFileUrl(entryFile(f), 80);
  const rowOf = (item, label, extra) => {
    const r = document.createElement("div");
    r.className = "rn-ws-row rn-ws-queuerow";
    r.style.cssText = "gap:8px;align-items:center;padding:3px 0;border-top:1px solid #23262c";
    r.appendChild(thumb(srcUrl(item.src || item.file), 40, item.src || item.file));
    const t = document.createElement("span");
    t.style.cssText = "flex:1;min-width:0;font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap";
    t.textContent = label;
    r.appendChild(t);
    for (const x of extra) r.appendChild(x);
    card.appendChild(r);
    return r;
  };
  const desc = (x) => shortName(x.file || entryFile(x.src || "").filename)
                    + (x.reps > 1 ? ` · Repeat ${x.rep} Of ${x.reps}` : "")
                    + (x.seed !== "" && x.seed != null ? ` · Seed ${x.seed}` : "")
                    + (x.step ? ` · On Result ${x.step} Of ${x.steps}` : x.steps ? ` · Then ${x.steps} On Result` : "");
  if (now) rowOf(now, `${now.state === "Running" ? "Running" : "Starting"}: ${desc(now)}`, []);
  line.forEach((item, i) => {
    const b = (label, tip, fn, disabled) => {
      const x = document.createElement("button");
      x.className = "rn-ws-btn";
      x.style.cssText = "width:auto;padding:2px 9px;flex:none;font-size:11.5px";
      x.textContent = label;
      x.title = tip;
      x.disabled = !!disabled;
      x.onclick = () => { fn(); render(node); queueAdvance(node, key); };
      return x;
    };
    const r = rowOf(item, `${i + 1}. ${desc(item)}${item.held ? " · Held" : ""}`, [
      b("Up", "One place earlier", () => { line.splice(i, 1); line.splice(i - 1, 0, item); }, i === 0),
      b("Down", "One place later", () => { line.splice(i, 1); line.splice(i + 1, 0, item); }, i === line.length - 1),
      b(item.held ? "Release" : "Hold", item.held ? "Back in the Queue" : "Skipped until released",
        () => { item.held = !item.held; }),
      b("Remove", "Off the Queue", () => { line.splice(line.indexOf(item), 1); }),
    ]);
    r.dataset.choice = `${c}_q_item`;
    if (item.held) r.style.opacity = "0.55";
  });
  if (!now && !line.length) {
    const e = document.createElement("div");
    e.className = "hint";
    e.style.cssText = "font-size:11px;padding:4px 0";
    e.textContent = "Nothing waiting. Add pictures from the Batch folder view: each run waits here with the settings "
                  + "it was added with." + (q.spec?.chain ? " A run set to Repeat On Result puts its repeats here." : "");
    card.appendChild(e);
  }
  if (q.done.length) {
    const dh = document.createElement("div");
    dh.className = "rn-ws-note";
    dh.style.cssText = "margin-top:6px";
    dh.textContent = `Done (${q.done.length})`;
    card.appendChild(dh);
    for (const d of q.done) {
      const res = d.result ? [thumb(queueFileUrl(d.result, 96), 48, "Click to open it full size",
                                    () => window.open(queueFileUrl(d.result), "_blank"))] : [];
      rowOf(d, `${d.ok ? "Done" : "Failed"}: ${desc(d)}${d.ok ? "" : ` · ${d.why || "the run failed"}`}`
               + (d.note ? ` · ${d.note}` : ""), res);
    }
  }
  const hint = document.createElement("div");
  hint.className = "hint";
  hint.style.cssText = "font-size:11px;margin-top:4px";
  hint.textContent = "One run goes to ComfyUI at a time, when the last one has ended. A stop or an error pauses the "
                   + "Queue. The Queue lives in this page: a reload empties it.";
  card.appendChild(hint);
  body.appendChild(card);
}
