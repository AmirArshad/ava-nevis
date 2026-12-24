"""Narrow, deterministic absence-of-transcript guards for the summary languages.

These match clear denials, not affirmative mentions of a supplied transcript, and only words for
the transcript of the recording: an ad without approved "content" or a missing "printout" is an
ordinary topic of a meeting. The older English patterns also take "content" alone. In every language
a sentence like that inside a longer summary is a reason to ask again, not to refuse. They are not a general factual
grounding detector or an exhaustive list of every possible denial paraphrase.
"""
import re
from typing import List

# Nothing more follows, so the word stands for the transcript of this recording.
_END = r"\s*(?:[^\w\s]|$)"


def _denials(word: str, of: str, clear: str, before: str, after: str) -> tuple:
    """Patterns for a language whose word for a transcript also means a copy, a printout or a transfer.

    `word` counts with `of` ("of the meeting"), at the end, or right before `after` ("is missing"),
    and a `clear` word always. `before` is what stands in front of them ("was not provided").
    """
    return (
        rf"\b(?:{before}).{{0,20}}\b(?:{word}\w*(?: (?:{of})|{_END})|(?:{clear}))",
        rf"\b(?:{word}\w*(?: (?:{of}))? |(?:{clear})\w*.{{0,35}})(?:{after})",
    )


DENIAL_PATTERNS = {
    # Not affirmative phrases like "the transcript provided by the vendor".
    "en": (
        r"\btranscript\s+(?:(?:does|did)\s+not\s+(?:contain|include)|(?:appears|seems)\s+to\s+be\s+(?:missing|empty))\b",
        r"\bnot\s+(?:provided?|shared?|included?|attached?)\s+(?:a|any|the)\s+(?:\w+\s+)?transcript\b",
        r"\bno (?:meeting|recording|audio|appointment|call|interview|lecture|podcast|video|voice[- ]note|brainstorm|music|session)?\s*(?:content|transcript)\b",
        r"\b(?:transcript|content)\s+(?:was\s+|were\s+)?not\s+(?:provided|found|available)\b",
        r"\b(?:transcript|content)\s+(?:is|was|were)\s+(?:missing|empty)\b",
        r"\bonly\s+.{0,80}?(?:system\s+status|exit\s+commands?)\b",
    ),
    "es": (
        rf"\bno hay (?:ninguna )?transcripci[oó]n(?:{_END}| (?:disponible|de la (?:reuni[oó]n|grabaci[oó]n|llamada|conversaci[oó]n)))",
        r"\bno se (?:ha )?(?:proporcion(?:[oó]|ado)|facilit(?:[oó]|ado)|incluy[oó]|incluido)(?: ninguna| una| la)? (?:transcripci[oó]n|contenido de la (?:reuni[oó]n|grabaci[oó]n|llamada|conversaci[oó]n))",
        r"\b(?:transcripci[oó]n|contenido de la (?:reuni[oó]n|grabaci[oó]n|llamada|conversaci[oó]n)).{0,35}(?:no (?:fue|est[aá]|se ha) (?:proporcionad|disponible)|(?:est[aá]|es) (?:ausente|vac[ií]))",
    ),
    "fr": (
        r"\baucun(?:e)? (?:transcription|contenu de (?:(?:la )?r[ée]union|l['’](?:enregistrement|appel|audio)|la conversation)).{0,50}(?:fourni|disponible|pr[eé]sent)",
        r"\b(?:transcription|contenu de (?:(?:la )?r[ée]union|l['’](?:enregistrement|appel|audio)|la conversation)).{0,35}(?:n['’](?:a|est).{0,20}(?:fourni|disponible)|(?:est|[ée]tait) (?:absent|vide))",
    ),
    "de": (
        r"\bkein(?:e|en)? (?:transkript|besprechungsinhalt|sitzungsinhalt).{0,50}(?:bereitgestellt|vorhanden|verf[uü]gbar)",
        r"\b(?:transkript|besprechungsinhalt).{0,35}(?:nicht (?:bereitgestellt|vorhanden|verf[uü]gbar)|(?:ist|war) (?:leer|nicht vorhanden))",
    ),
    "zh": (
        rf"(?:未|没有|沒有)提供(?:任何)?(?:文字(?:记录|記錄|稿)|逐字稿|录音稿){_END}",
        r"(?:未|没有|沒有)(?:提供|包含).{0,12}(?:转录|轉錄|(?:会议|會議)(?:记录|記錄|内容|內容))",
        rf"(?:未|没有|沒有)提供(?:记录|記錄){_END}",
        r"(?:缺少|缺乏).{0,12}(?:会议|會議)(?:记录|記錄|内容|內容|转录|轉錄)",
        r"(?:会议|會議)(?:记录|記錄|内容|內容|转录|轉錄).{0,12}(?:缺失|为空|為空|不存在)",
    ),
    "ja": (
        r"(?:文字起こし|トランスクリプト|会議(?:の)?内容|議事録).{0,20}(?:提供されてい(?:ない|ません)|提供されません|提供されなかった|ありません|含まれていない|見つか(?:らない|りません))",
    ),
    "it": (
        r"\bnessuna trascrizione.{0,30}(?:fornit|disponibil)",
        r"\bnon [eè] stat[ao] (?:fornita|fornito|inclusa|incluso).{0,20}(?:trascrizione|contenuto della (?:riunione|registrazione|chiamata|conversazione))",
        r"\b(?:trascrizione|contenuto della (?:riunione|registrazione|chiamata|conversazione)).{0,35}(?:non [eè] (?:stat[ao] )?(?:fornit|disponibile)|[eè] (?:assente|vuot))",
    ),
    "pa": (
        r"(?:(?:ਮੀਟਿੰਗ|ਰਿਕਾਰਡਿੰਗ|ਗੱਲਬਾਤ) (?:ਦੀ|ਦਾ) (?:ਕੋਈ )?ਪ੍ਰਤੀਲਿਪੀ|ਮੀਟਿੰਗ ਦੀ ਸਮੱਗਰੀ).{0,30}(?:ਪ੍ਰਦਾਨ ਨਹੀਂ|ਉਪਲਬਧ ਨਹੀਂ|ਮੌਜੂਦ ਨਹੀਂ|ਗਾਇਬ|ਖਾਲੀ)",
        r"(?:میٹنگ دی (?:کوئی )?نقل|میٹنگ دا متن|میٹنگ دی گل بات).{0,30}(?:فراہم نہیں|موجود نہیں|خالی)",
    ),
    "hi": (
        r"(?:प्रतिलेख|ट्रांसक्रिप्ट|^\W*प्रतिलिपि|(?:बैठक|रिकॉर्डिंग|बातचीत) की (?:कोई )?प्रतिलिपि|बैठक की सामग्री).{0,30}(?:प्रदान नहीं|उपलब्ध नहीं|मौजूद नहीं|गायब|अनुपस्थित|खाली)",
    ),
    "ko": (
        r"(?:녹취록|전사 내용|회의 내용|회의록).{0,20}(?:제공되지|없(?:습니다|어)|누락)",
    ),
    "pt": (
        r"\bnenhuma transcri[cç][aã]o.{0,30}(?:fornecid|dispon[ií]ve)",
        rf"\bn[aã]o h[aá] (?:nenhuma )?transcri[cç][aã]o(?:{_END}| (?:dispon[ií]vel|da (?:reuni[aã]o|grava[cç][aã]o|chamada|conversa)))",
        r"\bn[aã]o foi (?:fornecid[ao]|inclu[ií]d[ao]).{0,20}(?:transcri[cç][aã]o|conte[uú]do da (?:reuni[aã]o|grava[cç][aã]o|chamada|conversa))",
        r"\b(?:transcri[cç][aã]o|conte[uú]do da (?:reuni[aã]o|grava[cç][aã]o|chamada|conversa)).{0,35}(?:n[aã]o (?:foi|est[aá]) (?:fornecid|dispon[ií]vel)|(?:est[aá]|[eé]) (?:ausente|vazi))",
    ),
    "ar": (
        r"\b(?:لم (?:يتم|يتوفر|يُقدَّم|يقدم)|لا (?:يوجد|يتوفر)).{0,20}\b(?:نص|تفريغ|محتوى) (?:صوتي )?(?:ال|لل)(?:اجتماع|تسجيل|محادثة|مكالمة)",
        rf"\b(?:لم (?:يتم|يتوفر|يُقدَّم|يقدم)|لا (?:يوجد|يتوفر)).{{0,20}}\b(?:نص|تفريغ)(?: مكتوب)?{_END}",
        r"\b(?:نص|تفريغ|محتوى) (?:ال|لل)(?:اجتماع|تسجيل|محادثة|مكالمة).{0,20}(?:غير (?:متوفر|متاح|موجود)|مفقود|فارغ)",
    ),
    "bg": (
        *_denials(
            r"препис", r"(?:на|от) (?:срещата|записа|разговора|обаждането)",
            r"транскрип|стенограм",
            r"не (?:е|беше) (?:предоставен|наличен|приложен)\w*",
            r"не (?:е|беше) (?:предоставен|наличен|приложен)|липсва|е праз",
        ),
        rf"\bняма (?:предоставен |наличен )?препис(?:{_END}| (?:на|от) (?:срещата|записа|разговора|обаждането))",
    ),
    "yue": (
        r"(?:未有|冇|無|沒有)(?:提供|包含).{0,12}(?:轉錄|(?:會議|錄音)(?:記錄|內容|文字稿))",
        r"(?:(?:會議|錄音)(?:記錄|內容|文字稿)|轉錄).{0,12}(?:缺失|係空|不存在|未有提供|冇提供)",
    ),
    "hr": _denials(
        r"prijepis", r"sastanka|snimke|razgovora|poziva",
        r"transkript",
        r"nije (?:dostavljen|dostupan|priložen)\w*",
        r"nije (?:dostavljen|dostupan|priložen)|nedostaje|je prazan",
    ),
    "cs": _denials(
        r"přepis", r"schůzky|porady|jednání|nahrávky|rozhovoru|hovoru",
        r"transkript",
        r"nebyl[ao]? (?:poskytnut|k dispozici|dodán|přiložen)\w*",
        r"nebyl (?:poskytnut|k dispozici|dodán|přiložen)|není k dispozici|chybí|je prázdný",
    ),
    "da": (
        *_denials(
            r"udskrift", r"(?:af|fra) (?:mødet|samtalen|optagelsen|opkaldet)",
            r"transskri",
            r"ikke (?:angivet|leveret|givet|vedlagt|modtaget)",
            r"er ikke (?:angivet|leveret|tilgængelig|vedlagt)|mangler|er tom",
        ),
        rf"\bingen (?:udskrift (?:tilgængelig|(?:af|fra) (?:mødet|samtalen|optagelsen|opkaldet))|transskri\w*(?:{_END}| (?:af|fra|blev|er) ))",
    ),
    "nl": (
        r"\bgeen (?:transcript|transcriptie|vergaderinhoud)\b.{0,50}(?:verstrekt|beschikbaar|aanwezig|gegeven|aangeleverd)",
        r"\b(?:transcript|transcriptie)\b.{0,35}(?:niet (?:verstrekt|beschikbaar|aanwezig)|ontbreekt|is leeg)",
    ),
    "et": (
        r"(?:(?:\b(?:koosoleku|salvestise|vestluse|kõne) |^\W*)üleskirjutus|\btranskript)\w*.{0,35}(?:ei (?:esitatud|edastatud|ole (?:esitatud|saadaval))|puudub|on tühi)",
    ),
    "fil": (
        r"\bwalang (?:ibinigay|naibigay|available|nakuha).{0,20}(?:transcript|transkrip)",
        rf"\bwalang (?:transcript|transkrip\w*)(?:{_END}| (?:ng (?:pulong|usapan|recording)|na (?:ibinigay|available)))",
        r"\b(?:transcript|transkrip)\w*.{0,35}(?:hindi (?:ibinigay|naibigay|available)|walang laman|nawawala)",
    ),
    "fi": (
        r"\b(?:litteroin|transkript)\w*.{0,35}(?:ei (?:toimitettu|annettu|ole (?:toimitettu|annettu|saatavilla))|puuttuu|on tyhjä)",
    ),
    "el": _denials(
        r"(?:μεταγραφή|απομαγνητοφώνηση)", r"της (?:σύσκεψης|συνάντησης|ηχογράφησης|κλήσης|συνομιλίας)",
        r"απομαγνητοφώνηση",
        r"δεν (?:δόθηκε|παρασχέθηκε|υπάρχει|είναι διαθέσιμη)",
        r"δεν (?:δόθηκε|παρασχέθηκε|υπάρχει|είναι διαθέσιμη)|λείπει|είναι κενή",
    ),
    "hu": (
        r"\bnem (?:áll rendelkezésre|érkezett|adtak meg) (?:az? )?(?:(?:megbeszélés|értekezlet|találkozó|beszélgetés|felvétel|hívás)\w* )?átirat",
        r"(?:(?:megbeszélés|értekezlet|találkozó|beszélgetés|felvétel|hívás)\w* |^\W*(?:az? )?)átirat\w* (?:nem (?:áll rendelkezésre|érkezett|elérhető)|hiányzik|üres)",
    ),
    "id": (
        rf"\btidak ada transkrip(?:{_END}| (?:rapat|pertemuan|rekaman|percakapan|yang (?:diberikan|tersedia)))",
        r"\btranskrip\b.{0,35}(?:tidak (?:diberikan|tersedia|disediakan|disertakan)|kosong)",
    ),
    "lv": (
        r"\bnav (?:sniegt|pieejam|pievienot)\w*.{0,20}(?:(?:sapulces|ieraksta|sarunas|zvana) atšifrējum|transkript)",
        r"(?:(?:\b(?:sapulces|ieraksta|sarunas|zvana) |^\W*)atšifrējum|\btranskript)\w*.{0,35}(?:nav (?:sniegt|pieejam|pievienot)|trūkst|ir tukš)",
    ),
    "lt": (
        r"\b(?:nepateikt|nebuvo pateikt)\w*.{0,20}(?:stenogram|transkrip)",
        r"\b(?:stenogram|transkrip)\w*.{0,35}(?:nepateikt|neprieinam|nebuvo pateikt|trūksta|yra tušči)",
    ),
    "mk": _denials(
        r"препис", r"(?:од|на) (?:состанокот|снимката|разговорот|повикот)",
        r"транскрипт",
        r"не (?:е|беше) (?:доставен|достапен|обезбеден)\w*",
        r"не (?:е|беше) (?:доставен|достапен|обезбеден)|недостасува|е празен",
    ),
    "ms": (
        rf"\btiada transkrip(?:{_END}| (?:mesyuarat|rakaman|perbualan|(?:yang )?(?:diberikan|tersedia|disediakan)))",
        r"\btranskrip\b.{0,35}(?:tidak (?:diberikan|tersedia|disediakan|disertakan)|kosong)",
    ),
    "mt": (
        r"\bma (?:ngħatat|ġietx ipprovduta|hemmx).{0,20}traskrizzjoni",
        r"\btraskrizzjoni\b.{0,35}(?:ma (?:ngħatatx|ġietx ipprovduta)|mhix disponibbli|hija (?:vojta|nieqsa))",
    ),
    "fa": (
        r"^\W*(?:متنی?|رونوشتی?)(?: پیاده\S*)? ارائه نشد",
        r"(?:متن|رونوشت|محتوای) (?:جلسه|مکالمه|تماس|گفتگو|گفت‌وگو|صدا).{0,20}(?:ارائه نشد|موجود نیست|در دسترس نیست|وجود ندارد|خالی است)",
        r"\bهیچ (?:رونوشت|متنی? (?=ارائه|موجود)|(?:متن|محتوا)ی?ی? (?:از |برای )?(?:جلسه|مکالمه|تماس|گفتگو|گفت‌وگو|صدا)).{0,30}(?:ارائه نشد|موجود نیست|در دسترس نیست|وجود ندارد)",
    ),
    "pl": (
        r"\bnie (?:dostarczono|podano|udostępniono|przekazano|załączono).{0,20}transkryp",
        rf"\bbrak transkrypcji(?:{_END}| (?:spotkania|nagrania|rozmowy|rozmów))",
        r"\btranskryp\w*.{0,35}(?:nie (?:został[ay]? (?:dostarczon|udostępnion|przekazan)|jest dostępn)|jest pust)",
    ),
    "ro": _denials(
        r"transcrier", r"a (?:întâlnirii|ședinței|înregistrării|conversației|apelului)|(?:întâlnirii|ședinței|înregistrării|conversației|apelului)",
        r"transcript",
        r"nu (?:a fost|s-a) (?:furnizat|oferit|primit|inclus)\w*",
        r"nu (?:a fost (?:furnizat|oferit|inclus)|este disponibil)|lipsește|este goală",
    ),
    "ru": (
        *_denials(
            r"расшифровк", r"встречи|совещания|записи|разговора|беседы|звонка|аудио\w*",
            r"стенограмм|транскрип",
            r"не (?:был[аои]? )?предоставлен\w*",
            r"не (?:был[аои]? )?(?:предоставлен|приложен|доступн)|отсутству|пуст(?:а|ая)?\b",
        ),
        rf"\bнет (?:расшифровки|стенограммы|транскрипта)(?:{_END}| (?:встречи|совещания|записи|разговора|беседы|звонка))",
    ),
    "sk": _denials(
        r"prepis", r"stretnutia|porady|schôdze|nahrávky|rozhovoru|hovoru",
        r"transkript",
        r"nebol[ao]? (?:poskytnut|k dispozícii|dodan|priložen)\w*",
        r"nebol (?:poskytnut|k dispozícii|dodan|priložen)|nie je k dispozícii|chýba|je prázdny",
    ),
    "sl": _denials(
        r"prepis", r"sestanka|posnetka|pogovora|klica",
        r"transkript",
        r"ni (?:bil )?(?:predložen|posredovan|priložen)\w*",
        r"ni (?:bil )?(?:predložen|posredovan|priložen|na voljo)|manjka|je prazen",
    ),
    "sv": (
        *_denials(
            r"utskrift", r"(?:av|från) (?:mötet|samtalet|inspelningen)",
            r"transkri",
            r"inte (?:lämnats|bifogats|tillhandahållits)",
            r"(?:har )?(?:inte (?:lämnats|tillhandahållits|bifogats)|är inte tillgänglig|saknas|är tom)",
        ),
        r"\bingen (?:utskrift (?:av|från) (?:mötet|samtalet|inspelningen)|transkri\w*).{0,50}(?:lämnats|tillhandahållits|bifogats|angetts|finns)",
    ),
    "th": (
        r"ไม่(?:มี|ได้)(?:การ)?(?:ให้|แนบ|ส่ง)?(?:บทถอดเสียง|เนื้อหาการประชุม)",
        r"(?:บทถอดเสียง|เนื้อหาการประชุม).{0,20}(?:ไม่(?:ได้ให้|พร้อมใช้งาน|มีอยู่)|ว่างเปล่า|ขาดหายไป)",
    ),
    "tr": (
        r"\b(?:transkript|(?:toplantı|görüşme|kayıt|kaydı)(?:nın|nin|n)? (?:metni|dökümü))\w*.{0,35}(?:sağlanma|verilme|sunulma|bulunm(?:uyor|adı)|mevcut değil|boş\b)",
    ),
    "uk": (
        *_denials(
            r"розшифровк", r"зустрічі|наради|запису|розмови|дзвінка|аудіо\w*",
            r"стенограм|транскрип",
            r"не (?:бул[аои]? )?надан\w*",
            r"не (?:бул[аои]? )?(?:надан|додан|доступн)|відсутн|порожн",
        ),
        rf"\bнемає (?:розшифровки|стенограми|транскрипту)(?:{_END}| (?:зустрічі|наради|запису|розмови|дзвінка))",
    ),
    "vi": (
        rf"\bkhông có (?:bản ghi|bản chép lời){_END}",
        r"\bkhông có (?:bản ghi|bản chép lời|nội dung)(?: của)? (?:cuộc họp|cuộc gọi|cuộc trò chuyện|âm thanh)",
        r"\bkhông có (?:bản ghi|bản chép lời|nội dung) nào (?:được cung cấp|có sẵn)",
        r"\b(?:bản chép lời|(?:bản ghi|nội dung) (?:cuộc họp|cuộc gọi|cuộc trò chuyện|âm thanh)).{0,35}(?:không (?:được cung cấp|có sẵn)|bị thiếu|trống\b)",
    ),
}

_DENIAL_RES = [
    re.compile("|".join(f"(?:{pattern})" for pattern in patterns), re.IGNORECASE)
    for patterns in DENIAL_PATTERNS.values()
]

# How a refusal in English goes on after the next sentence. It counts only beside a denial.
_REFUSAL_GOES_ON_RE = re.compile(
    r"\bplease (?:provide|share|upload|paste|supply|send)\b.{0,40}\b(?:transcript|recording|audio|content|text)\b|"
    r"\b(?:cannot|can['’]t|could not|unable to|(?:not |im)possible to)\b.{0,40}\bsummar|"
    r"\bsummary (?:cannot|can['’]t|could not)\b|\bunable to generate\b",
    re.IGNORECASE,
)

# Thai puts a space between sentences and no full stop.
_SENTENCE_END_RE = re.compile(r"(?<=[.!?؟।])\s+|(?<=[。！？])|(?<=[\u0e00-\u0e7f])\s+|\n+")


def _letters(text: str) -> int:
    return sum(map(str.isalpha, text))


def _denials_in(sentences: List[str]) -> List[bool]:
    return [any(pattern.search(sentence) for pattern in _DENIAL_RES) for sentence in sentences]


def mentions_missing_transcript(prose: str) -> bool:
    """Does one sentence say, in any of these languages, that there is no transcript?

    It can be a refusal or a point of a good summary, so it is a reason to ask again, not to refuse.
    """
    return any(_denials_in(_SENTENCE_END_RE.split(prose)))


def denies_transcript(prose: str) -> bool:
    """Does this summary say, in any of these languages, that there is no transcript, and little else?

    `prose` is all text of a summary, or of the summary of one part. The sentences that deny the
    transcript must be at least half of it, each with the sentence after it: that one asks for the
    transcript or says that no summary is possible, in words that differ in every language.
    Every language is tried: a model that ignores the transcript may ignore the language too,
    and a summary in another language than the requested one is kept with a mark.
    """
    sentences = [sentence for sentence in _SENTENCE_END_RE.split(prose) if _letters(sentence)]
    denials = _denials_in(sentences)
    if not any(denials):
        return False
    refusal = sum(
        _letters(sentence) for number, sentence in enumerate(sentences)
        if denials[number] or (number and denials[number - 1]) or _REFUSAL_GOES_ON_RE.search(sentence)
    )
    return 2 * refusal >= _letters(prose)
