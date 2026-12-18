"""Score paired transcriptions offline.

Usage: python scripts/benchmarks/score_transcriptions.py pairs.jsonl
Each UTF-8 line must contain JSON with string reference and hypothesis fields.
Rates are null when the aggregate reference length is zero.
"""

import argparse
import json
import sys
import unicodedata


_TRANSLATION = str.maketrans({
    "ي": "ی", "ى": "ی", "ك": "ک",
    **{chr(0x660 + i): str(i) for i in range(10)},
    **{chr(0x6F0 + i): str(i) for i in range(10)},
})
_IGNORED = set("\u200b\u200c\u200d\u2060\ufeff\u0640")


def normalize(text):
    text = unicodedata.normalize("NFC", text).casefold().translate(_TRANSLATION)
    chars = []
    for char in text:
        code = ord(char)
        if char in _IGNORED or (
            (0x064B <= code <= 0x065F or code == 0x0670 or 0x06D6 <= code <= 0x06ED)
            and unicodedata.category(char) in {"Mn", "Me"}
        ):
            continue
        chars.append(" " if unicodedata.category(char).startswith("P") else char)
    return " ".join("".join(chars).split())


def edit_distance(reference, hypothesis):
    # Keep only the shorter dimension of the dynamic-programming table.
    if len(reference) < len(hypothesis):
        reference, hypothesis = hypothesis, reference
    previous = list(range(len(hypothesis) + 1))
    for i, left in enumerate(reference, 1):
        current = [i]
        for j, right in enumerate(hypothesis, 1):
            current.append(min(current[-1] + 1, previous[j] + 1,
                               previous[j - 1] + (left != right)))
        previous = current
    return previous[-1]


def score(lines):
    totals = {
        "utterances": 0, "empty_hypotheses": 0,
        "word_errors": 0, "reference_words": 0,
        "character_errors": 0, "reference_characters": 0,
    }
    for number, line in enumerate(lines, 1):
        try:
            pair = json.loads(line)
        except json.JSONDecodeError as exc:
            raise ValueError(f"line {number}: invalid JSON ({exc.msg})") from exc
        if not isinstance(pair, dict) or not all(
            isinstance(pair.get(key), str) for key in ("reference", "hypothesis")
        ):
            raise ValueError(f"line {number}: reference and hypothesis must be strings")
        ref, hyp = (normalize(pair[key]) for key in ("reference", "hypothesis"))
        ref_words, hyp_words = ref.split(), hyp.split()
        ref_chars, hyp_chars = ref.replace(" ", ""), hyp.replace(" ", "")
        totals["utterances"] += 1
        if not hyp:
            totals["empty_hypotheses"] += 1
        totals["word_errors"] += edit_distance(ref_words, hyp_words)
        totals["reference_words"] += len(ref_words)
        totals["character_errors"] += edit_distance(ref_chars, hyp_chars)
        totals["reference_characters"] += len(ref_chars)
    for rate, errors, count in (("wer", "word_errors", "reference_words"),
                                ("cer", "character_errors", "reference_characters")):
        totals[rate] = totals[errors] / totals[count] if totals[count] else None
    return totals


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input", help="UTF-8 JSONL file")
    args = parser.parse_args()
    try:
        with open(args.input, encoding="utf-8-sig") as source:
            result = score(source)
    except (OSError, UnicodeError, ValueError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    print(json.dumps(result, ensure_ascii=False, sort_keys=True))
    return 0


if __name__ == "__main__":
    sys.exit(main())
