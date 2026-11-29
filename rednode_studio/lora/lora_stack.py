"""RedNode LoRA Stack — multi-LoRA loader with per-slot randomization, trigger-word
output, and named presets.

Why it exists: with a dozen tuned LoRAs, the per-run chores are always the same —
retype the strengths, remember which ones pair, paste the trigger words. This node
saves the whole stack under a name and restores every number, toggle and keyword in
one dropdown.

Design notes:
- `stack_json` is the source of truth (a list of slot dicts). The web widget in
  web/rednode_lora_stack.js renders it; without the widget the node still works by
  editing the JSON directly, so a frontend hiccup can never break a workflow.
- Per-slot randomization rolls a strength in [rand_min, rand_max] driven by `seed`,
  so a run is reproducible: same seed + same stack = same strengths. The rolled
  values are printed once per execution and exported on `strengths_used`.
- Presets are stored next to the RedNode Studio presets (ComfyUI user dir), same
  pattern: JSON, bounded, human-editable.

Slot schema (all keys optional except name):
    {"name": "foo.safetensors", "enabled": true, "strength": 1.0,
     "clip_strength": null,          # null/absent = follow strength
     "trigger": "keywords",
     "random": false, "rand_min": 0.0, "rand_max": 2.0,
     "scale_min": -2.0, "scale_max": 2.0,
     "label": "nickname",           # display only; the file is still `name`
     "note": "free text"} # user's own notes, carried through presets

`rand_min`/`rand_max` are the random band (rolled when `random` is on).
`scale_min`/`scale_max` are UI-only: the slider's end stops. They carry through
presets so a saved stack restores the same slider feel; sampling ignores them.

UI layout (row list, drag-to-reorder, per-slot menu) is inspired by the MIT-licensed
NO8D-controls LoRA stack (github.com/no8d/ComfyUI-NO8D-controls); this is an
independent implementation.
"""

from ..core.paths import listed as _listed
from ..core.paths import safe_text as _safe_text
import json
from ..core.overrides import env as _env
import os
import random

import comfy.sd
import comfy.utils
import folder_paths
from ..core.paths import PACK_ROOT

NO_LORA = "None"
_EPS = 1e-6
CUSTOM_SENTINEL = "custom (use stack)"


# --------------------------------------------------------------- preset store

def _presets_path(make=False):
    """LoRA-stack preset store; mirrors the RedNode Studio preset location."""
    override = _env("KREA2RN_LORA_PRESETS")
    if override:
        return override
    try:
        base = os.path.join(folder_paths.get_user_directory(), "default", "rednode-krea2")
    except Exception:
        base = os.path.join(PACK_ROOT, "user_data")
    if make:
        os.makedirs(base, exist_ok=True)
    return os.path.join(base, "lora_presets.json")


def load_presets():
    try:
        with open(_presets_path(), encoding="utf-8") as f:
            data = json.load(f)
        out = {}
        for k, v in data.get("presets", {}).items():
            if isinstance(v, list):
                out[str(k)] = v
        return out
    except (OSError, ValueError):
        return {}


def save_preset(name, slots):
    path = _presets_path(make=True)
    presets = load_presets()
    presets[name] = slots
    with open(path, "w", encoding="utf-8") as f:
        json.dump({"version": 1, "presets": presets}, f, indent=2, ensure_ascii=False)
    return path


# ------------------------------------------------------------- slot handling

def parse_stack(stack_json):
    """Accepts either a bare list of slots (legacy) or {"ui": {...}, "slots": [...]}.
    Returns (slots, ui). `ui` is frontend-only (step size etc.) and passes through."""
    try:
        data = json.loads(stack_json or "[]")
    except (TypeError, ValueError) as e:
        raise ValueError(f"RedNode LoRA Stack: stack data is not valid JSON ({e})")
    if isinstance(data, dict):
        return data.get("slots") or [], data.get("ui") or {}
    if isinstance(data, list):
        return data, {}
    raise ValueError("RedNode LoRA Stack: stack data must be a list of slots")


def parse_slots(stack_json):
    slots, _ui = parse_stack(stack_json)
    clean = []
    for i, s in enumerate(slots, 1):
        if not isinstance(s, dict):
            raise ValueError(f"RedNode LoRA Stack: slot {i} must be an object")
        # title rows are labels for grouping — kept (so presets keep their layout)
        # but never loaded, never rolled, never contribute keywords
        if s.get("type") == "title":
            clean.append({"type": "title", "text": str(s.get("text", "") or ""),
                          "color": s.get("color") or None,
                          "text_color": s.get("text_color") or None})
            continue
        name = str(s.get("name", NO_LORA))

        def _num(key, default):
            try:
                return float(s.get(key, default))
            except (TypeError, ValueError):
                raise ValueError(f"RedNode LoRA Stack: slot {i} ({name}) has a non-numeric {key}")

        clip_s = s.get("clip_strength", None)
        clean.append({
            "type": "lora",
            "color": s.get("color") or None,
            # optional nickname shown instead of the filename (display only)
            "label": str(s.get("label", "") or "").strip() or None,
            # free-text note you keep about this LoRA (never affects sampling)
            "note": str(s.get("note", "") or "") or None,
            # colour of the nickname text (display only)
            "label_color": str(s.get("label_color", "") or "").strip() or None,
            # where this LoRA came from, stamped by the info lookup so a SHARED workflow
            # can point someone at the exact model version even without the file
            "civitai": s.get("civitai") if isinstance(s.get("civitai"), dict) else None,
            "name": name,
            "enabled": bool(s.get("enabled", True)),
            "strength": _num("strength", 1.0),
            "clip_strength": None if clip_s is None else float(clip_s),
            "trigger": str(s.get("trigger", "") or "").strip(),
            "random": bool(s.get("random", False)),
            "rand_step": _num("rand_step", 0.0),
            "rand_min": _num("rand_min", 0.0),
            "rand_max": _num("rand_max", 2.0),
            # UI-only slider bounds; preserved so presets keep their feel
            "scale_min": _num("scale_min", -2.0),
            "scale_max": _num("scale_max", 2.0),
        })
    return clean


def resolve_strengths(slots, seed, step=0.0):
    """Roll randomized slots. Deterministic: same seed + same stack -> same values.
    Each slot draws from its own stream (seed + index) so editing one slot's range
    doesn't reshuffle the others.

    `step` quantizes the roll: 0 draws anywhere in the range (thousands of values,
    hard to read or reproduce), while e.g. 0.25 over -1.5..1.5 gives exactly 13
    outcomes. A slot's own `rand_step` overrides the stack-wide value."""
    out = []
    for i, s in enumerate(slots):
        if s.get("type") == "title":
            out.append(0.0)                      # placeholder: keeps indices aligned
            continue
        st = s["strength"]
        if s["random"] and s["enabled"] and s["name"] != NO_LORA:
            lo, hi = sorted((s["rand_min"], s["rand_max"]))
            rng = random.Random(f"{seed}:{i}:{s['name']}")
            q = s.get("rand_step") or step or 0.0
            if q > 0 and hi > lo:
                n = int(round((hi - lo) / q))    # inclusive count of steps
                st = lo + rng.randint(0, max(0, n)) * q
                st = round(min(st, hi), 6)
            else:
                st = round(rng.uniform(lo, hi), 3)
        out.append(st)
    return out


def trigger_words(slots, strengths):
    """Keywords of the slots that actually loaded, in stack order, deduped."""
    words, seen = [], set()
    for s, st in zip(slots, strengths):
        if s.get("type") == "title":
            continue
        if not s["enabled"] or s["name"] == NO_LORA or abs(st) <= _EPS or not s["trigger"]:
            continue
        for part in s["trigger"].split(","):
            part = part.strip()
            if part and part.casefold() not in seen:
                seen.add(part.casefold())
                words.append(part)
    return ", ".join(words)


try:
    from comfy.patcher_extension import PatcherInjection
except Exception:                      # an older core: the slots keep their own keys
    PatcherInjection = None

EXACT_KEY = "rn_exact:"


def _exact_take(model, clip, taken, label):
    """Core's bypass loader files every LoRA's hooks under one fixed key, so a second
    LoRA would replace the first: each slot's hooks are lifted out here under its
    own label, to be sealed into one ordered injection at the end."""
    for patcher, bucket in ((model, "model"), (getattr(clip, "patcher", None), "clip")):
        if patcher is None or not hasattr(patcher, "get_injections"):
            continue
        inj = patcher.get_injections("bypass_lora")
        if inj:
            patcher.remove_injections("bypass_lora")
            taken[bucket].append((label, list(inj)))


def _exact_seal(patcher, lists, tag):
    """One injection for the whole stack: inject in order, eject in reverse, since
    the hooks nest on shared layers and core ejects a list front to back. A stack
    sealed earlier on this patcher (main, then the paint or camera LoRAs) is kept in
    front. The key names the stack's contents, so two different stacks on one model
    never read as the same weights."""
    if patcher is None or not lists or not hasattr(patcher, "set_injections"):
        return
    prior = next((k for k in list(getattr(patcher, "injections", {})) if k.startswith(EXACT_KEY)), None)
    if prior:
        prev = patcher.injections.pop(prior)
        lists = list(getattr(prev[0], "_rn_lists", None) or []) + lists
    flat = [i for _l, L in lists for i in L]
    if PatcherInjection is None:
        for n, (label, L) in enumerate(lists):
            patcher.set_injections("%s%d:%s" % (EXACT_KEY, n, label), L)
        return
    inj = PatcherInjection(inject=lambda mp, _f=flat: [i.inject(mp) for i in _f],
                           eject=lambda mp, _f=flat: [i.eject(mp) for i in reversed(_f)])
    inj._rn_lists = lists
    patcher.set_injections(EXACT_KEY + "|".join(l for l, _ in lists), [inj])
    print(f"[RedNode {tag}] exact: {len(flat)} LoRA hook set(s) sealed as one, "
          f"ejected in reverse", flush=True)


def _report_rolls(unique_id, slots, strengths):
    """Tell the panel what the randomized slots actually drew this run (display only —
    a websocket hiccup can never affect sampling, hence the blanket except)."""
    if unique_id is None:
        return
    rolled = {str(i): round(st, 4) for i, (s, st) in enumerate(zip(slots, strengths))
              if s.get("type") != "title" and s.get("random") and s.get("enabled")
              and s.get("name") != NO_LORA}
    if not rolled:
        return
    try:
        from server import PromptServer
        PromptServer.instance.send_sync("rednode.lora_rolled",
                                        {"node": str(unique_id), "rolled": rolled})
    except Exception:
        pass


# ----------------------------------------------------------------- the nodes

class RedNodeLoraStack:
    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "model": ("MODEL",),
                "preset": ([CUSTOM_SENTINEL] + sorted(load_presets()),
                           {"tooltip": "load a saved stack; 'custom (use stack)' uses the slots on this node. New saves appear after a node-definition refresh (r)."}),
                "stack_json": ("STRING", {"default": "[]", "multiline": True,
                               "tooltip": "the slot list (the panel above edits this). Editable by hand if the UI is unavailable."}),
                "seed": ("INT", {"default": 0, "min": 0, "max": 0xffffffffffffffff,
                         "tooltip": "drives randomized slots — same seed + same stack = same strengths. Set control_after_generate to randomize for a fresh roll each queue."}),
            },
            "optional": {
                "clip": ("CLIP", {"tooltip": "optional — connect to apply CLIP-side LoRA strengths too"}),
            },
            "hidden": {"unique_id": "UNIQUE_ID"},
        }

    RETURN_TYPES = ("MODEL", "CLIP", "STRING", "STRING")
    RETURN_NAMES = ("model", "clip", "keywords", "applied_loras")
    FUNCTION = "apply"
    CATEGORY = "RedNode/Studio"
    DESCRIPTION = ("Multi-LoRA loader: per-slot strength, optional randomized range, trigger-word "
                   "output for prompt building, and named presets for the whole stack.")

    @classmethod
    def IS_CHANGED(cls, preset=CUSTOM_SENTINEL, stack_json="[]", seed=0, **kwargs):
        # re-run when the seed moves (random rolls) or a saved preset changed on disk
        key = f"{preset}:{seed}:{stack_json}"
        if preset != CUSTOM_SENTINEL:
            try:
                key += f":{os.path.getmtime(_presets_path())}"
            except OSError:
                pass
        return key

    def apply(self, model, preset=CUSTOM_SENTINEL, stack_json="[]", seed=0, clip=None,
              unique_id=None):
        return apply_stack(model, clip, preset, stack_json, seed, unique_id)


def apply_stack(model, clip=None, preset=CUSTOM_SENTINEL, stack_json="[]", seed=0,
                unique_id=None, tag="LoRA Stack"):
    """Load and apply a stack. Shared by the node and the Workspace's LoRAs tab."""
    if True:
        if preset != CUSTOM_SENTINEL:
            saved = load_presets().get(preset)
            if saved is None:
                print(f"[RedNode {tag}] WARNING: preset {preset!r} not found (deleted?) - "
                      "using the slots on the node")
                slots = parse_slots(stack_json)
            else:
                slots = parse_slots(json.dumps(saved))
                n_lora = sum(1 for x in slots if x.get("type") != "title")
                print(f"[RedNode {tag}] preset '{preset}' ({n_lora} LoRA slot(s))")
        else:
            slots = parse_slots(stack_json)

        _slots_raw, ui = parse_stack(stack_json)
        strengths = resolve_strengths(slots, seed, float(ui.get("rand_step") or 0.0))
        # EXACT: the LoRA runs beside the model at full precision (core's bypass
        # adapter) instead of being rounded into fp8 or INT8 weights. Off by default.
        exact = bool(ui.get("exact")) and hasattr(comfy.sd, "load_bypass_lora_for_models")
        if ui.get("exact") and not exact:
            print(f"[RedNode {tag}] Exact LoRAs needs a newer ComfyUI (no bypass loader); "
                  "the stack is baked in as usual", flush=True)
        cache, applied, missing = {}, [], []
        taken = {"model": [], "clip": []}
        if exact:
            # a core bypass node wired upstream keeps its LoRA: lifted off CLONES (the
            # wired objects are another node's cached output) and sealed in with ours
            model = model.clone() if hasattr(model, "clone") else model
            clip = clip.clone() if clip is not None and hasattr(clip, "clone") else clip
            _exact_take(model, clip, taken, "upstream")
        for s, st in zip(slots, strengths):
            if s.get("type") == "title":
                continue
            if not s["enabled"] or s["name"] == NO_LORA or abs(st) <= _EPS:
                continue
            known = _listed("loras", s["name"])        # only a file ComfyUI lists under loras is opened
            path = folder_paths.get_full_path("loras", known) if known else None
            if path is None:
                missing.append(s["name"])
                continue
            lora = cache.get(path)
            if lora is None:
                lora = comfy.utils.load_torch_file(path, safe_load=True)
                cache[path] = lora
            cs = st if s["clip_strength"] is None else s["clip_strength"]
            if exact:
                model, clip = comfy.sd.load_bypass_lora_for_models(
                    model, clip, lora, st, cs if clip is not None else 0.0)
                _exact_take(model, clip, taken, f"{s['name']}@{st:g}/{cs:g}")
            else:
                model, clip = comfy.sd.load_lora_for_models(model, clip, lora, st,
                                                            cs if clip is not None else 0.0)
            applied.append(f"{s['name']} @ {st:g}" + ("" if s["clip_strength"] is None else f"/{cs:g}"))

        if missing:
            print(f"[RedNode {tag}] WARNING: {len(missing)} LoRA file(s) not found, skipped: "
                  f"{', '.join(missing)}. Fix the names in the stack or re-save the preset.")
        if exact:
            _exact_seal(model, taken["model"], tag)
            _exact_seal(getattr(clip, "patcher", None), taken["clip"], tag)
        print(f"[RedNode {tag}] applied {len(applied)}{' beside the model (exact)' if exact and applied else ''}: "
              f"{'; '.join(applied) if applied else 'none'}")
        _report_rolls(unique_id, slots, strengths)
        return (model, clip, trigger_words(slots, strengths), "; ".join(applied))


class RedNodeLoraStackSave:
    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "stack_json": ("STRING", {"default": "[]", "multiline": True, "forceInput": True,
                               "tooltip": "wire the stack node's stack_json here (convert it to an input) to save exactly what that node holds"}),
                "name": ("STRING", {"default": "my stack",
                         "tooltip": "preset name; saving an existing name overwrites it"}),
            }
        }

    RETURN_TYPES = ()
    FUNCTION = "save"
    OUTPUT_NODE = True
    CATEGORY = "RedNode/Studio"
    DESCRIPTION = ("Save a LoRA stack under a name (strengths, toggles, random ranges and "
                   "keywords). Keep this node MUTED except when you actually want to save.")

    def save(self, stack_json, name):
        name = str(name).strip()
        if not name:
            raise ValueError("RedNode LoRA Stack Save: give the preset a name")
        if name == CUSTOM_SENTINEL:
            raise ValueError(f"RedNode LoRA Stack Save: {CUSTOM_SENTINEL!r} is reserved")
        slots = parse_slots(stack_json)
        path = save_preset(name, slots)
        print(f"[RedNode LoRA Stack] saved preset '{name}' ({len(slots)} slot(s)) -> {path}")
        return {"ui": {"text": [f"saved '{name}' ({len(slots)} slots)"]}}


# ---------------------------------------------------------------------------
# HTTP API so the panel can save/delete presets itself — the stack_json widget is
# hidden by the UI, so wiring it to the Save node by hand is not an option.
# ---------------------------------------------------------------------------
try:
    from server import PromptServer
    from aiohttp import web

    @PromptServer.instance.routes.get("/rednode/lora_presets")
    async def _rednode_lora_presets(request):
        name = request.query.get("name")
        if name:                                    # one preset's slots, for the panel to load
            presets = load_presets()
            if name not in presets:
                return web.json_response({"error": "no such preset"}, status=404)
            return web.json_response({"name": name, "slots": presets[name]})
        return web.json_response({"presets": sorted(load_presets())})

    @PromptServer.instance.routes.post("/rednode/lora_presets")
    async def _rednode_lora_presets_post(request):
        try:
            data = await request.json()
        except Exception:
            return web.json_response({"error": "bad request body"}, status=400)
        action = data.get("action")
        name = str(data.get("name", "")).strip()
        if not name:
            return web.json_response({"error": "give the preset a name"}, status=400)
        if name == CUSTOM_SENTINEL:
            return web.json_response({"error": f"{CUSTOM_SENTINEL!r} is reserved"}, status=400)
        try:
            if action == "save":
                save_preset(name, parse_slots(json.dumps(data.get("slots") or [])))
            elif action == "delete":
                presets = load_presets()
                presets.pop(name, None)
                with open(_presets_path(make=True), "w", encoding="utf-8") as f:
                    json.dump({"version": 1, "presets": presets}, f, indent=2, ensure_ascii=False)
            else:
                return web.json_response({"error": "unknown action"}, status=400)
        except ValueError as e:
            return web.json_response({"error": _safe_text(e)}, status=400)
        return web.json_response({"presets": sorted(load_presets())})

except Exception as e:  # server/aiohttp unavailable (e.g. standalone tests)
    print(f"[RedNode Krea2] LoRA preset HTTP routes not registered: {e}", flush=True)


NODE_CLASS_MAPPINGS = {
    "RedNodeLoraStack": RedNodeLoraStack,
    "RedNodeLoraStackSave": RedNodeLoraStackSave,
}
NODE_DISPLAY_NAME_MAPPINGS = {
    "RedNodeLoraStack": "RedNode LoRA Stack",
    "RedNodeLoraStackSave": "RedNode LoRA Stack Save",
}
