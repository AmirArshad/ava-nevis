"""Makes the font files of the app from those of the page, one file for each weight.

GPUI takes only the normal weight of a variable font on the Mac, so each weight is a file of its own here.

    uvx --from "fonttools[woff]==4.60.1" python native/app/fonts/make_fonts.py          checks the files
    uvx --from "fonttools[woff]==4.60.1" python native/app/fonts/make_fonts.py --write  writes them

The sources, and what each file must hash to, are in the two JSON files beside this script.
"""
import hashlib
import io
import json
import sys
from pathlib import Path

from fontTools.ttLib import TTFont
from fontTools.varLib import instancer

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def make(source: bytes, weight: int) -> bytes:
    # Without the time of today, or no two runs would give the same bytes.
    font = TTFont(io.BytesIO(source), recalcTimestamp=False)
    font = instancer.instantiateVariableFont(font, {"wght": weight}, updateFontNames=True)
    font.flavor = None
    out = io.BytesIO()
    font.save(out)
    return out.getvalue()


def main() -> int:
    write = "--write" in sys.argv[1:]
    wrong = []
    for pin_file in sorted(HERE.glob("*.json")):
        pin = json.loads(pin_file.read_text(encoding="utf-8"))
        source = (ROOT / pin["source"]["path"]).read_bytes()
        if sha256(source) != pin["source"]["sha256"]:
            wrong.append(pin["source"]["path"])
            continue
        for file in pin["files"]:
            made = make(source, file["weight"])
            path = ROOT / file["path"]
            if write:
                path.write_bytes(made)
            same = path.is_file() and path.read_bytes() == made
            if not same or sha256(made) != file["sha256"]:
                wrong.append(f"{file['path']} is made as {len(made)} bytes, {sha256(made)}")
    print("\n".join(wrong) if wrong else "All font files are as written down.")
    return 1 if wrong else 0


if __name__ == "__main__":
    sys.exit(main())
