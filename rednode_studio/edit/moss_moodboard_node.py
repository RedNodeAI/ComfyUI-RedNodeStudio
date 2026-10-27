"""RedNode MOSS Remake: pictures into MOSS-Image through the Remake LoRA, picture in, picture out.

MOSS-Image has no reference path of its own; the pictures ride core's edit encoder and the Look LoRA decides what
is taken from them. In use its strength is a copy-to-new dial: about 0.3 copies the pose and scene closely, 0.4
remakes them in its own way, 1.0 lets a written place replace the background. The node also hands out the canvas
(shaped like picture 1, or picture 1 itself for image to image) and the denoise to sample it at.

The subject role (the Content LoRA) stays in moss_build for the Workspace's later use; the node does not offer it.
Registered from local/ while the MOSS Remake is pinned (see workspace.MOSS_MOOD_ON).
"""
import torch

MAX_REFS = 4          # the edit encoder reads four pictures at most
REF_PX = 1024         # the long side a reference is sent at by default (the LoRAs trained at 1 MP)
LOOK_DEFAULT = "moss_remake_v1.safetensors"
CONTENT_DEFAULT = "moss_content_v1_4200.safetensors"   # the Workspace's dormant subject role
NONE = "None"
LOOK_STRENGTH = 0.4   # the field-tested default: 0.3 close copy, 0.4 remake, 0.65 the prompt leads more
# the quick settings, Look Strength and Hold Until, from the field tests (the Workspace card's MOSS_MOOD_QUICK)
QUICK = {"Close Copy": (0.3, 1.0), "Remake": (0.4, 1.0), "Prompt Leads": (0.4, 0.15),
         "Prompt Pose": (0.65, 0.15), "New Location": (1.0, 1.0)}
STYLES = ("None", "Realism", "Anime")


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


def _cap(im, px=REF_PX):
    """One picture, RGB, its long side scaled to px either way, in steps of 16. Lower carries less of the picture's
    detail across, higher more."""
    im = im[:, :, :, :3]
    h, w = int(im.shape[1]), int(im.shape[2])
    scale = float(px) / float(max(h, w))
    nw, nh = max(16, int(round(w * scale / 16)) * 16), max(16, int(round(h * scale / 16)) * 16)
    if (nw, nh) != (w, h):
        import comfy.utils
        im = comfy.utils.common_upscale(im.movedim(-1, 1), nw, nh, "area" if scale < 1 else "lanczos",
                                        "disabled").movedim(1, -1).clamp(0, 1)
    return im


def _split(images):
    """An IMAGE batch as a list of single pictures, RGB, at the size they came in (moss_build sizes them)."""
    if images is None:
        return []
    return [images[i:i + 1, :, :, :3] for i in range(images.shape[0])]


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
               who="RedNode MOSS Remake", instructions="", use_look=True, use_content=True,
               style_lora="", style_strength=1.0, style_words="", style_hash="", ref_px=REF_PX):
    """The node and the Workspace tab share this. subjects / looks are lists of single pictures; the subject is
    Picture 1, the looks follow, four in all. use_look / use_content switch a role off with its pictures still
    connected. Returns (model, positive, negative, text). A model of None skips the LoRAs (the caller has no
    model to patch). style_words go before the prompt and style_lora loads with them (the Realism / Anime toggles)."""
    if str(style_words or "").strip():
        prompt = (str(style_words).strip() + " " + str(prompt or "").strip()).strip()
    from ..workspace.workspace import moss_mood_encode, plain_encode
    subj = [_cap(s, ref_px) for s in (subjects or [])][:1] if use_content else []
    look = [_cap(s, ref_px) for s in (looks or [])][:MAX_REFS - len(subj)] if use_look else []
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


def canvas_for(first, megapixels):
    """The canvas size: picture 1's shape (a square without one) at about this many megapixels, in steps of 16."""
    area = max(0.0625, float(megapixels)) * 1024 * 1024
    ar = (float(first.shape[2]) / float(first.shape[1])) if first is not None else 1.0
    w = max(256, min(4096, int(round((area * ar) ** 0.5 / 16.0)) * 16))
    h = max(256, min(4096, int(round((area / ar) ** 0.5 / 16.0)) * 16))
    return w, h


class RedNodeMossRemake:
    """Moodboard pictures in; MOSS-Image model, conditioning, canvas and denoise out."""

    @classmethod
    def INPUT_TYPES(cls):
        import folder_paths
        from ..workspace.workspace import MOSS_MOOD_LAYOUTS
        loras = [NONE] + list(folder_paths.get_filename_list("loras"))
        look_def = LOOK_DEFAULT if LOOK_DEFAULT in loras else NONE
        return {
            "required": {
                "model": ("MODEL",),
                "clip": ("CLIP",),
                "vae": ("VAE",),
                "moodboard": ("IMAGE", {"tooltip": "One picture or a batch, four at most. The first is picture 1: "
                                                   "the canvas takes its shape and image to image starts from it."}),
                "prompt": ("STRING", {"multiline": True, "dynamicPrompts": True, "default": "",
                                      "tooltip": "May be left empty: the pictures lead. The more you write, the more "
                                                 "the prompt wins over the pictures. {images} names them."}),
                "quick": (["Custom"] + list(QUICK), {"default": "Custom",
                          "tooltip": "Custom uses Look Strength and Hold Until below. Close Copy 0.30, Remake 0.40, "
                                     "Prompt Leads 0.40 with Hold 0.15, Prompt Pose 0.65 with Hold 0.15, New "
                                     "Location 1.00 (a written place replaces the background)."}),
                "look_lora": (loras, {"default": look_def, "tooltip": "The MOSS Remake LoRA (moss_remake_v1)."}),
                "look_strength": ("FLOAT", {"default": LOOK_STRENGTH, "min": 0.0, "max": 2.0, "step": 0.05,
                                            "tooltip": "How far from the pictures. 0.25 to 0.3 copies the pose and "
                                                       "scene closely, 0.35 to 0.45 remakes them in its own way, "
                                                       "1.0 lets a written place replace the background."}),
                "hold_until": ("FLOAT", {"default": 1.0, "min": 0.05, "max": 1.0, "step": 0.05,
                                         "tooltip": "When the pictures stop steering, as a share of the steps. "
                                                    "Lower lets the prompt finish the picture."}),
                "style": (list(STYLES), {"default": "None",
                          "tooltip": "Style words put before the prompt: Realism (a photograph) or Anime (clean "
                                     "lines, flat colours). Pair it with a style LoRA below if you have one."}),
                "style_lora": (loras, {"default": NONE, "tooltip": "A MOSS style LoRA on top, optional."}),
                "style_strength": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 5.0, "step": 0.05,
                                             "tooltip": "The style LoRA's strength."}),
                "reference_size": ("INT", {"default": REF_PX, "min": 256, "max": 1536, "step": 32,
                                           "tooltip": "The long side each picture is read at, scaled up or down. "
                                                      "1024 is what the LoRA learned at; lower (about 736) carries "
                                                      "less of the picture's detail across, higher carries more."}),
                "megapixels": ("FLOAT", {"default": 1.0, "min": 0.25, "max": 4.0, "step": 0.05,
                                         "tooltip": "The canvas size. Its shape is picture 1's."}),
                "image_to_image": ("BOOLEAN", {"default": False, "label_on": "On", "label_off": "Off",
                                               "tooltip": "The canvas is picture 1 itself, so the result copies it "
                                                          "more closely. Wire the denoise output to the sampler."}),
                "denoise": ("FLOAT", {"default": 0.8, "min": 0.05, "max": 1.0, "step": 0.05,
                                      "tooltip": "Image to image: how much of picture 1 is redrawn. Without image "
                                                 "to image the denoise output is 1.0."}),
                "layout": (list(MOSS_MOOD_LAYOUTS), {"default": MOSS_MOOD_LAYOUTS[0],
                                                     "tooltip": "The edit layout the LoRA was trained with. Ours and "
                                                                "every ai-toolkit LoRA: ai-toolkit."}),
            },
            "optional": {
                "latent": ("LATENT", {"tooltip": "An empty latent of your own: its size and batch replace the "
                                                 "megapixels canvas. With image to image, picture 1 is encoded at "
                                                 "that size."}),
                "instructions": ("STRING", {"multiline": True, "default": "copy the content and subjects in {images}",
                                            "tooltip": "Words sent after the prompt. {images} names the pictures. "
                                                       "Clear it, or write your own: 'warmer light'."}),
                "style_words": ("STRING", {"multiline": True, "default": "",
                                           "tooltip": "Your own style words in place of the Style choice's."}),
                "negative": ("STRING", {"multiline": True, "default": "",
                                        "tooltip": "Leave empty for the trained negative: an empty prompt with the "
                                                   "same pictures."}),
                "lead": ("STRING", {"multiline": False, "default": "",
                                    "tooltip": "Advanced: your own role line instead of the built one."}),
            },
        }

    RETURN_TYPES = ("MODEL", "CONDITIONING", "CONDITIONING", "LATENT", "FLOAT", "STRING")
    RETURN_NAMES = ("model", "positive", "negative", "latent", "denoise", "prompt")
    FUNCTION = "build"
    CATEGORY = "RedNode/MOSS"
    DESCRIPTION = ("Picture in, picture out on MOSS-Image: the moodboard's look, pose and scene carried by the Look "
                   "LoRA, with a canvas shaped like picture 1 and an optional image to image start.")

    def build(self, model, clip, vae, moodboard, prompt, quick, look_lora, look_strength, hold_until, style,
              style_lora, style_strength, megapixels, image_to_image, denoise, layout, instructions="",
              style_words="", negative="", lead="", latent=None, reference_size=REF_PX):
        from ..workspace.workspace import MOSS_STYLES
        if quick in QUICK:
            look_strength, hold_until = QUICK[quick]
        words = str(style_words or "").strip() or (MOSS_STYLES[style.lower()][3] if style in STYLES[1:] else "")
        looks = _split(moodboard)
        model, positive, negative_c, text = moss_build(
            model, clip, vae, prompt, [], looks, look_lora, look_strength, NONE, 0.0, hold_until, layout, negative,
            lead, instructions=instructions, use_content=False,
            style_lora="" if style_lora == NONE else style_lora, style_strength=style_strength, style_words=words,
            ref_px=reference_size)
        first = looks[0] if looks else None
        batch = 1
        if latent is not None and latent.get("samples") is not None:
            # a wired latent sets the size and batch; its pixel size is its own grid times the VAE's
            sm = latent["samples"]
            f = (vae.spacial_compression_encode() if hasattr(vae, "spacial_compression_encode")
                 else int(latent.get("downscale_ratio_spacial", 8)))
            w, h, batch = int(sm.shape[-1]) * f, int(sm.shape[-2]) * f, int(sm.shape[0])
        else:
            w, h = canvas_for(first, megapixels)
        if image_to_image and first is not None:
            import comfy.utils
            px = comfy.utils.common_upscale(first.movedim(-1, 1), w, h, "lanczos", "center").movedim(1, -1)
            enc = vae.encode(px[:, :, :, :3])
            out = {"samples": enc.repeat(batch, *([1] * (enc.dim() - 1))) if batch > 1 else enc}
            dn = float(denoise)
        elif latent is not None:
            out, dn = latent, 1.0
        else:
            out = {"samples": torch.zeros((1, 4, h // 8, w // 8)), "downscale_ratio_spacial": 8}
            dn = 1.0
        print("[RedNode MOSS Remake] canvas %d x %d%s%s" % (w, h, " (the wired latent)" if latent is not None else "",
                                                            ", image to image at %.2f" % dn if dn < 1.0 else ""),
              flush=True)
        return (model, positive, negative_c, out, dn, text)


NODE_CLASS_MAPPINGS = {"RedNodeMossRemake": RedNodeMossRemake}
NODE_DISPLAY_NAME_MAPPINGS = {"RedNodeMossRemake": "RedNode MOSS Remake"}
