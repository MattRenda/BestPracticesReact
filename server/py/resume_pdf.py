#!/usr/bin/env python3
"""Tailors a developer's own resume PDF in place: same file, same layout, fonts and design, new wording.

  resume_pdf.py extract <in.pdf>             -> JSON {"units": [...], "text": "..."} on stdout
  resume_pdf.py apply <in.pdf> <out.pdf>     <- JSON {"<unit id>": "new text"} on stdin
                                             -> JSON {"applied": [...], "skipped": [{"id", "reason"}]}
  resume_pdf.py preview <in.pdf> <out.jpg>   -> a picture of the first page

A "unit" is one paragraph of the resume: a bullet, a summary paragraph, a skills line. Units that hold facts
that must not change (name, contact details, job and school lines, dates, headings) are marked locked. When
a unit is rewritten, its old text is truly removed from the PDF (redaction, not a white box on top, so
applicant systems that read the text don't see both), and the new text is set in the same place, in the same
font when the PDF's embedded font has every letter needed, else the closest standard font, same size and
color. If the new text doesn't fit in the same lines (allowing the font to shrink to 90%), that unit is skipped
and keeps its original wording.
"""
import json
import re
import sys
import unicodedata

import pymupdf

BULLETS = set("•●▪■◦‣∙·–-*►▸➤✓✔")
BULLET_RE = re.compile(r"^\s*[•●▪■◦‣∙·►▸➤✓✔*–-]\s*")
YEAR_RE = re.compile(r"\b(19|20)\d{2}\b|\bpresent\b", re.I)
CONTACT_RE = re.compile(r"@|https?://|www\.|\.com\b|linkedin|github|\(\d{3}\)|\d{3}[-.\s]\d{3}[-.\s]\d{4}", re.I)


def clean(t):
    return re.sub(r"\s+", " ", unicodedata.normalize("NFKC", t)).strip()


def span_is_bullet(span):
    t = span["text"].strip()
    return len(t) == 1 and t in BULLETS


def lines_of(page):
    """Every text line on the page, with the bits needed to group and rewrite them."""
    out = []
    # Bullets drawn as shapes (a disc or square just left of the line), as browsers and Word often do.
    markers = [d["rect"] for d in page.get_drawings() if 1 < d["rect"].width < 9 and 1 < d["rect"].height < 9]
    d = page.get_text("dict", flags=pymupdf.TEXT_PRESERVE_WHITESPACE | pymupdf.TEXT_MEDIABOX_CLIP)
    for bi, block in enumerate(d["blocks"]):
        if block.get("type") != 0:
            continue
        for line in block["lines"]:
            spans = [s for s in line["spans"] if s["text"].strip()]
            if not spans:
                continue
            bullet = span_is_bullet(spans[0])
            body = spans[1:] if bullet else spans
            if not body:
                continue
            text = "".join(s["text"] for s in body)
            if not bullet and BULLET_RE.match(text) and len(text) > 2 and text.strip()[0] in BULLETS and text.strip()[1:2] == " ":
                bullet = True  # "• text" in one span: the bullet stays, the text after it is the line
            main = max(body, key=lambda s: len(s["text"].strip()))
            x0 = min(s["bbox"][0] for s in body)
            y0, y1 = min(s["bbox"][1] for s in body), max(s["bbox"][3] for s in body)
            if not bullet and any(m.x1 <= x0 + 1 and x0 - m.x1 < 22 and y0 <= (m.y0 + m.y1) / 2 <= y1 for m in markers):
                bullet = True
            out.append({
                "block": bi,
                "block_bbox": block["bbox"],
                "spans": body,
                "bullet": bullet,
                "text": text,
                "x0": x0,
                "bbox": pymupdf.Rect(x0, min(s["bbox"][1] for s in body), max(s["bbox"][2] for s in body), max(s["bbox"][3] for s in body)),
                "baseline": main["origin"][1],
                "size": main["size"],
                "font": main["font"],
                "flags": main["flags"],
                "color": main["color"],
            })
    return out


def paragraphs(page):
    """Lines grouped into paragraphs: a bullet and its wrapped lines, a summary paragraph, a skills line."""
    paras = []
    cur = None
    prev = None
    for ln in lines_of(page):
        start = (
            cur is None
            or ln["bullet"]
            or ln["block"] != prev["block"] and abs(ln["x0"] - cur["lines"][0]["x0"]) > 2.5
            or abs(ln["size"] - prev["size"]) > 0.6
            or (ln["flags"] & 16) != (prev["flags"] & 16)
            or ln["baseline"] - prev["baseline"] > prev["size"] * 1.75
            or ln["baseline"] <= prev["baseline"] - 1  # a new column, or text above
            or abs(ln["x0"] - prev["x0"]) > 2.5 and not (prev is cur["lines"][0] and cur["bullet"])
        )
        if start:
            cur = {"lines": [ln], "bullet": ln["bullet"]}
            paras.append(cur)
        else:
            cur["lines"].append(ln)
        prev = ln
    for p in paras:
        parts = []
        for ln in p["lines"]:
            t = clean(BULLET_RE.sub("", ln["text"]) if ln is p["lines"][0] and p["bullet"] else ln["text"])
            if parts and parts[-1].endswith("-") and t[:1].islower():
                parts[-1] += t  # a word hyphenated across lines
            else:
                parts.append(t)
        p["text"] = " ".join(parts)
    return paras


def kind_and_lock(p, index_on_page, page_no):
    t = p["text"]
    words = t.split()
    items = [x.strip() for x in re.split(r"[,;|•·]", t) if x.strip()]
    is_list = len(items) >= 3 and all(len(x.split()) <= 4 for x in items)
    kind = "bullet" if p["bullet"] else "list" if is_list else "para"
    bold = all(ln["flags"] & 16 for ln in p["lines"])
    locked = (
        CONTACT_RE.search(t) is not None
        or (page_no == 0 and index_on_page == 0)  # the name
        or (kind != "list" and len(words) < 6)  # headings, titles, short lines
        or (YEAR_RE.search(t) and len(words) < 14 and kind != "bullet")  # "Lead Engineer, Acme — 2019 – Present"
        or (bold and len(words) < 14)
        or (t.isupper() and len(words) < 10)
    )
    return kind, bool(locked)


def capacity(doc, page, p, cache):
    """About how many characters fit in the paragraph's lines at its own size: a length budget for a rewrite."""
    first = p["lines"][0]
    f = font_for(doc, page, first, p["text"], cache)
    left, right, _base, _pitch = layout(p, page)
    avg = f["font"].text_length(p["text"], fontsize=first["size"]) / max(len(p["text"]), 1)
    return max(int(len(p["lines"]) * (right - left) / max(avg, 0.1) * 0.95), len(p["text"]))  # the original fits, by definition


def image_based(page):
    """A scan, photo or screenshot with an invisible text layer (OCR): its wording can't be changed in place."""
    trace = page.get_texttrace()
    return bool(trace) and sum(1 for t in trace if t["type"] == 3) > len(trace) / 2


def extract(path):
    doc = pymupdf.open(path)
    units = []
    cache = {}
    for pno, page in enumerate(doc):
        frozen = image_based(page)
        for i, p in enumerate(paragraphs(page)):
            kind, locked = kind_and_lock(p, i, pno)
            locked = locked or frozen
            u = {"id": f"p{pno}-{i}", "page": pno, "kind": kind, "locked": locked, "text": p["text"]}
            if not locked:
                u["max_chars"] = capacity(doc, page, p, cache)
            units.append(u)
    text = "\n".join(clean(pg.get_text()) for pg in doc)
    return {"units": units, "text": text}


BASE14 = {  # (serif, bold, italic, mono) -> standard font
    (False, False, False): "helv", (False, True, False): "hebo", (False, False, True): "heit", (False, True, True): "hebi",
    (True, False, False): "tiro", (True, True, False): "tibo", (True, False, True): "tiit", (True, True, True): "tibi",
}


def font_for(doc, page, line, text, cache):
    """The PDF's own font when it has every letter of `text`, else the closest standard font."""
    name = line["font"]
    if name not in cache:
        cache[name] = None
        for xref, ext, _type, basefont, _n, _enc in page.get_fonts(full=False) if False else [f[:6] for f in page.get_fonts()]:
            if basefont.split("+")[-1] == name.split("+")[-1] and ext in ("ttf", "otf", "cff", "cid", "pfa", "pfb"):
                try:
                    buf = doc.extract_font(xref)[3]
                    if buf:
                        cache[name] = (f"R{xref}", buf, pymupdf.Font(fontbuffer=buf))
                except Exception:
                    pass
                break
    own = cache[name]
    if own and all(c == " " or own[2].has_glyph(ord(c)) for c in text):
        return {"fontname": own[0], "fontbuffer": own[1], "font": own[2]}
    flags = line["flags"]
    if flags & 8:
        std = "cobo" if flags & 16 else "cour"
    else:
        std = BASE14[(bool(flags & 4) or bool(re.search(r"serif|times|georgia|garamond|roman|minion|cambria", name, re.I)) and not re.search(r"sans", name, re.I), bool(flags & 16), bool(flags & 2))]
    return {"fontname": std, "fontbuffer": None, "font": pymupdf.Font(std)}


def color_of(c):
    return ((c >> 16 & 255) / 255, (c >> 8 & 255) / 255, (c & 255) / 255)


_page_lines = {}


def layout(p, page):
    """Where the paragraph's text goes: its left edge, the column's right edge, its first baseline, line pitch.
    The right edge is the furthest any line in the same column reaches (lines starting near this one's left)."""
    lines = p["lines"]
    left = min(ln["x0"] for ln in lines)
    key = (id(page.parent), page.number)
    if key not in _page_lines:
        _page_lines[key] = lines_of(page)
    column = [ln["bbox"].x1 for ln in _page_lines[key] if left - 40 <= ln["x0"] <= left + 40]
    right = max([max(ln["bbox"].x1 for ln in lines)] + column)
    right = min(right, page.rect.x1 - 18)
    pitch = (lines[-1]["baseline"] - lines[0]["baseline"]) / (len(lines) - 1) if len(lines) > 1 else lines[0]["size"] * 1.25
    return left, right, lines[0]["baseline"], pitch


def fits(fnt, size, text, width, max_lines):
    """Greedy word wrap with the font's real widths: the lines, or None if it needs more than max_lines."""
    out, cur = [], ""
    for w in text.split(" "):
        t = f"{cur} {w}" if cur else w
        if fnt.text_length(t, fontsize=size) <= width:
            cur = t
        else:
            if not cur:
                return None
            out.append(cur)
            cur = w
            if fnt.text_length(cur, fontsize=size) > width:
                return None
    if cur:
        out.append(cur)
    return out if len(out) <= max_lines else None


def apply(path, out_path, rewrites):
    doc = pymupdf.open(path)
    applied, skipped = [], []
    font_cache = {}
    for pno, page in enumerate(doc):
        plans = []
        for i, p in enumerate(paragraphs(page)):
            uid = f"p{pno}-{i}"
            if uid not in rewrites:
                continue
            new = clean(rewrites[uid])
            kind, locked = kind_and_lock(p, i, pno)
            locked = locked or image_based(page)
            if locked:
                skipped.append({"id": uid, "reason": "locked"})
                continue
            first = p["lines"][0]
            f = font_for(doc, page, first, new, font_cache)
            left, right, base, pitch = layout(p, page)
            n = len(p["lines"])
            wrapped = None
            for scale in (1.0, 0.97):  # any smaller and the line visibly stands out
                size = first["size"] * scale
                wrapped = fits(f["font"], size, new, right - left, n)
                if wrapped:
                    break
            if not wrapped:
                skipped.append({"id": uid, "reason": "doesn't fit"})
                continue
            plans.append((uid, p, f, size, left, base, pitch * (size / first["size"]) if scale < 1 else pitch, wrapped))
        if not plans:
            continue
        for _uid, p, *_ in plans:
            for ln in p["lines"]:
                r = pymupdf.Rect(ln["bbox"])
                h = r.height
                r.y0 += h * 0.12
                r.y1 -= h * 0.12
                page.add_redact_annot(r)
        page.apply_redactions(images=pymupdf.PDF_REDACT_IMAGE_NONE, graphics=pymupdf.PDF_REDACT_LINE_ART_NONE)
        for uid, p, f, size, left, base, pitch, wrapped in plans:
            if f["fontbuffer"] and f["fontname"] not in {x[4] for x in page.get_fonts()}:
                page.insert_font(fontname=f["fontname"], fontbuffer=f["fontbuffer"])
            color = color_of(p["lines"][0]["color"])
            for k, text in enumerate(wrapped):
                page.insert_text((left, base + k * pitch), text, fontname=f["fontname"], fontsize=size, color=color)
            applied.append(uid)
    doc.save(out_path, garbage=3, deflate=True)
    return {"applied": applied, "skipped": skipped}


def page_band(img):
    """The resume page in a phone screenshot or photo: the longest run of rows that are mostly pure white,
    which drops the status bar, toolbars and buttons around it. The whole image when there's no clear page."""
    g = img.convert("L")
    w, h = g.size
    px = g.load()
    step = max(1, w // 300)
    white = [sum(1 for x in range(0, w, step) if px[x, y] >= 248) / len(range(0, w, step)) for y in range(h)]
    best, start, gap = (0, 0), None, 0
    for y, f in enumerate(white + [0]):
        if f > 0.5:
            if start is None:
                start = y
            gap = 0
        elif start is not None:
            gap += 1
            if gap > 12 or y == h:
                end = y - gap + 1
                if end - start > best[1] - best[0]:
                    best = (start, end)
                start, gap = None, 0
    top, bottom = best
    if bottom - top < h * 0.35:
        return img
    # Trim to where the page's own content starts and ends: dark pixels in the middle of the width, so a close
    # button or scroll bar at the edges of a screenshot doesn't count
    lo, hi = int(w * 0.12), int(w * 0.85)
    rows = [y for y in range(top, bottom) if any(px[x, y] < 160 for x in range(lo, hi, step))]
    if rows:
        top, bottom = max(top, rows[0] - 40), min(bottom, rows[-1] + 40)
    return img.crop((0, top, w, bottom))


def from_image(path, out_path):
    """An image of a resume (screenshot, photo) as a one-page PDF: the same picture, cropped to the page, with an
    invisible text layer read from it by Tesseract, so job forms take it and applicant systems can read it."""
    import os
    import subprocess
    import tempfile

    from PIL import Image, ImageOps

    img = ImageOps.exif_transpose(Image.open(path)).convert("RGB")
    img = page_band(img)
    if img.width < 2000:  # Tesseract reads best at about 300 dpi; a phone screenshot is nearer 100
        img = img.resize((2000, round(img.height * 2000 / img.width)), Image.LANCZOS)
    dpi = round(img.width / 8.5)  # a page about as wide as Letter
    with tempfile.TemporaryDirectory() as tmp:
        src = os.path.join(tmp, "page.jpg")
        img.save(src, quality=85, dpi=(dpi, dpi))
        subprocess.run(["tesseract", src, os.path.join(tmp, "out"), "-l", "eng", "--dpi", str(dpi), "pdf"], check=True, capture_output=True, timeout=80)
        with open(os.path.join(tmp, "out.pdf"), "rb") as f, open(out_path, "wb") as o:
            o.write(f.read())
    return {"ok": True, "width": img.width, "height": img.height}


def preview(path, out_path):
    doc = pymupdf.open(path)
    pix = doc[0].get_pixmap(dpi=96)
    pix.save(out_path, jpg_quality=75) if out_path.endswith(".jpg") else pix.save(out_path)
    return {"ok": True}


if __name__ == "__main__":
    cmd = sys.argv[1]
    if cmd == "extract":
        res = extract(sys.argv[2])
    elif cmd == "apply":
        res = apply(sys.argv[2], sys.argv[3], json.load(sys.stdin))
    elif cmd == "from-image":
        res = from_image(sys.argv[2], sys.argv[3])
    elif cmd == "preview":
        res = preview(sys.argv[2], sys.argv[3])
    else:
        raise SystemExit(f"unknown command {cmd}")
    json.dump(res, sys.stdout)
