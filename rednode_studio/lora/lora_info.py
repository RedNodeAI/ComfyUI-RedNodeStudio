"""Civitai lookup for LoRA slots (the ⓘ button in RedNode LoRA Stack).

Civitai can be queried by file hash, so a local LoRA is identified without ever sending
its name or contents anywhere: SHA-256 the file, ask
`/api/v1/model-versions/by-hash/<sha256>`, show what comes back.

Two caches keep it cheap, both on disk beside the presets:
- hashes, keyed by path+size+mtime (re-hashing a 600 MB file every click would be silly);
- Civitai answers, keyed by hash (including "not found", so misses stay quiet).

Nothing here runs unless you clicks ⓘ. No network call happens at import, on queue,
or during sampling — this module only serves an HTTP route for the frontend.
"""

from ..core.paths import safe_text as _safe_text
import asyncio
from ..core.overrides import env as _env
import hashlib
import re
import shutil
import threading
import json
import os
import time

import folder_paths
from ..core.paths import PACK_ROOT, listed as _listed

CIVITAI_BY_HASH = "https://civitai.com/api/v1/model-versions/by-hash/{}"
CIVITAI_VERSION = "https://civitai.com/api/v1/model-versions/{}"
CIVITAI_SEARCH = "https://civitai.com/search/models?query={}"
CIVITAI_MODEL = "https://civitai.com/api/v1/models/{}"
_TIMEOUT = 12
_CACHE_TTL = 7 * 24 * 3600      # re-check Civitai weekly
_MEM = {}                        # in-process hash cache (path -> (sig, hash))


def _cache_path(kind):
    override = _env("KREA2RN_LORA_CACHE")
    if override:
        base, name = os.path.dirname(override), os.path.basename(override)
        return os.path.join(base, f"{kind}_{name}")
    try:
        base = os.path.join(folder_paths.get_user_directory(), "default", "rednode-krea2")
    except Exception:
        base = os.path.join(PACK_ROOT, "user_data")
    os.makedirs(base, exist_ok=True)
    return os.path.join(base, f"lora_{kind}_cache.json")


def _load(kind):
    try:
        with open(_cache_path(kind), encoding="utf-8") as f:
            d = json.load(f)
        return d if isinstance(d, dict) else {}
    except (OSError, ValueError):
        return {}


def _store(kind, data):
    try:
        with open(_cache_path(kind), "w", encoding="utf-8") as f:
            json.dump(data, f, indent=1)
    except OSError:
        pass


def file_sha256(path):
    """Hash with a disk cache keyed by path+size+mtime (a changed file re-hashes)."""
    st = os.stat(path)
    sig = f"{st.st_size}:{int(st.st_mtime)}"
    if _MEM.get(path, (None, None))[0] == sig:
        return _MEM[path][1]
    cache = _load("hash")
    hit = cache.get(path)
    if isinstance(hit, dict) and hit.get("sig") == sig and hit.get("hash"):
        _MEM[path] = (sig, hit["hash"])
        return hit["hash"]
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 22), b""):   # 4 MB blocks
            h.update(chunk)
    digest = h.hexdigest()
    cache[path] = {"sig": sig, "hash": digest}
    _store("hash", cache)
    _MEM[path] = (sig, digest)
    return digest


# ---------------------------------------------------------------------------
# <lora:name:weight> tags from A1111 / Forge / Neo: which installed file each means.
# Those tools write the LoRA's own name (ss_output_name in its header, "alias") and a
# 12-character hash in "Lora hashes": the header's sshs_model_hash, or the kohya
# "addnet" SHA-256 of everything after the header.
# ---------------------------------------------------------------------------
_HEAD = {}                       # path -> (sig, {"alias", "sshs"})


def _stem(name):
    return os.path.splitext(os.path.basename(str(name).replace("\\", "/")))[0].lower()


def lora_header(path):
    """The alias and stored hash from a .safetensors header; reads the header only."""
    try:
        st = os.stat(path)
    except OSError:
        return {}
    sig = f"{st.st_size}:{int(st.st_mtime)}"
    hit = _HEAD.get(path)
    if hit and hit[0] == sig:
        return hit[1]
    out = {}
    if path.lower().endswith(".safetensors"):
        try:
            with open(path, "rb") as f:
                n = int.from_bytes(f.read(8), "little")
                if 0 < n < 100 * 1024 * 1024:
                    meta = (json.loads(f.read(n)) or {}).get("__metadata__") or {}
                    out = {"alias": str(meta.get("ss_output_name") or ""),
                           "sshs": str(meta.get("sshs_model_hash") or "").lower()}
        except (OSError, ValueError):
            out = {}
    _HEAD[path] = (sig, out)
    return out


def addnet_hash(path):
    """kohya's safetensors hash (SHA-256 after the header), what A1111 and Neo shorten
    to 12 characters; cached on disk by path, size and date."""
    st = os.stat(path)
    sig = f"{st.st_size}:{int(st.st_mtime)}"
    cache = _load("addnet")
    hit = cache.get(path)
    if isinstance(hit, dict) and hit.get("sig") == sig and hit.get("hash"):
        return hit["hash"]
    h = hashlib.sha256()
    with open(path, "rb") as f:
        n = int.from_bytes(f.read(8), "little")
        f.seek(n + 8)
        for chunk in iter(lambda: f.read(1 << 22), b""):
            h.update(chunk)
    digest = h.hexdigest()
    cache[path] = {"sig": sig, "hash": digest}
    _store("addnet", cache)
    return digest


def match_lora_tags(items, deep=False):
    """{tag name: installed LoRA name} for [{name, hash}]: by file name, then by the
    alias or stored hash in each file's header, then (deep) by hashing the files."""
    installed = folder_paths.get_filename_list("loras")
    paths = {}
    for nm in installed:
        try:
            paths[nm] = folder_paths.get_full_path("loras", nm)
        except Exception:
            paths[nm] = None
    found, left = {}, []
    for it in items:
        want = str(it.get("name") or "").strip()
        hit = next((nm for nm in installed if _stem(nm) == want.lower()), "")
        if hit:
            found[want] = hit
        else:
            left.append(it)
    if left:
        heads = {nm: lora_header(p) for nm, p in paths.items() if p}
        for it in list(left):
            want = str(it.get("name") or "").strip()
            hsh = str(it.get("hash") or "").lower()
            hit = next((nm for nm, h in heads.items() if h.get("alias") and h["alias"].lower() == want.lower()), "")
            if not hit and len(hsh) >= 8:
                hit = next((nm for nm, h in heads.items() if h.get("sshs") and h["sshs"].startswith(hsh)), "")
            if hit:
                found[want] = hit
                left.remove(it)
    if left and deep:
        todo = {str(it.get("hash") or "").lower(): str(it.get("name") or "").strip()
                for it in left if len(str(it.get("hash") or "")) >= 8}
        used = set(found.values())
        for nm, p in paths.items():
            if not todo or not p or nm in used or not p.lower().endswith(".safetensors"):
                continue
            try:
                full = addnet_hash(p)
            except OSError:
                continue
            for short in list(todo):
                if full.startswith(short):
                    found[todo.pop(short)] = nm
    return found


CIVITAI_MISSING = "Civitai lookups are not part of this build"


def _get_json(url):
    """Civitai's JSON, through local/civitai_http.py when this install has it. The
    pack itself makes no HTTP call; without the module the card says so."""
    try:
        from ...local import civitai_http as _civ
    except ImportError:
        return {"_error": CIVITAI_MISSING}
    return _civ.get_json(url, _TIMEOUT)


def _fetch_civitai(digest):
    return _get_json(CIVITAI_BY_HASH.format(digest))


def _norm(text):
    return "".join(c for c in str(text or "").lower() if c.isalnum())


# ------------------------------------------------------------------- downloads
#
# Deliberate rules, because this writes to your model folder:
#   * one file per explicit click — never a batch, never automatic;
#   * streams to "<name>.part", verifies SHA-256 against what Civitai published,
#     and only then moves it into place. A mismatch deletes the file;
#   * NEVER overwrites: a colliding name gets " (2)", " (3)", …;
#   * NEVER repoints a slot. Switching stays a separate, manual click.
# Token (only needed for gated models): CIVITAI_API_TOKEN env var, or a
# civitai_token.txt next to the presets. It is never written into the pack.

_JOBS = {}          # id -> {state, got, total, name, error}
_JOB_SEQ = [0]
# THE DOWNLOAD ITSELF IS NOT IN THE PACK. The Comfy Registry's scan flags a node
# that fetches files onto the disk, and 1.2.0 to 1.3.1 were held at 1.1.0 for
# registry installs because of it. An install that wants it keeps
# local/lora_download.py (gitignored); the panel shows its Download buttons only
# when that loaded. The update check and the Civitai links stay for everyone.
DOWNLOADS = False


def _civitai_token():
    tok = (_env("CIVITAI_API_TOKEN") or "").strip()
    if tok:
        return tok
    try:
        base = os.path.dirname(_cache_path("hash"))
        with open(os.path.join(base, "civitai_token.txt"), encoding="utf-8") as f:
            return f.read().strip()
    except OSError:
        return ""


def _dest_config_path():
    return os.path.join(os.path.dirname(_cache_path("hash")), "download_dir.txt")


def lora_folders():
    """Every configured loras root that exists on disk (download destinations)."""
    try:
        return [d for d in folder_paths.get_folder_paths("loras") if os.path.isdir(d)]
    except Exception:
        return []


def get_download_dir():
    """The chosen destination, or the first configured root. Always one of ComfyUI's own
    loras folders — an arbitrary path is never accepted, so downloads cannot escape them."""
    roots = lora_folders()
    if not roots:
        return None
    try:
        with open(_dest_config_path(), encoding="utf-8") as f:
            saved = f.read().strip()
        if saved and any(os.path.normcase(saved) == os.path.normcase(r) for r in roots):
            return saved
    except OSError:
        pass
    return roots[0]


def set_download_dir(path):
    roots = lora_folders()
    if not any(os.path.normcase(path) == os.path.normcase(r) for r in roots):
        raise ValueError("that folder is not one of ComfyUI's configured loras folders")
    with open(_dest_config_path(), "w", encoding="utf-8") as f:
        f.write(path)
    return path


# A PERSONAL SETTING, never in the repo: local/ is gitignored and documented as
# personal-only. {"allow_pickle_downloads": true} in local/settings.json lets the
# Civitai download take .ckpt and .pt files as well, the 1.3.0 behaviour. It is off
# for everyone else because those formats are pickles and the route is reachable
# over HTTP; the 1.3.1 fix made safetensors the only format the pack will fetch.
LOCAL_SETTINGS = os.path.join(PACK_ROOT, "local", "settings.json")
PICKLE_EXTS = (".ckpt", ".pt")


def local_setting(key, default=False):
    try:
        with open(LOCAL_SETTINGS, encoding="utf-8") as f:
            data = json.load(f)
        return data.get(key, default) if isinstance(data, dict) else default
    except Exception:
        return default


def _safe_name(name):
    """A bare .safetensors file name, or "". The name comes from Civitai, so never
    trust it with a folder part, a drive, or a pickle format (unless this install
    says so in local/settings.json)."""
    name = re.split(r"[\\/]", str(name or ""))[-1]
    name = re.sub(r'[\x00-\x1f<>:"|?*]', "_", name).strip(" .")
    low = name.lower()
    stem, ext = os.path.splitext(low)
    ok = ext == ".safetensors" or (ext in PICKLE_EXTS and local_setting("allow_pickle_downloads"))
    if not ok or not stem:
        return ""
    return name


def _inside(path, root):
    real, base = os.path.normcase(os.path.realpath(path)), os.path.normcase(os.path.realpath(root))
    return real.startswith(base.rstrip("\\/") + os.sep)


def _unique_path(folder, filename):
    stem, ext = os.path.splitext(filename)
    cand = os.path.join(folder, filename)
    n = 2
    while os.path.exists(cand):
        cand = os.path.join(folder, f"{stem} ({n}){ext}")
        n += 1
    if not _inside(cand, folder):
        raise RuntimeError("Download path left the loras folder")
    return cand


def _pick_file(version):
    """The primary model file of a version (largest .safetensors), plus its hash.
    Only safetensors: .ckpt/.pt are pickles and this is reachable over HTTP."""
    best = None
    for f in version.get("files") or []:
        if not _safe_name(f.get("name")):
            continue
        if best is None or (f.get("sizeKB") or 0) > (best.get("sizeKB") or 0):
            best = f
    if not best:
        return None
    return {
        "name": _safe_name(best.get("name")),
        "url": best.get("downloadUrl") or version.get("downloadUrl"),
        "sha256": ((best.get("hashes") or {}).get("SHA256") or "").lower(),
        "size_kb": best.get("sizeKB") or 0,
    }


# --------------------------------------------------------- base-model detection
#
# safetensors keeps a JSON header at the front of the file, so a LoRA's architecture
# can be read in milliseconds without loading a single tensor. Trainers disagree about
# metadata keys (and plenty of files carry none), so we try metadata first and fall
# back to the tensor key layout — verified against this machine's library.

_ARCH_BY_META = [
    # the lightx2v H3 Turbo files say "Comfy-Org/MiniMax-H3 ..." in base_model
    ("minimax", "MiniMax H3"),
    # ai-toolkit writes "moss_image", kohya-style trainers "MOSS-Image/lora"
    ("moss", "MOSS-Image"),
    ("krea", "Krea 2"), ("zimage", "Z-Image"), ("z-image", "Z-Image"),
    ("flux", "Flux"), ("qwen", "Qwen"), ("wan", "WAN"), ("anima", "Anima"),
    ("sdxl", "SDXL"), ("xl_base", "SDXL"), ("sd_v1", "SD 1.5"), ("sd15", "SD 1.5"),
    ("illustrious", "Illustrious"), ("pony", "Pony"), ("hunyuan", "Hunyuan"),
    ("chroma", "Chroma"), ("ltx", "LTX Video"), ("qwen-image", "Qwen Image"),
]
_ARCH_BY_KEYS = [
    # most specific first — several families share the generic "transformer_blocks" shape
    ("adaln_single.emb.timestep_embedder", "LTX Video"),
    ("attn1.to_gate", "LTX Video"),
    ("lora_transformer_context_embedder", "Chroma"),
    ("add_k_proj", "Qwen Image"),
    # MiniMax H3 video LoRAs share Krea 2's "diffusion_model.blocks." prefix too; H3 fuses
    # attention as qkv_proj/out_proj (Krea 2 has wq/wk/wv/wo) and has a token_refiner
    ("token_refiner.blocks", "MiniMax H3"),
    ("attn.qkv_proj", "MiniMax H3"),
    ("_attn_qkv_proj", "MiniMax H3"),
    # WAN video LoRAs share Krea 2's "diffusion_model.blocks." prefix, but WAN is a
    # dual-stream model with cross-attention; Krea 2's SingleStreamDiT has none.
    ("cross_attn", "WAN"),
    # MOSS-Image shares Z-Image's "layers." prefix; its fused feed-forward is ffn_up_gate
    (".proj.ffn_up_gate", "MOSS-Image"),
    ("_proj_ffn_up_gate", "MOSS-Image"),
    ("diffusion_model.layers.", "Z-Image"),
    ("diffusion_model.blocks.", "Krea 2"),
    ("lora_unet_double_blocks", "Flux"),
    ("lora_unet_single_blocks", "Flux"),
    ("transformer.single_transformer_blocks", "Flux"),
    ("lora_unet_input_blocks", "SD/SDXL"),
    ("lora_unet_down_blocks", "SD/SDXL"),
    ("lora_te", "SD/SDXL"),
    ("lora_unet_blocks_", "Anima"),
]



_ARCH_VERSION = 3      # 2: MiniMax H3 told apart from Krea 2 (2026-10-07); 3: MOSS-Image (2026-10-27)


def _safetensors_header(path, max_header=32 << 20):
    with open(path, "rb") as f:
        raw = f.read(8)
        if len(raw) < 8:
            return None
        n = int.from_bytes(raw, "little")
        if n <= 0 or n > max_header:
            return None
        return json.loads(f.read(n).decode("utf-8", "replace"))


def detect_base_model(path):
    """-> a short label like 'Krea 2' / 'Z-Image' / 'SD/SDXL' / 'Unknown'."""
    try:
        head = _safetensors_header(path)
    except Exception:  # noqa: BLE001 — unreadable/not safetensors
        return "Unknown"
    if not isinstance(head, dict):
        return "Unknown"
    meta = head.get("__metadata__") or {}
    blob = " ".join(str(meta.get(k, "")) for k in
                    ("ss_base_model_version", "base_model", "modelspec.architecture",
                     "ss_sd_model_name", "architecture", "model_type")).lower()
    for needle, label in _ARCH_BY_META:
        if needle in blob:
            return label
    keys = [k for k in head if k != "__metadata__"]
    sample = "\n".join(keys[:60])
    for needle, label in _ARCH_BY_KEYS:
        if needle in sample:
            return label
    return "Unknown"


def list_lora_types(refresh=False, with_times=False):
    """{lora name: base-model label} for every installed LoRA, cached by path+mtime.
    With `with_times`, also returns when each file landed in the folder so the picker
    can sort by newest (creation time on Windows, mtime elsewhere — whichever is later,
    which survives both copies and downloads)."""
    try:
        names = folder_paths.get_filename_list("loras")
    except Exception:
        return ({}, {}) if with_times else {}
    cache = {} if refresh else _load("type")
    out, times, dirty = {}, {}, False
    for name in names:
        path = folder_paths.get_full_path("loras", name)
        if not path:
            continue
        try:
            st = os.stat(path)
        except OSError:
            continue
        times[name] = max(st.st_mtime, getattr(st, "st_ctime", 0))
        # the detector's version rides the signature, so a rule change relabels cached files
        sig = f"{st.st_size}:{int(st.st_mtime)}:{_ARCH_VERSION}"
        hit = cache.get(path)
        if isinstance(hit, dict) and hit.get("sig") == sig:
            out[name] = hit.get("arch", "Unknown")
            continue
        arch = detect_base_model(path)
        cache[path] = {"sig": sig, "arch": arch}
        out[name] = arch
        dirty = True
    if dirty:
        _store("type", cache)
    return (out, times) if with_times else out


def _find_local_copy(version):
    """Is this Civitai version ALREADY sitting in the loras folder under another name?

    Hashing an entire library would be absurd, so: (1) consult the hash cache — files
    already looked up are free; (2) otherwise shortlist by filename similarity and hash
    only those. Returns the local LoRA name, or None."""
    want = set()
    for f in version.get("files") or []:
        h = (f.get("hashes") or {}).get("SHA256")
        if h:
            want.add(h.lower())
    if not want:
        return None
    try:
        local = folder_paths.get_filename_list("loras")
    except Exception:
        return None

    # (1) anything we've already hashed
    cache = _load("hash")
    by_hash = {v.get("hash", "").lower(): k for k, v in cache.items() if isinstance(v, dict)}
    for h in want:
        path = by_hash.get(h)
        if path:
            for name in local:
                if folder_paths.get_full_path("loras", name) == path:
                    return name

    # (2) shortlist by name, then confirm by hash (bounded — never a full-library scan)
    targets = [_norm(os.path.splitext(f.get("name", ""))[0]) for f in (version.get("files") or [])]
    targets += [_norm(version.get("name"))]
    targets = [t for t in targets if len(t) > 3]
    cands = []
    for name in local:
        n = _norm(os.path.splitext(os.path.basename(name))[0])
        if any(t and (t in n or n in t) for t in targets):
            cands.append(name)
    for name in cands[:5]:
        path = folder_paths.get_full_path("loras", name)
        if not path:
            continue
        try:
            if file_sha256(path).lower() in want:
                return name
        except OSError:
            continue
    return None


def _check_update(model_id, installed_version_id):
    """Is a newer version of this model published? Read-only: reports, never downloads.
    Civitai lists modelVersions newest-first."""
    if not model_id or not installed_version_id:
        return None
    raw = _get_json(CIVITAI_MODEL.format(model_id))
    versions = raw.get("modelVersions") if isinstance(raw, dict) else None
    if not versions:
        return None
    latest = versions[0]
    if latest.get("id") == installed_version_id:
        return {"available": False, "latest": latest.get("name")}
    # position of the installed one tells us how far behind it is
    behind = next((i for i, v in enumerate(versions) if v.get("id") == installed_version_id), None)
    return {
        "available": True,
        "latest": latest.get("name"),
        "latest_id": latest.get("id"),
        "published": (latest.get("publishedAt") or "")[:10],
        "behind": behind,
        # already downloaded it? then the UI can just offer to switch the slot over
        "installed_as": _find_local_copy(latest),
    }


def _summarize(raw, digest):
    """Keep the handful of fields worth showing; drop Civitai's very large payload."""
    if raw.get("_error"):
        return {"hash": digest, "error": raw["_error"]}
    if raw.get("_notfound"):
        return {"hash": digest, "found": False}
    model = raw.get("model") or {}
    stats = raw.get("stats") or {}
    images = [i.get("url") for i in (raw.get("images") or [])
              if isinstance(i, dict) and i.get("url") and i.get("nsfwLevel", 0) <= 1]
    return {
        "hash": digest,
        "found": True,
        "name": model.get("name") or raw.get("name") or "(unnamed)",
        "version": raw.get("name"),
        "type": model.get("type"),
        "base_model": raw.get("baseModel"),
        "trained_words": raw.get("trainedWords") or [],
        "downloads": stats.get("downloadCount"),
        "rating": stats.get("rating"),
        "thumbs_up": stats.get("thumbsUpCount"),
        "published": (raw.get("publishedAt") or "")[:10],
        "model_id": raw.get("modelId"),
        "version_id": raw.get("id"),
        "url": f"https://civitai.com/models/{raw.get('modelId')}?modelVersionId={raw.get('id')}"
               if raw.get("modelId") else None,
        "preview": images[0] if images else None,
        "description": (model.get("description") or "")[:400],
        "update": _check_update(raw.get("modelId"), raw.get("id")),
    }


def lookup_by_version(version_id):
    """Identify a LoRA we do NOT have, from provenance saved in a shared workflow."""
    raw = _get_json(CIVITAI_VERSION.format(version_id))
    if raw.get("_error"):
        return {"error": raw["_error"]}
    if raw.get("_notfound"):
        return {"found": False, "installed": False}
    d = _summarize(raw, "")
    d["installed"] = False
    return d


def search_url(lora_name):
    """A Civitai search for this filename, for when we have nothing better to go on."""
    import urllib.parse
    stem = os.path.splitext(os.path.basename(str(lora_name or "")))[0]
    # trim the noise trainers add: trailing step/epoch counts and version suffixes
    stem = re.sub(r"[-_]?(\d{4,}|e\d+|epoch\d+|step\d+|v\d+(\.\d+)?)$", "", stem, flags=re.I)
    return CIVITAI_SEARCH.format(urllib.parse.quote(stem.replace("_", " ").strip() or "lora"))


def lookup(lora_name, refresh=False):
    """name -> summary dict. Blocking (hashing + one HTTP call); call off the loop."""
    # only a file ComfyUI itself lists under loras is ever opened: the name is matched, not joined into a path
    known = _listed("loras", lora_name)
    path = folder_paths.get_full_path("loras", known) if known else None
    if not path:
        # not installed — the caller may still have provenance from the workflow
        return {"missing": True, "name": lora_name, "search_url": search_url(lora_name)}
    digest = file_sha256(path)
    cache = _load("civitai")
    hit = cache.get(digest)
    if not refresh and isinstance(hit, dict) and time.time() - hit.get("_at", 0) < _CACHE_TTL:
        return hit["data"]
    data = _summarize(_fetch_civitai(digest), digest)
    if not data.get("error"):                 # never cache transient network failures
        cache[digest] = {"_at": time.time(), "data": data}
        _store("civitai", cache)
    return data


# ---------------------------------------------------------------------------
# HTTP API for the frontend (the ⓘ button)
# ---------------------------------------------------------------------------
try:
    from server import PromptServer
    from aiohttp import web

    try:
        from ...local import lora_download as _local_dl
        DOWNLOADS = bool(_local_dl.register(PromptServer.instance.routes, web))
    except ImportError:
        pass
    except Exception as _e:
        print(f"[RedNode Krea2] local LoRA download not loaded: {_e}", flush=True)

    @PromptServer.instance.routes.post("/rednode/lora_match")
    async def _rednode_lora_match(request):
        try:
            data = await request.json()
        except Exception:
            data = {}
        items = [x for x in (data.get("items") or []) if isinstance(x, dict)][:200]
        loop = asyncio.get_running_loop()
        found = await loop.run_in_executor(None, match_lora_tags, items, bool(data.get("deep")))
        return web.json_response({"found": found})

    @PromptServer.instance.routes.get("/rednode/lora_folders")
    async def _rednode_lora_folders(request):
        # the folders are the download destinations: a build without the download has none to name
        if not DOWNLOADS:
            return web.json_response({"folders": [], "current": "", "can_download": False})
        return web.json_response({"folders": lora_folders(), "current": get_download_dir(),
                                  "can_download": DOWNLOADS})

    @PromptServer.instance.routes.post("/rednode/lora_folders")
    async def _rednode_set_lora_folder(request):
        if not DOWNLOADS:
            return web.json_response({"error": "not available in this build"}, status=404)
        try:
            path = (await request.json()).get("path", "")
        except Exception:
            return web.json_response({"error": "bad request body"}, status=400)
        if not isinstance(path, str):
            return web.json_response({"error": "bad request body"}, status=400)
        try:
            return web.json_response({"current": set_download_dir(path)})
        except ValueError as e:
            return web.json_response({"error": _safe_text(e)}, status=400)

    @PromptServer.instance.routes.get("/rednode/lora_types")
    async def _rednode_lora_types(request):
        refresh = request.query.get("refresh") == "1"
        loop = asyncio.get_running_loop()
        types, times = await loop.run_in_executor(None, list_lora_types, refresh, True)
        kinds = sorted({v for v in types.values() if v and v != "Unknown"})
        return web.json_response({"types": types, "kinds": kinds, "times": times,
                                  "now": time.time()})

    @PromptServer.instance.routes.post("/rednode/lora_check_all")
    async def _rednode_lora_check_all(request):
        """Check a whole stack at once. Sequential on a worker thread: hashing is disk
        bound and Civitai is rate-limited, so this is deliberately unhurried."""
        try:
            names = (await request.json()).get("names") or []
        except Exception:
            return web.json_response({"error": "bad request body"}, status=400)
        if not isinstance(names, list):
            return web.json_response({"error": "bad request body"}, status=400)
        names = [n for n in dict.fromkeys(x for x in names if isinstance(x, str)) if n and n != "None"][:64]

        def work():
            out = []
            for n in names:
                try:
                    d = lookup(n)
                except Exception as e:  # noqa: BLE001 — one bad file must not sink the batch
                    # the detail stays on the console: an error's text can carry a path on this computer
                    print(f"[RedNode Krea2] LoRA check failed for {n}: {e}", flush=True)
                    d = {"error": "could not be checked"}
                out.append({
                    "name": n,
                    "found": bool(d.get("found")),
                    "error": d.get("error"),
                    "title": d.get("name"),
                    "version": d.get("version"),
                    "url": d.get("url"),
                    "update": d.get("update"),
                })
            return out

        loop = asyncio.get_running_loop()
        return web.json_response({"results": await loop.run_in_executor(None, work)})

    @PromptServer.instance.routes.get("/rednode/lora_info")
    async def _rednode_lora_info(request):
        name = request.query.get("name", "")
        if not name or name == "None":
            return web.json_response({"error": "no LoRA selected"}, status=400)
        refresh = request.query.get("refresh") == "1"
        try:
            vid = int(request.query.get("version_id") or 0) or None   # a number, never text
        except (TypeError, ValueError):
            vid = None
        loop = asyncio.get_running_loop()
        # hashing is CPU/disk bound and files are large — keep it off the event loop
        try:
            data = await loop.run_in_executor(None, lookup, name, refresh)
        except Exception as e:  # noqa: BLE001 — the detail stays on the console, not in the answer
            print(f"[RedNode Krea2] LoRA info failed for {name}: {e}", flush=True)
            return web.json_response({"error": "could not read that LoRA"}, status=500)
        if data.get("missing") and vid:
            known = await loop.run_in_executor(None, lookup_by_version, vid)
            known.update(missing=True, search_url=data.get("search_url"))
            data = known
        data["can_download"] = DOWNLOADS
        return web.json_response(data)

except Exception as e:  # server/aiohttp unavailable (e.g. standalone tests)
    print(f"[RedNode Krea2] LoRA info HTTP route not registered: {e}", flush=True)
