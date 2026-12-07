#!/usr/bin/env python3
"""Compress an image to <=2 MiB JPEG for the sidecar (QQ inbound images).

Usage: compress.py <path>
Prints the output path on success (original path if already fine).
Same ladder as the WeChat bridge: try decreasing edges/qualities.
Exits non-zero when the image cannot be made sendable.
"""
import os
import sys

LIMIT = 2 * 1024 * 1024


def main():
    path = sys.argv[1]
    try:
        from PIL import Image
    except Exception as e:
        print("pillow unavailable: %s" % e, file=sys.stderr)
        return 1
    try:
        img = Image.open(path)
        if img.mode in ("RGBA", "LA", "P"):
            img = img.convert("RGB")
    except Exception as e:
        print("open failed: %s" % e, file=sys.stderr)
        return 1
    # Already fine: return the original path unchanged.
    try:
        if os.path.getsize(path) <= LIMIT:
            print(path)
            return 0
    except Exception:
        pass
    out_path = path + ".compressed.jpg"
    for edge, quality in ((1600, 72), (1280, 60), (1024, 50),
                          (800, 40), (640, 30), (480, 22)):
        w, h = img.size
        im = img
        if max(w, h) > edge:
            if w >= h:
                im = img.resize((edge, int(h * edge / w)), Image.LANCZOS)
            else:
                im = img.resize((int(w * edge / h), edge), Image.LANCZOS)
        im.save(out_path, "JPEG", quality=quality)
        if os.path.getsize(out_path) <= LIMIT:
            print(out_path)
            return 0
    print("cannot fit under 2 MiB", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
