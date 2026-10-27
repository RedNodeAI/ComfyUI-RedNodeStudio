"""RedNode MOSS Moodboard: a subject and a moodboard into MOSS-Image, each with its own LoRA and dial.

MOSS-Image has no reference path of its own; the references ride core's edit encoder and an edit LoRA
teaches the model what to take from them. The pack's two LoRAs split the job: the Look LoRA carries the
style of the moodboard (palette, light, grain, medium) and leaves its content, the Content LoRA carries the
subject (who or what) into a new scene. The subject is Picture 1, the moodboard pictures follow, and the lead
names their roles the way both LoRAs were trained.

Registered from local/ while the MOSS moodboard is pinned (see workspace.MOSS_MOOD_ON).
"""
import torch

MAX_REFS = 4          # the edit encoder reads four pictures at most
REF_PX = 1024         # the long side a reference is sent at (the LoRAs trained at 1 MP)
LOOK_DEFAULT = "moss_mood_v1_5000.safetensors"
CONTENT_DEFAULT = "moss_content_v1_4200.safetensors"
NONE = "None"
LOOK_STRENGTH = 0.4   # the field-tested default: 0.3 close copy, 0.4 remake, 0.65 the prompt leads more


def _names(first, n):
    """'Picture 2', 'Pictures 2 and 3', 'Pictures 2, 3 and 4'."""
    nums = [str(first + i) for i in range(n)]
    if n <= 1:
        return "Picture " + nums[0]
    return "Pictures " + ", ".join(nums[:-1]) + " and " + nums[-1]


def role_lead(has_subject, n_look):
    """The role line both LoRAs were trained with, for what is connected."""
    if has_subject and n_look:
        return "The subject of Picture 1 in the look of %s: " % _names(2, n_look)
    if has_subject:
        return "The subject of Picture 1: "
    if n_look:
        return "In the look of %s: " % _names(1, n_look)
    return ""


def _cap(im):
    """One picture, RGB, its long side capped at REF_PX."""
    im = im[:, :, :, :3]
    h, w = int(im.shape[1]), int(im.shape[2])
    scale = min(1.0, REF_PX / float(max(h, w)))
    if scale < 1.0:
        import comfy.utils
        nw, nh = max(16, round(w * scale)), max(16, round(h * scale))
        im = comfy.utils.common_upscale(im.movedim(-1, 1), nw, nh, "area", "disabled").movedim(1, -1)
    return im


def _split(images):
    """An IMAGE batch as a list of single pictures, RGB, long side capped."""
    if images is None:
        return []
    return [_cap(images[i:i + 1]) for i in range(images.shape[0])]


_HEAD_HASHES = {}   # path -> (size:mtime, fingerprint), so a second lookup reads nothing


def header_hash(path):
    """A LoRA's fingerprint: the first 16 hex of the sha256 of its safetensors header. It reads the header only and
    survives a rename or a move."""
    import hashlib
    import os
    st = os.stat(path)
    sig = "%d:%d" % (st.st_size, int(st.st_mtime))
    hit = _HEAD_HASHES.get(path)
    if hit and hit[0] == sig:
        return hit[1]
    with open(path, "rb") as f:
        n = int.from_bytes(f.read(8), "little")
        h = hashlib.sha256(f.read(n)).hexdigest()[:16] if 0 < n < (32 << 20) else ""
    _HEAD_HASHES[path] = (sig, h)
    return h


def find_lora(name, fingerprint=""):
    """A LoRA by the name the loader list shows, by its bare name with no folder or extension, else by its header
    fingerprint (a renamed or moved file). '' when absent."""
    import os
    import folder_paths
    name = str(name or "").strip()
    if name == NONE:
        name = ""
    if not name and not fingerprint:
        return ""
    files = folder_paths.get_filename_list("loras")
    if name in files:
        return name
    bare = lambda f: os.path.splitext(os.path.basename(f.replace("\\", "/")))[0].lower()
    if name:
        hit = next((f for f in files if bare(f) == bare(name)), "")
        if hit:
            return hit
    if fingerprint:
        for f in files:
            if not f.lower().endswith(".safetensors"):
                continue
            try:
                path = folder_paths.get_full_path("loras", f)
                if path and header_hash(path) == fingerprint:
                    return f
            except OSError:
                continue
    return ""


def _style(model, name, strength, used, who, fingerprint=""):
    """The style LoRA on the model, when one is named and found."""
    if model is None or not (str(name or "").strip() or fingerprint) or strength <= 0:
        return model
    found = find_lora(name, fingerprint)
    if not found:
        print("[%s] style LoRA %r is not in the loras folder; the style words still go" % (who, name), flush=True)
        return model
    from ..detailer.refine_pipeline import _pass_lora
    used.append("%s at %.2f" % (found, strength))
    return _pass_lora(model, found, strength)


def compose(role, prompt, instructions=""):
    """What is sent: the role line, the prompt, then any instructions of your own."""
    body = str(prompt or "").strip()
    extra = str(instructions or "").strip()
    if extra:
        body = (body.rstrip(" .") + ". " + extra) if body else extra
    return str(role or "") + body


def moss_build(model, clip, vae, prompt, subjects, looks, look_lora=NONE, look_strength=1.0, content_lora=NONE,
               content_strength=1.0, hold_until=1.0, layout="ai-toolkit", negative="", lead="",
               who="RedNode MOSS Moodboard", instructions="", use_look=True, use_content=True,
               style_lora="", style_strength=1.0, style_words="", style_hash=""):
    """The node and the Workspace tab share this. subjects / looks are lists of single pictures; the subject is
    Picture 1, the looks follow, four in all. use_look / use_content switch a role off with its pictures still
    connected. Returns (model, positive, negative, text). A model of None skips the LoRAs (the caller has no
    model to patch). style_words go before the prompt and style_lora loads with them (the Realism / Anime toggles)."""
    if str(style_words or "").strip():
        prompt = (str(style_words).strip() + " " + str(prompt or "").strip()).strip()
    from ..workspace.workspace import moss_mood_encode, plain_encode
    subj = [_cap(s) for s in (subjects or [])][:1] if use_content else []
    look = [_cap(s) for s in (looks or [])][:MAX_REFS - len(subj)] if use_look else []
    refs = subj + look
    role = lead if str(lead or "").strip() else role_lead(bool(subj), len(look))
    # {images} in the prompt or instructions names the moodboard pictures
    names = _names(1 + len(subj), len(look)) if look else (_names(1, 1) if subj else "the pictures")
    text = compose(role, prompt, instructions).replace("{images}", names)
    neg_text = str(negative or "")
    if not refs:
        used = []
        model = _style(model, style_lora, style_strength, used, who, style_hash)
        print("[%s] no pictures: a plain text encode; %s" % (who, ", ".join(used) or "no LoRA"), flush=True)
        return (model, plain_encode(clip, text), plain_encode(clip, neg_text), text)

    positive = moss_mood_encode(clip, vae, text, refs, layout=layout)
    negative_c = moss_mood_encode(clip, vae, neg_text, refs, layout=layout)
    if hold_until < 0.999:
        # the pictures steer the first part of the steps, the plain prompt the rest
        positive = (_ranged(positive, 0.0, hold_until)
                    + _ranged(plain_encode(clip, compose("", prompt, instructions).replace("{images}", "the pictures")),
                             hold_until, 1.0))
        negative_c = _ranged(negative_c, 0.0, hold_until) + _ranged(plain_encode(clip, neg_text), hold_until, 1.0)

    used = []
    if model is not None:
        from ..detailer.refine_pipeline import _pass_lora
        if subj and content_lora and content_lora != NONE and content_strength > 0:
            model = _pass_lora(model, content_lora, content_strength)
            used.append("%s at %.2f" % (content_lora, content_strength))
        if look and look_lora and look_lora != NONE and look_strength > 0:
            model = _pass_lora(model, look_lora, look_strength)
            used.append("%s at %.2f" % (look_lora, look_strength))
        model = _style(model, style_lora, style_strength, used, who, style_hash)
    print("[%s] %d subject, %d moodboard picture(s); %s; hold until %.2f; lead %r"
          % (who, len(subj), len(look), ", ".join(used) or "no LoRA", hold_until, text[:80]), flush=True)
    return (model, positive, negative_c, text)


def _ranged(cond, start, end):
    """Conditioning active only from start to end (as ConditioningSetTimestepRange does)."""
    import node_helpers
    return node_helpers.conditioning_set_values(cond, {"start_percent": float(start), "end_percent": float(end)})


class RedNodeMossMoodboard:
    """Subject and moodboard pictures in, MOSS-Image model and conditioning out, with a dial per role."""

    @classmethod
    def INPUT_TYPES(cls):
        import folder_paths
        from ..workspace.workspace import MOSS_MOOD_LAYOUTS
        loras = [NONE] + list(folder_paths.get_filename_list("loras"))
        look_def = LOOK_DEFAULT if LOOK_DEFAULT in loras else NONE
        content_def = CONTENT_DEFAULT if CONTENT_DEFAULT in loras else NONE
        return {
            "required": {
                "model": ("MODEL",),
                "clip": ("CLIP",),
                "vae": ("VAE",),
                "prompt": ("STRING", {"multiline": True, "dynamicPrompts": True, "default": "",
                                      "tooltip": "What to make; may be left empty, the pictures lead. The role line "
                                                 "naming the pictures is put in front of it for you, unless "
                                                 "Lead is written. {images} names the moodboard pictures."}),
                "look_lora": (loras, {"default": look_def,
                                      "tooltip": "The LoRA that carries the moodboard's look. Used only when "
                                                 "moodboard pictures are connected."}),
                "look_strength": ("FLOAT", {"default": LOOK_STRENGTH, "min": 0.0, "max": 2.0, "step": 0.05,
                                            "tooltip": "How far from the pictures. 0.25 to 0.3 copies the pose "
                                                       "and scene closely, 0.35 to 0.45 remakes them in its own "
                                                       "way, 0.65 and up lets the prompt lead more."}),
                "content_lora": (loras, {"default": content_def,
                                         "tooltip": "The LoRA that carries the subject into a new scene. Used only "
                                                    "when a subject picture is connected."}),
                "content_strength": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 2.0, "step": 0.05,
                                               "tooltip": "How strongly the subject is carried. 1.0 is what it was trained at."}),
                "hold_until": ("FLOAT", {"default": 1.0, "min": 0.05, "max": 1.0, "step": 0.05,
                                         "tooltip": "When the pictures stop steering, as a share of the steps. 1.0 is "
                                                    "all the way; lower lets the prompt finish the picture freely."}),
                "layout": (list(MOSS_MOOD_LAYOUTS), {"default": MOSS_MOOD_LAYOUTS[0],
                                                     "tooltip": "The edit layout the LoRAs were trained with. Ours and "
                                                                "every ai-toolkit LoRA: ai-toolkit."}),
            },
            "optional": {
                "subject": ("IMAGE", {"tooltip": "The subject to carry (one picture). It becomes Picture 1."}),
                "moodboard": ("IMAGE", {"tooltip": "The look to carry: one picture or a batch. Pictures after the "
                                                   "subject; four pictures in all at most."}),
                "look": ("BOOLEAN", {"default": True, "label_on": "On", "label_off": "Off",
                                     "tooltip": "Carry the moodboard's look. Off leaves the moodboard pictures out."}),
                "content": ("BOOLEAN", {"default": True, "label_on": "On", "label_off": "Off",
                                        "tooltip": "Carry the subject. Off leaves the subject picture out."}),
                "instructions": ("STRING", {"multiline": True, "default": "",
                                            "tooltip": "Words of your own, sent after the prompt: 'keep her red "
                                                       "scarf', 'warmer light'."}),
                "style_lora": (loras, {"default": NONE,
                                       "tooltip": "A style LoRA on top, for example a realism or flat anime one."}),
                "style_strength": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 5.0, "step": 0.05,
                                             "tooltip": "The style LoRA's strength."}),
                "style_words": ("STRING", {"multiline": True, "default": "",
                                           "tooltip": "Style words put before the prompt, for example 'anime style, "
                                                      "clean lines, flat colors, sharp details, cel shaded,'."}),
                "negative": ("STRING", {"multiline": True, "default": "",
                                        "tooltip": "Leave empty for the trained negative: an empty prompt with the "
                                                   "same pictures."}),
                "lead": ("STRING", {"multiline": False, "default": "",
                                    "tooltip": "Advanced: your own role line instead of the built one. Empty uses "
                                               "the built one."}),
            },
        }

    RETURN_TYPES = ("MODEL", "CONDITIONING", "CONDITIONING", "STRING")
    RETURN_NAMES = ("model", "positive", "negative", "prompt")
    FUNCTION = "build"
    CATEGORY = "RedNode/MOSS"

    def build(self, model, clip, vae, prompt, look_lora, look_strength, content_lora, content_strength,
              hold_until, layout, subject=None, moodboard=None, look=True, content=True, instructions="",
              negative="", lead="", style_lora=NONE, style_strength=1.0, style_words=""):
        return moss_build(model, clip, vae, prompt, _split(subject), _split(moodboard), look_lora, look_strength,
                          content_lora, content_strength, hold_until, layout, negative, lead,
                          instructions=instructions, use_look=look, use_content=content,
                          style_lora="" if style_lora == NONE else style_lora, style_strength=style_strength,
                          style_words=style_words)


NODE_CLASS_MAPPINGS = {"RedNodeMossMoodboard": RedNodeMossMoodboard}
NODE_DISPLAY_NAME_MAPPINGS = {"RedNodeMossMoodboard": "RedNode MOSS Moodboard"}
