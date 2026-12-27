"""Finalize and verify the bundled Arabic guide. Run with uv --with pymupdf."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path

import pymupdf as fitz

ROOT = Path(__file__).resolve().parent.parent
PDF = ROOT / "public" / "docs" / "USER-GUIDE-ar.pdf"
REPORT = ROOT / "docs" / "guide" / "verification.json"
TEMP = PDF.with_suffix(".finalized.pdf")

with fitz.open(PDF) as document:
    if len(document) < 12:
        raise RuntimeError(f"Guide is unexpectedly short: {len(document)} pages")
    document.set_metadata(
        {
            "title": "برهومنز — دليل العمل والمحاسبة",
            "author": "Barhomnz",
            "subject": "دليل نقطة البيع والمخزون والمحاسبة — الإصدار 5.3.0",
            "keywords": "Barhomnz, POS, accounting, inventory, Arabic, برهومنز",
            "creator": "Barhomnz guide renderer",
            "producer": "Microsoft Edge + PyMuPDF",
        }
    )
    page_count = len(document)
    for index, page in enumerate(document):
        footer = f"Barhomnz  |  {index + 1} / {page_count}"
        width = fitz.get_text_length(footer, fontname="helv", fontsize=8)
        page.insert_text(
            ((page.rect.width - width) / 2, page.rect.height - 17),
            footer,
            fontname="helv",
            fontsize=8,
            color=(0.35, 0.43, 0.46),
        )
    document.save(TEMP, garbage=4, deflate=True)

TEMP.replace(PDF)
# Keep the historical repository/download URL working with the same guide.
COMPATIBILITY_PDF = ROOT / 'docs' / 'USER-GUIDE-ar.pdf'
COMPATIBILITY_PDF.write_bytes(PDF.read_bytes())
page_text_counts: list[int] = []
empty_pages: list[int] = []
out_of_bounds: list[dict[str, object]] = []
with fitz.open(PDF) as document:
    metadata = document.metadata
    for index, page in enumerate(document):
        text = page.get_text().strip()
        page_text_counts.append(len(text))
        if len(text) < 20:
            empty_pages.append(index + 1)
        for block in page.get_text("blocks"):
            x0, y0, x1, y1 = block[:4]
            if x0 < -1 or y0 < -1 or x1 > page.rect.width + 1 or y1 > page.rect.height + 1:
                out_of_bounds.append({"page": index + 1, "bbox": [x0, y0, x1, y1]})
    if empty_pages:
        raise RuntimeError(f"Pages with missing text: {empty_pages}")
    if out_of_bounds:
        raise RuntimeError(f"Text outside page bounds: {out_of_bounds[:5]}")

payload = PDF.read_bytes()
report = {
    "file": "public/docs/USER-GUIDE-ar.pdf",
    "pages": page_count,
    "fileBytes": len(payload),
    "sha256": hashlib.sha256(payload).hexdigest(),
    "pageTextCharacters": page_text_counts,
    "emptyPages": empty_pages,
    "outOfBoundsBlocks": out_of_bounds,
    "metadata": metadata,
}
REPORT.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
print(json.dumps(report, ensure_ascii=False, indent=2))
