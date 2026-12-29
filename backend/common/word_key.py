"""The form in which two hearings of one word are the same."""
from __future__ import annotations

import re

# A sign belongs to the number right behind it, also with a currency between them. After a letter it is a hyphen.
NUMBER_SIGN = r"(?<!\w)[+\uff0b\u00b1\-\u2010-\u2013\u2212\ufe63\uff0d](?=[$\u00a3\u00a5\u20ac\uff04\uffe5]?[.,]?\d)"
# With the decimal point of ".5". The dots before a number that ends a pause ("...5") are none.
NUMBER_START = rf"(?:{NUMBER_SIGN}|(?<![\w.,])[.,](?=\d))"
_SPOKEN_RE = re.compile(rf"{NUMBER_START}|(?<=\d)[^\w\s]+(?=\d)|\w+")
_SAME_SIGN = str.maketrans(dict.fromkeys("\u2010\u2011\u2012\u2013\u2212\ufe63\uff0d", "-") | {"\uff0b": "+"})


def word_key(text: str) -> str:
    """Return the letters and digits of a word, without its case and the punctuation around it.

    What makes another number of the same digits stays: a sign, a decimal point and a separator between digits.
    """
    return "".join(_SPOKEN_RE.findall(text.casefold())).translate(_SAME_SIGN)
