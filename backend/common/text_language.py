"""Find the language of finished text without a model.

One detector for every engine and for old recordings. It reads the letters and the
most common short words of a text and names its main language, even by a little.
It knows the languages in `DETECTABLE_LANGUAGES`: the ones the app can transcribe,
and Punjabi for recordings of the retired Whisper engine.

Standard library only: the transcription runtimes import this file too.
"""
from __future__ import annotations

import re
from collections import Counter
from typing import Callable, Dict, FrozenSet, Iterable, Optional

_CYRILLIC_STOPWORDS = {
    'ru': frozenset({
        'и', 'в', 'не', 'на', 'я', 'что', 'с', 'он', 'как', 'это',
        'по', 'но', 'они', 'к', 'мы', 'из', 'у', 'за', 'для', 'от',
        'да', 'до', 'во', 'со', 'те',
    }),
    'uk': frozenset({
        'і', 'в', 'не', 'на', 'що', 'з', 'як', 'це', 'та', 'до',
        'по', 'але', 'вони', 'ми', 'за', 'для', 'від', 'він', 'вона', 'чи',
        'у', 'те',
    }),
    'bg': frozenset({
        'и', 'в', 'на', 'да', 'за', 'от', 'с', 'се', 'че', 'не',
        'е', 'съм', 'това', 'какво', 'като', 'но', 'аз', 'ние', 'те', 'по',
        'до',
    }),
    'mk': frozenset({
        'и', 'во', 'на', 'да', 'за', 'од', 'со', 'се', 'дека', 'не',
        'е', 'сум', 'тоа', 'што', 'како', 'но', 'јас', 'ние', 'тие', 'ќе',
        'до', 'те',
    }),
}

# Many short words belong to several languages ("no", "on", "me"). A word goes into the list of every
# language that uses it every day, or it speaks for the wrong one.
_LATIN_STOPWORDS = {
    'en': frozenset({
        'the', 'and', 'is', 'are', 'was', 'were', 'have', 'has', 'that', 'this',
        'with', 'for', 'you', 'not', 'from', 'they', 'would', 'there', 'their', 'what',
        'will', 'about', 'which', 'when', 'your', 'just', 'should', 'could', 'been',
        'to', 'of', 'at', 'we', 'it', 'our', 'but', 'all', 'today', 'everyone', 'morning',
        'in', 'does', 'did', 'can', 'if', 'how', 'who', 'where', 'why', 'yes', 'he', 'she',
        'his', 'them', 'these', 'those', 'because', 'into', 'very', 'than', 'then', 'here',
        'some', 'any', 'said', 'know', 'think', 'want', 'need',
        'no', 'on', 'may', 'as', 'so', 'do', 'be', 'by', 'or', 'an', 'my', 'me', 'up', 'out',
        'more', 'see', 'per', 'come', 'men', 'ten', 'care', 'plus',
    }),
    'fr': frozenset({
        'le', 'la', 'les', 'des', 'une', 'est', 'sont', 'dans', 'pour', 'avec',
        'sur', 'pas', 'que', 'qui', 'nous', 'vous', 'mais', 'cette', 'elle', 'être',
        'tout', 'monde', 'aujourd', 'hui', 'très', 'aussi', 'comme', 'plus', 'fait',
        'de', 'un', 'en', 'et', 'on', 'si', 'son', 'il', 'je', 'par', 'sa', 'non', 'ni', 'nos',
        'dit', 'as', 'là', 'à',
        'me', 'or',
    }),
    'de': frozenset({
        'der', 'die', 'das', 'und', 'ist', 'sind', 'nicht', 'ein', 'eine', 'mit',
        'für', 'auf', 'ich', 'sie', 'wir', 'auch', 'sich', 'von', 'werden', 'haben',
        'heute', 'hallo', 'zusammen', 'oder', 'aber', 'kann', 'noch', 'nach', 'über', 'in',
        'den', 'des', 'er', 'so', 'ja', 'was', 'es', 'am', 'an', 'im', 'zu', 'dem',
        'per', 'plus', 'will',
    }),
    'es': frozenset({
        'el', 'la', 'los', 'las', 'una', 'con', 'por', 'para', 'como', 'pero',
        'más', 'este', 'esta', 'son', 'está', 'que', 'qué', 'del', 'todo', 'todos',
        'muy', 'sobre', 'hoy', 'pasó', 'hola', 'estamos', 'tiene', 'también', 'cuando',
        'no', 'un', 'de', 'en', 'si', 'su', 'le', 'les', 'dos', 'ni', 'nos', 'mis', 'has', 'y',
        'me', 'come', 'he',
    }),
    'pt': frozenset({
        'os', 'as', 'uma', 'com', 'por', 'para', 'não', 'mais', 'como', 'mas',
        'isso', 'está', 'são', 'que', 'dos', 'das', 'nos', 'muito', 'você', 'também',
        'hoje', 'bom', 'falar', 'tudo', 'sobre', 'onde', 'quando', 'ainda', 'pode',
        'de', 'no', 'do', 'na', 'nem', 'sem', 'vai', 'este', 'esta', 'todo', 'todos', 'ali', 'um',
        'em', 'é', 'e', 'à',
        'me', 'come', 'for',
    }),
    'it': frozenset({
        'il', 'gli', 'una', 'che', 'con', 'per', 'sono', 'della', 'delle', 'questo',
        'questa', 'anche', 'come', 'più', 'non', 'dal', 'nel', 'alla', 'essere', 'hanno',
        'siamo', 'città', 'molto', 'oggi', 'ciao', 'tutti', 'bene', 'dove', 'quando', 'in',
        'no', 'un', 'le', 'la', 'li', 'si', 'sa', 'vi', 'su', 'del', 'all', 'vai', 'qui', 'di',
        'è', 'e',
        'me', 'so', 'do',
    }),
    'nl': frozenset({
        'de', 'het', 'een', 'van', 'en', 'dat', 'zijn', 'voor', 'met', 'niet',
        'aan', 'maar', 'ook', 'wordt', 'heeft', 'deze', 'dit', 'naar', 'bij', 'uit',
        'vandaag', 'wij', 'ons', 'jullie', 'waar', 'wanneer', 'alleen', 'moeten', 'in',
        'je', 'om', 'die', 'is', 'kan', 'of', 'er', 'te', 'op',
        'me', 'per', 'ten', 'men', 'we', 'was', 'want', 'plus',
    }),
    'pl': frozenset({
        'nie', 'jest', 'się', 'jak', 'ale', 'czy', 'tak', 'dla', 'przez', 'tego',
        'być', 'może', 'bardzo', 'tylko', 'które', 'który', 'oraz', 'jako', 'wszystko', 'będzie',
        'ten', 'na', 'do', 'to', 'po', 'od', 'za', 'ze', 'musimy', 'jutro',
        'no', 'on', 'by', 'my', 'we', 'plus',
    }),
    'cs': frozenset({
        'jsou', 'není', 'jsem', 'jsme', 'který', 'která', 'které', 'také', 'ještě', 'pouze',
        'velmi', 'však', 'proto', 'nebo', 'jako', 'tento', 'tato', 'bude', 'může', 'při',
        'dobrý', 'den', 'jak', 'máte', 'dnes', 'ráno', 'ahoj', 'prosím', 'děkuji',
        'do', 'na', 'je', 'si', 'od', 'po', 'to', 'se',
        'no', 'on', 'by', 'my', 'ten', 'plus', 'tak', 'ale', 'za',
    }),
    'sk': frozenset({
        'nie', 'som', 'sme', 'ktorý', 'ktorá', 'ktoré', 'tiež', 'ešte', 'veľmi', 'však',
        'preto', 'alebo', 'ako', 'tento', 'táto', 'bude', 'môže', 'pri', 'ale', 'pre',
        'sa', 'na', 'je', 'po', 'do', 'si', 'od', 'to', 'so',
        'no', 'on', 'by', 'my', 'ten', 'plus', 'tak', 'za',
    }),
    'hu': frozenset({
        'hogy', 'nem', 'egy', 'van', 'volt', 'vagy', 'már', 'még', 'csak', 'mint',
        'ezért', 'nagyon', 'lesz', 'ezt', 'azt', 'minden', 'akkor', 'pedig', 'után',
        'kérem', 'következő', 'beszéljünk', 'köszönöm', 'szia', 'igen', 'kell', 'vagyok',
        'is', 'ki', 'el', 'le', 'más', 'az', 'és',
        'no', 'be',
    }),
    'ro': frozenset({
        'este', 'sunt', 'care', 'pentru', 'sau', 'dar', 'mai', 'fost', 'foarte', 'acest',
        'această', 'când', 'dacă', 'după', 'doar', 'într', 'către', 'poate', 'toate', 'asupra',
        'de', 'la', 'din', 'un', 'le', 'nu', 'și', 'să', 'în',
        'per', 'plus', 'are', 'or',
    }),
    'sv': frozenset({
        'och', 'att', 'det', 'som', 'är', 'för', 'med', 'inte', 'har', 'till',
        'på', 'från', 'om', 'men', 'kan', 'var', 'jag', 'vi', 'också', 'skulle',
        'den', 'din', 'de', 'en', 'alla', 'igen',
        'per', 'in', 'be', 'all', 'plus',
    }),
    'da': frozenset({
        'og', 'det', 'at', 'som', 'er', 'for', 'med', 'ikke', 'har', 'til',
        'på', 'fra', 'om', 'men', 'kan', 'var', 'jeg', 'vi', 'også', 'skulle',
        'den', 'din', 'der', 'de', 'en', 'et', 'dit', 'kun', 'igen', 'have',
        'per', 'to', 'by', 'plus',
    }),
    'fi': frozenset({
        'ja', 'on', 'ei', 'että', 'oli', 'olla', 'ole', 'mutta', 'kuin', 'kun',
        'niin', 'vain', 'myös', 'hän', 'sen', 'tämä', 'nämä', 'ovat', 'sekä', 'kanssa',
        'päivä', 'hyvä', 'sää', 'lämmin', 'kiitos', 'hei', 'tänään', 'meidän', 'voidaan',
        'et', 'tai', 'alla', 'se',
        'me', 'no', 'he', 'plus',
    }),
    'et': frozenset({
        'ja', 'on', 'ei', 'et', 'oli', 'ole', 'kui', 'aga', 'või', 'ning',
        'ka', 'see', 'need', 'nad', 'oma', 'mis', 'kes', 'siis', 'väga', 'juba',
        'sa', 'ma',
        'me', 'no', 'all',
    }),
    'lv': frozenset({
        'un', 'ir', 'nav', 'ka', 'par', 'ar', 'no', 'uz', 'bet', 'vai',
        'arī', 'tas', 'šī', 'kas', 'kur', 'lai', 'tikai', 'ļoti', 'bija', 'būs',
        'to',
    }),
    'lt': frozenset({
        'ir', 'yra', 'kad', 'su', 'iš', 'į', 'bet', 'taip', 'tai', 'tas',
        'šis', 'kas', 'kur', 'tik', 'labai', 'buvo', 'bus', 'tačiau',
        'per', 'po', 'tu',
        'to', 'ten', 'be',
    }),
    'hr': frozenset({
        'je', 'su', 'nije', 'sam', 'smo', 'ali', 'ili', 'kao', 'što', 'koji',
        'koja', 'koje', 'za', 'od', 'na', 'samo', 'vrlo', 'može', 'bude', 'također',
        'ako', 'kad', 'sa', 'do', 'da', 'se', 'to',
        'no', 'on', 'me', 'more', 'plus',
    }),
    'sl': frozenset({
        'in', 'je', 'so', 'ni', 'sem', 'smo', 'ali', 'kot', 'kaj', 'ki',
        'za', 'od', 'na', 'samo', 'zelo', 'lahko', 'bo', 'tudi', 'vendar', 'ker',
        'do', 'to', 'po', 'pri', 'med', 'ko', 'si', 'da', 'se',
        'no', 'on', 'me', 'more', 'plus',
    }),
    'mt': frozenset({
        'li', 'fil', 'fuq', 'minn', 'għal', 'biex', 'mhux', 'huwa', 'hija', 'kif',
        'meta', 'jekk', 'iżda', 'wkoll', 'aktar', 'dan', 'din', 'kollha',
        'il', 'ta',
    }),
    'tr': frozenset({
        've', 'bir', 'bu', 'için', 'ile', 'çok', 'ama', 'değil', 'gibi', 'daha',
        'kadar', 'olarak', 'şey', 'evet', 'hayır', 'sonra', 'şimdi', 'nasıl', 'çünkü', 'ben',
        'biz', 'siz', 'var', 'yok', 'merhaba', 'teşekkür', 'bugün', 'yarın', 'lütfen',
        'son',
        'on', 'not', 'an', 'in', 'ten',
    }),
    'vi': frozenset({
        'và', 'là', 'của', 'có', 'không', 'một', 'những', 'cho', 'được', 'trong',
        'này', 'với', 'các', 'đã', 'tôi', 'chúng', 'để', 'người', 'khi', 'như',
        'rất', 'cũng', 'thì', 'mà', 'về', 'đó', 'nhưng', 'phải', 'sẽ', 'chào',
        'do', 'so', 'to', 'an',
    }),
    'id': frozenset({
        'yang', 'dan', 'ini', 'itu', 'dengan', 'untuk', 'tidak', 'dari', 'pada', 'adalah',
        'akan', 'saya', 'kami', 'kita', 'mereka', 'sudah', 'juga', 'atau', 'ada', 'dalam',
        'bisa', 'karena', 'bahwa', 'kamu', 'sedang', 'uang', 'kantor', 'mobil', 'saja',
        'per',
    }),
    'ms': frozenset({
        'yang', 'dan', 'ini', 'itu', 'dengan', 'untuk', 'tidak', 'dari', 'pada', 'adalah',
        'akan', 'saya', 'kami', 'kita', 'mereka', 'sudah', 'juga', 'atau', 'ada', 'dalam',
        'boleh', 'kerana', 'bahawa', 'awak', 'sedang', 'wang', 'pejabat', 'kereta', 'sahaja',
        'per',
    }),
    'fil': frozenset({
        'ang', 'ng', 'mga', 'sa', 'ay', 'at', 'si', 'ni', 'ko', 'mo',
        'po', 'hindi', 'ito', 'kung', 'ako', 'ikaw', 'siya', 'tayo', 'sila', 'naman',
        'lang', 'din', 'rin', 'may', 'wala', 'salamat', 'kasi', 'pero', 'dahil', 'paano',
        'na',
        'so', 'no',
    }),
}

# Strictly language-unique or near-unique Latin diacritics/letters only.
# Pan-European vowels (é, è, à, ä, ö, ü, ó, etc.) are intentionally excluded
# so they never override stopword evidence across Spanish/Italian/Portuguese/
# Finnish/Hungarian/Czech/French/German.
_LATIN_CHAR_HINTS = {
    'mt': frozenset('ħġċ'),
    'pl': frozenset('łąęśźżń'),
    'ro': frozenset('ăîșțşţ'),
    'hu': frozenset('őű'),
    'cs': frozenset('ěřů'),
    'sk': frozenset('ľĺŕ'),
    'lv': frozenset('āēīūķļņģ'),
    'lt': frozenset('ėįų'),
    'et': frozenset('õ'),
    'da': frozenset('æø'),
    'de': frozenset('ß'),
    'fr': frozenset('œ'),
    'es': frozenset('ñ¿¡'),
    'pt': frozenset('ã'),
    'hr': frozenset('đ'),
    'tr': frozenset('ğı'),
    'vi': frozenset('ơưạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳỵỷỹ'),
}


def _arabic_form(text: str) -> str:
    """One spelling for letters that Persian and Arabic keyboards write differently, without marks."""
    return re.sub('[\u064b-\u0652\u0640]', '', text).replace('\u064a', '\u06cc').replace('\u0643', '\u06a9')


_ARABIC_STOPWORDS = {
    language: frozenset(_arabic_form(word) for word in words)
    for language, words in {
        'fa': (
            'در', 'به', 'از', 'که', 'این', 'را', 'با', 'است', 'برای', 'آن',
            'یک', 'هم', 'شما', 'هست', 'نیست', 'بود', 'شد', 'خود', 'تا', 'بر',
            'اما', 'اگر', 'هر', 'چه', 'ها', 'های', 'می', 'باید', 'خیلی', 'بله',
        ),
        'ar': (
            'في', 'على', 'إلى', 'أن', 'هذا', 'هذه', 'التي', 'الذي', 'لا', 'هو',
            'هي', 'كان', 'عن', 'مع', 'كل', 'لم', 'قد', 'أو', 'ثم', 'بعد',
            'نحن', 'أنا', 'هل', 'إن', 'ذلك', 'هناك', 'لكن', 'نعم', 'شكرا', 'اليوم',
        ),
    }.items()
}
_ARABIC_CHAR_HINTS = {'fa': frozenset('پچژگ'), 'ar': frozenset('ةأإ')}

# Written Cantonese and written Mandarin share most characters. These do not.
_CANTONESE_CHARS = frozenset('嘅咗喺冇唔佢哋嚟啲咁乜嘢睇嗰咩嘞噉')
_MANDARIN_CHARS = frozenset('的是不没沒这這那他她们們什么麼')

# Pairs that little text cannot tell apart. The caller's own language decides them.
_CLOSE_PAIRS = (
    frozenset({'da', 'sv'}), frozenset({'cs', 'sk'}), frozenset({'hr', 'sl'}),
    frozenset({'id', 'ms'}), frozenset({'zh', 'yue'}),
)
# The runner-up of a close pair counts as "unsure" from this share of the best score.
_CLOSE_SHARE = 0.6

DETECTABLE_LANGUAGES: FrozenSet[str] = frozenset(
    set(_LATIN_STOPWORDS) | set(_CYRILLIC_STOPWORDS) | set(_ARABIC_STOPWORDS)
    | {'el', 'hi', 'pa', 'th', 'ko', 'ja', 'zh', 'yue'}
)


# Letters of each writing system. Digits, marks of punctuation and symbols are left out.
_SCRIPT_LETTERS = {
    'latin': re.compile('[A-Za-z\u00aa\u00b5\u00ba\u00c0-\u00d6\u00d8-\u00f6\u00f8-\u024f\u1e00-\u1eff]'),
    'greek': re.compile('[\u0370-\u03ff\u1f00-\u1fff]'),
    'cyrillic': re.compile('[\u0400-\u04ff]'),
    'arabic': re.compile('[\u0620-\u064a\u066e-\u06d3\u06d5\u06fa-\u06ff\u0750-\u077f\ufb50-\ufdff\ufe70-\ufefc]'),
    'devanagari': re.compile('[\u0900-\u0963\u0970-\u097f]'),
    'gurmukhi': re.compile('[\u0a01-\u0a5e\u0a70-\u0a75]'),
    'thai': re.compile('[\u0e01-\u0e3a\u0e40-\u0e4e]'),
    'kana': re.compile('[\u3041-\u3096\u309d-\u309f\u30a1-\u30fa\u30fc-\u30ff\u31f0-\u31ff]'),
    'han': re.compile('[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\U00020000-\U0002fa1f]'),
    'hangul': re.compile('[\uac00-\ud7a3\u1100-\u11ff\u3130-\u318f]'),
}
# A Chinese, Japanese or Korean character carries about as much as two letters.
_SCRIPT_WEIGHT = {'han': 2, 'kana': 2, 'hangul': 2}
# A caller that names so few languages expects one of them, so there one telling word is enough.
_FEW_CANDIDATES = 5
# Letters of a script needed before it can be named.
_MIN_SCRIPT_LETTERS = 4
_SPACED_SCRIPTS = frozenset({'latin', 'greek', 'cyrillic', 'arabic', 'devanagari', 'gurmukhi'})
_SINGLE_LANGUAGE_SCRIPTS = {'greek': 'el', 'devanagari': 'hi', 'gurmukhi': 'pa', 'thai': 'th', 'hangul': 'ko'}
_WORD_RE = re.compile(r"[^\W\d_]+", flags=re.UNICODE)


def _by_word(table: Dict[str, FrozenSet[str]]) -> Dict[str, tuple]:
    languages_of: Dict[str, list] = {}
    for language, words in table.items():
        for word in words:
            languages_of.setdefault(word, []).append(language)
    return {word: tuple(languages) for word, languages in languages_of.items()}


_LATIN_WORDS = _by_word(_LATIN_STOPWORDS)
_CYRILLIC_WORDS = _by_word(_CYRILLIC_STOPWORDS)
_ARABIC_WORDS = _by_word(_ARABIC_STOPWORDS)
_LATIN_HINT_CHARS = {character: language for language, characters in _LATIN_CHAR_HINTS.items() for character in characters}
_LATIN_HINT_RE = re.compile('[' + ''.join(_LATIN_HINT_CHARS) + ']')
_CYRILLIC_HINTS = (
    (re.compile('[іїєґ]'), (('uk', 4),)),
    (re.compile('[ыэё]'), (('ru', 4),)),
    (re.compile('[ѓќѕјљњџ]'), (('mk', 4),)),
    (re.compile('ъ'), (('bg', 2), ('ru', 1))),
)


def _pick(scores: Dict[str, int], hint: Optional[str], *, floor: int) -> Optional[str]:
    """The clear winner of `scores`, or the caller's language when a close pair is too near to call."""
    ranked = sorted(scores.items(), key=lambda item: item[1], reverse=True)
    if not ranked or ranked[0][1] < floor:
        return None
    best, best_score = ranked[0]
    second, second_score = ranked[1] if len(ranked) > 1 else (None, 0)
    # The other one of the pair can share its place with a third language.
    other = second if hint == best else hint
    if hint in scores and scores.get(other, 0) >= best_score * _CLOSE_SHARE and frozenset({best, other}) in _CLOSE_PAIRS:
        return hint
    return best if best_score > second_score else None


def _empty_scores(table: Dict[str, object], candidates: Optional[FrozenSet[str]]) -> Dict[str, int]:
    return {language: 0 for language in table if candidates is None or language in candidates}


def _add_word_scores(scores: Dict[str, int], words: Iterable[str], languages_of: Dict[str, tuple], points: int) -> Dict[str, int]:
    """Add the points of the telling words. Returns the points that each of these words gave."""
    points_of = {word: count * points for word, count in Counter(words).items() if word in languages_of}
    for word, value in points_of.items():
        for language in languages_of[word]:
            if language in scores:
                scores[language] += value
    return points_of


def _pick_by_words(
    scores: Dict[str, int], points_of: Dict[str, int], languages_of: Dict[str, tuple], hint: Optional[str],
    *, floor: int, has_letters_of: Callable[[str], bool], candidates: Optional[FrozenSet[str]],
) -> Optional[str]:
    """`_pick`, but only when no single word decides: "No, no. Okay." is not Latvian.

    The language needs two different words, and no other may be ahead of it without any one of them.
    `has_letters_of` says if the text has letters that only this language uses: as good as one word.
    Among a few candidates one word is enough: a leftover of the recording's language in a summary.
    """
    picked = _pick(scores, hint, floor=floor)
    if picked is None or (candidates is not None and len(candidates) <= _FEW_CANDIDATES):
        return picked
    own = {word: value for word, value in points_of.items() if picked in languages_of[word]}
    if len(own) < 2 and not (own and has_letters_of(picked)):
        return None
    for word, value in own.items():
        for language, score in scores.items():
            if score > scores[picked] - value and language != picked and language not in languages_of[word] \
                    and frozenset({language, picked}) not in _CLOSE_PAIRS:
                return None
    return picked


def _detect_latin(raw: str, lowered: str, words, hint, candidates) -> Optional[str]:
    scores = _empty_scores(_LATIN_STOPWORDS, candidates)
    # A telling letter counts at most twice, so one name cannot outweigh the words.
    char_bonus: Dict[str, int] = {}
    for character in _LATIN_HINT_RE.findall(lowered):
        language = _LATIN_HINT_CHARS[character]
        if language in scores and char_bonus.get(language, 0) < 2:
            char_bonus[language] = char_bonus.get(language, 0) + 1
            scores[language] += 1
    points_of = _add_word_scores(scores, words, _LATIN_WORDS, 3)

    def has_letters_of(language: str) -> bool:
        # Not in a name: "Talk to Łukasz" is not Polish.
        letters = _LATIN_CHAR_HINTS.get(language, frozenset())
        return any(word[0].islower() and not letters.isdisjoint(word) for word in _WORD_RE.findall(raw))

    return _pick_by_words(scores, points_of, _LATIN_WORDS, hint, floor=3, has_letters_of=has_letters_of, candidates=candidates)


def _detect_cyrillic(lowered: str, words, hint, candidates) -> Optional[str]:
    scores = _empty_scores(_CYRILLIC_STOPWORDS, candidates)
    letters_of = set()
    for pattern, points in _CYRILLIC_HINTS:
        found = len(pattern.findall(lowered))
        for language, value in points:
            if found and language in scores:
                scores[language] += value * found
                if len(points) == 1:
                    letters_of.add(language)
    points_of = _add_word_scores(scores, words, _CYRILLIC_WORDS, 2)
    return _pick_by_words(scores, points_of, _CYRILLIC_WORDS, hint, floor=1, has_letters_of=letters_of.__contains__, candidates=candidates)


def _detect_arabic(raw: str, hint, candidates) -> Optional[str]:
    scores = _empty_scores(_ARABIC_STOPWORDS, candidates)
    for language in scores:
        scores[language] += sum(raw.count(character) for character in _ARABIC_CHAR_HINTS[language])
    _add_word_scores(scores, _WORD_RE.findall(_arabic_form(raw)), _ARABIC_WORDS, 3)
    return _pick(scores, hint, floor=1)


def _detect_han(raw: str, counts: Dict[str, int], hint, candidates) -> Optional[str]:
    def allowed(language: str) -> bool:
        return candidates is None or language in candidates

    # Japanese always mixes kana into its Chinese characters.
    if allowed('ja') and counts.get('kana', 0) * 5 >= counts.get('han', 0):
        return 'ja'
    scores = {
        language: sum(raw.count(character) for character in characters)
        for language, characters in (('zh', _MANDARIN_CHARS), ('yue', _CANTONESE_CHARS)) if allowed(language)
    }
    picked = _pick(scores, hint, floor=1)
    if picked:
        return picked
    # Chinese characters without a telling one: the caller's language if it is Chinese, else Mandarin.
    if hint in scores:
        return hint
    return 'zh' if 'zh' in scores else None


def detect_text_language(
    text: str,
    *,
    hint: Optional[str] = None,
    candidates: Optional[Iterable[str]] = None,
) -> Optional[str]:
    """Name the main language of `text`, or None when there is too little to tell.

    `hint` is a language somebody chose or an engine reported. It only decides between two
    languages that little text cannot tell apart (Danish and Swedish, Czech and Slovak,
    Croatian and Slovenian, Indonesian and Malay, Mandarin and Cantonese), and Chinese
    characters without a telling one. Clear words always win over it.
    `candidates` limits the answer to these codes.
    One common word never names a language, because it is a word of others too. In Latin and Cyrillic
    letters it takes two, unless `candidates` has only a few codes.
    """
    raw = str(text or '').strip()
    if not raw:
        return None
    allowed = None if candidates is None else frozenset(candidates)
    hint = hint if isinstance(hint, str) and hint in DETECTABLE_LANGUAGES else None

    counts = {script: len(pattern.findall(raw)) for script, pattern in _SCRIPT_LETTERS.items()}
    # Chinese characters and kana are one writing system here; Japanese is told apart below.
    totals = {script: count * _SCRIPT_WEIGHT.get(script, 1) for script, count in counts.items() if script != 'kana'}
    totals['han'] += counts['kana'] * _SCRIPT_WEIGHT['kana']
    script, letters = max(totals.items(), key=lambda item: item[1])
    if letters < _MIN_SCRIPT_LETTERS or sum(1 for value in totals.values() if value == letters) > 1:
        return None
    lowered = raw.lower()
    words = _WORD_RE.findall(lowered) if script in _SPACED_SCRIPTS else []
    # Two words and eight letters, or as much in a script that does not space its words.
    if (len(words) < 2 or sum(len(word) for word in words) < 8) if script in _SPACED_SCRIPTS else letters < 8:
        return None

    if script == 'latin':
        return _detect_latin(raw, lowered, words, hint, allowed)
    if script == 'cyrillic':
        return _detect_cyrillic(lowered, words, hint, allowed)
    if script == 'arabic':
        return _detect_arabic(raw, hint, allowed)
    if script == 'han':
        return _detect_han(raw, counts, hint, allowed)
    language = _SINGLE_LANGUAGE_SCRIPTS[script]
    return language if allowed is None or language in allowed else None
