"""The pack's root folder, for the folders that sit beside the code (looks, camera_sets, local, ...), and the two
checks every file name from a request or a workflow goes through before a file is opened."""
import os

# rednode_studio/core/paths.py -> the pack root, two folders up
PACK_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


def listed(kind, name):
    """The name as ComfyUI lists it in a model folder ("loras", "vae", ...), or None.

    A model name from a request or a workflow only ever opens a file ComfyUI already offers in that folder's
    list: the name is matched against the list, never joined into a path."""
    if not isinstance(name, str) or not name:
        return None
    try:
        import folder_paths
        names = folder_paths.get_filename_list(kind)
    except Exception:
        return None
    want = name.replace("\\", "/")
    for n in names:
        if n.replace("\\", "/") == want:
            return n
    return None


def _roots():
    """The folders whose location says something about this computer, longest first."""
    found = {PACK_ROOT, os.path.expanduser("~")}
    try:
        import folder_paths
        found.update(x for x in (getattr(folder_paths, "base_path", None), getattr(folder_paths, "models_dir", None),
                                 folder_paths.get_output_directory(), folder_paths.get_input_directory(),
                                 folder_paths.get_temp_directory(), folder_paths.get_user_directory()) if x)
    except Exception:
        pass
    found.update(os.path.realpath(x) for x in list(found))
    return sorted((x for x in found if isinstance(x, str) and len(x) > 3), key=len, reverse=True)


def safe_text(err, limit=300):
    """An error's wording as the browser may be told it: the same sentence with every path on this computer cut
    down to what follows ComfyUI's own folders, or to the file name. The system's messages name full paths
    (the drive, the user folder), and a route answers anyone who can reach the server."""
    import re
    text = str(err)
    for root in _roots():
        for form in {root, root.replace("\\", "/"), root.replace("\\", "\\\\")}:
            text = re.sub(re.escape(form) + r"[\\/]*", "", text, flags=re.I)
    # any other drive or share path; a letter inside a word (the p of http://) is not a drive
    text = re.sub(r"(?:(?<![A-Za-z0-9])[A-Za-z]:[\\/]+|\\\\+)(?:[^\s'\"<>|\\/]+[\\/]+)*", "", text)
    text = re.sub(r"(?<![\w.:/])/(?:[^\s'\"/]+/)+", "", text)                           # any other rooted path
    return text[:limit]


def inside(path, root):
    """True when path, with links resolved, is root or sits under it."""
    try:
        path, root = os.path.realpath(path), os.path.realpath(root)
        return os.path.commonpath([os.path.normcase(path), os.path.normcase(root)]) == os.path.normcase(root)
    except (ValueError, OSError):       # another drive, or a name the system cannot resolve
        return False
