"""Narrow, deterministic absence-of-transcript guards for the summary languages.

These match clear denials, not affirmative mentions of a supplied transcript.
They supplement the established English guard; they are not a general factual
grounding detector or an exhaustive list of every possible denial paraphrase.
"""
import re

DENIAL_PATTERNS = {
    "es": (
        r"\bno se (?:ha )?(?:proporcion[oó]|facilit[oó]|incluy[oó])(?: ninguna| una| la)? (?:transcripci[oó]n|contenido)",
        r"\b(?:transcripci[oó]n|contenido).{0,35}(?:no (?:fue|est[aá]|se ha) (?:proporcionad|disponible)|(?:est[aá]|es) (?:ausente|vac[ií]))",
    ),
    "fr": (
        r"\baucun(?:e)? (?:transcription|contenu).{0,50}(?:fourni|disponible|pr[eé]sent)",
        r"\b(?:transcription|contenu).{0,35}(?:n['’](?:a|est).{0,20}(?:fourni|disponible)|(?:est|[ée]tait) (?:absent|vide))",
    ),
    "de": (
        r"\bkein(?:e|en)? (?:transkript|besprechungsinhalt|sitzungsinhalt).{0,50}(?:bereitgestellt|vorhanden|verf[uü]gbar)",
        r"\b(?:transkript|besprechungsinhalt).{0,35}(?:nicht (?:bereitgestellt|vorhanden|verf[uü]gbar)|(?:ist|war) (?:leer|nicht vorhanden))",
    ),
    "zh": (
        r"(?:未|没有|沒有)(?:提供|包含).{0,12}(?:转录|轉錄|记录|記錄|会议内容|會議內容)",
        r"(?:缺少|缺乏).{0,12}(?:会议|會議)(?:记录|記錄|内容|內容|转录|轉錄)",
        r"(?:会议|會議)(?:记录|記錄|内容|內容|转录|轉錄).{0,12}(?:缺失|为空|為空|不存在)",
    ),
    "ja": (
        r"(?:文字起こし|会議(?:の)?内容|議事録).{0,20}(?:提供されてい(?:ない|ません)|ありません|含まれていない|見つか(?:らない|りません))",
    ),
    "it": (
        r"\bnon [eè] stat[ao] (?:fornita|fornito|inclusa|incluso).{0,20}(?:trascrizione|contenuto)",
        r"\b(?:trascrizione|contenuto).{0,35}(?:non [eè] (?:stat[ao] )?(?:fornit|disponibile)|[eè] (?:assente|vuot))",
    ),
    "pa": (
        r"(?:ਪ੍ਰਤੀਲਿਪੀ|ਮੀਟਿੰਗ ਦੀ ਸਮੱਗਰੀ).{0,30}(?:ਪ੍ਰਦਾਨ ਨਹੀਂ|ਉਪਲਬਧ ਨਹੀਂ|ਮੌਜੂਦ ਨਹੀਂ|ਗਾਇਬ|ਖਾਲੀ)",
        r"(?:نقل|میٹنگ دا متن|میٹنگ دی گل بات).{0,30}(?:فراہم نہیں|موجود نہیں|خالی)",
    ),
    "hi": (
        r"(?:प्रतिलेख|प्रतिलिपि|बैठक की सामग्री).{0,30}(?:प्रदान नहीं|उपलब्ध नहीं|मौजूद नहीं|गायब|अनुपस्थित|खाली)",
    ),
    "ko": (
        r"(?:녹취록|회의 내용|회의록).{0,20}(?:제공되지|없(?:습니다|어)|누락)",
    ),
    "pt": (
        r"\bn[aã]o foi (?:fornecid[ao]|inclu[ií]d[ao]).{0,20}(?:transcri[cç][aã]o|conte[uú]do)",
        r"\b(?:transcri[cç][aã]o|conte[uú]do).{0,35}(?:n[aã]o (?:foi|est[aá]) (?:fornecid|dispon[ií]vel)|(?:est[aá]|[eé]) (?:ausente|vazi))",
    ),
    "ar": (
        r"\b(?:لم (?:يتم|يتوفر|يُقدَّم|يقدم)|لا (?:يوجد|يتوفر)).{0,20}\b(?:نص|تفريغ|محتوى)\b",
        r"\b(?:نص|تفريغ|محتوى) (?:الاجتماع|التسجيل|المحادثة|المكالمة).{0,20}(?:غير (?:متوفر|متاح|موجود)|مفقود|فارغ)",
    ),
    "bg": (
        r"\bне (?:е|беше) (?:предоставен|наличен|приложен)\w*.{0,20}(?:препис|транскрип|стенограм)",
        r"\b(?:препис|транскрип|стенограм)\w*.{0,35}(?:не (?:е|беше) (?:предоставен|наличен|приложен)|липсва|е праз)",
    ),
    "yue": (
        r"(?:未有|冇|無|沒有)(?:提供|包含).{0,12}(?:轉錄|記錄|會議內容|文字稿)",
        r"(?:會議記錄|會議內容|文字稿|轉錄).{0,12}(?:缺失|係空|不存在|未有提供|冇提供)",
    ),
    "hr": (
        r"\bnije (?:dostavljen|dostupan|priložen)\w*.{0,20}(?:prijepis|transkript)",
        r"\b(?:prijepis|transkript)\w*.{0,35}(?:nije (?:dostavljen|dostupan|priložen)|nedostaje|je prazan)",
    ),
    "cs": (
        r"\bnebyl[ao]? (?:poskytnut|k dispozici|dodán|přiložen)\w*.{0,20}přepis",
        r"\bpřepis\w*.{0,35}(?:nebyl (?:poskytnut|k dispozici|dodán|přiložen)|není k dispozici|chybí|je prázdný)",
    ),
    "da": (
        r"\bikke (?:angivet|leveret|givet|vedlagt|modtaget).{0,20}(?:udskrift|transskri)",
        r"\bingen (?:udskrift|transskri)",
        r"\b(?:udskrift|transskri)\w*.{0,35}(?:er ikke (?:angivet|leveret|tilgængelig|vedlagt)|mangler|er tom)",
    ),
    "nl": (
        r"\bgeen (?:transcript|transcriptie|vergaderinhoud)\b.{0,50}(?:verstrekt|beschikbaar|aanwezig|gegeven|aangeleverd)",
        r"\b(?:transcript|transcriptie)\b.{0,35}(?:niet (?:verstrekt|beschikbaar|aanwezig)|ontbreekt|is leeg)",
    ),
    "et": (
        r"\b(?:üleskirjutus|transkript)\w*.{0,35}(?:ei (?:esitatud|edastatud|ole (?:esitatud|saadaval))|puudub|on tühi)",
    ),
    "fil": (
        r"\bwalang (?:ibinigay|naibigay|available|nakuha).{0,20}(?:transcript|transkrip)",
        r"\bwalang (?:transcript|transkrip)",
        r"\b(?:transcript|transkrip)\w*.{0,35}(?:hindi (?:ibinigay|naibigay|available)|walang laman|nawawala)",
    ),
    "fi": (
        r"\b(?:litteroin|transkript)\w*.{0,35}(?:ei (?:toimitettu|annettu|ole (?:toimitettu|annettu|saatavilla))|puuttuu|on tyhjä)",
    ),
    "el": (
        r"\bδεν (?:δόθηκε|παρασχέθηκε|υπάρχει|είναι διαθέσιμη).{0,20}(?:απομαγνητοφώνηση|μεταγραφή)",
        r"\b(?:απομαγνητοφώνηση|μεταγραφή).{0,35}(?:δεν (?:δόθηκε|παρασχέθηκε|υπάρχει|είναι διαθέσιμη)|λείπει|είναι κενή)",
    ),
    "hu": (
        r"\bnem (?:áll rendelkezésre|érkezett|adtak meg).{0,30}átirat",
        r"\bátirat\w*.{0,35}(?:nem (?:áll rendelkezésre|érkezett|elérhető)|hiányzik|üres)",
    ),
    "id": (
        r"\btidak ada transkrip\b",
        r"\btranskrip\b.{0,35}(?:tidak (?:diberikan|tersedia|disediakan)|kosong)",
    ),
    "lv": (
        r"\bnav (?:sniegt|pieejam|pievienot)\w*.{0,20}(?:atšifrējum|transkript)",
        r"\b(?:atšifrējum|transkript)\w*.{0,35}(?:nav (?:sniegt|pieejam|pievienot)|trūkst|ir tukš)",
    ),
    "lt": (
        r"\b(?:nepateikt|nebuvo pateikt)\w*.{0,20}(?:stenogram|transkrip)",
        r"\b(?:stenogram|transkrip)\w*.{0,35}(?:nepateikt|neprieinam|nebuvo pateikt|trūksta|yra tušči)",
    ),
    "mk": (
        r"\bне (?:е|беше) (?:доставен|достапен|обезбеден)\w*.{0,20}(?:препис|транскрипт)",
        r"\b(?:препис|транскрипт)\w*.{0,35}(?:не (?:е|беше) (?:доставен|достапен|обезбеден)|недостасува|е празен)",
    ),
    "ms": (
        r"\btiada transkrip\b",
        r"\btranskrip\b.{0,35}(?:tidak (?:diberikan|tersedia|disediakan)|kosong)",
    ),
    "mt": (
        r"\bma (?:ngħatat|ġietx ipprovduta|hemmx).{0,20}traskrizzjoni",
        r"\btraskrizzjoni\b.{0,35}(?:ma (?:ngħatatx|ġietx ipprovduta)|mhix disponibbli|hija (?:vojta|nieqsa))",
    ),
    "fa": (
        r"(?:متن|رونوشت|محتوای) (?:جلسه|مکالمه|تماس|گفتگو|گفت‌وگو|صدا).{0,20}(?:ارائه نشد|موجود نیست|در دسترس نیست|وجود ندارد|خالی است)",
        r"\bهیچ (?:متن|رونوشت|محتوا).{0,30}(?:ارائه نشد|موجود نیست|در دسترس نیست|وجود ندارد)",
    ),
    "pl": (
        r"\bnie (?:dostarczono|podano|udostępniono|przekazano|załączono).{0,20}transkryp",
        r"\bbrak transkryp",
        r"\btranskryp\w*.{0,35}(?:nie (?:został[ay]? (?:dostarczon|udostępnion|przekazan)|jest dostępn)|jest pust)",
    ),
    "ro": (
        r"\bnu (?:a fost|s-a) (?:furnizat|oferit|primit|inclus)\w*.{0,20}transcrier",
        r"\btranscrier\w*.{0,35}(?:nu (?:a fost (?:furnizat|oferit|inclus)|este disponibil)|lipsește|este goală)",
    ),
    "ru": (
        r"\bне (?:был[аои]? )?предоставлен\w*.{0,20}(?:расшифровк|стенограмм|транскрип)",
        r"\b(?:расшифровк|стенограмм|транскрип)\w*.{0,35}(?:не (?:был[аои]? )?(?:предоставлен|приложен|доступн)|отсутству|пуст(?:а|ая)?\b)",
    ),
    "sk": (
        r"\bnebol[ao]? (?:poskytnut|k dispozícii|dodan|priložen)\w*.{0,20}prepis",
        r"\bprepis\w*.{0,35}(?:nebol (?:poskytnut|k dispozícii|dodan|priložen)|nie je k dispozícii|chýba|je prázdny)",
    ),
    "sl": (
        r"\bni (?:bil )?(?:predložen|posredovan|priložen)\w*.{0,20}prepis",
        r"\bprepis\w*.{0,35}(?:ni (?:bil )?(?:predložen|posredovan|priložen|na voljo)|manjka|je prazen)",
    ),
    "sv": (
        r"\bingen (?:utskrift|transkri)\w*.{0,50}(?:lämnats|tillhandahållits|bifogats|angetts|finns)",
        r"\b(?:utskrift|transkri)\w*.{0,35}(?:inte (?:lämnats|tillhandahållits|bifogats|tillgänglig)|saknas|är tom)",
    ),
    "th": (
        r"ไม่(?:มี|ได้)(?:การ)?(?:ให้|แนบ|ส่ง)?(?:บทถอดเสียง|เนื้อหาการประชุม)",
        r"(?:บทถอดเสียง|เนื้อหาการประชุม).{0,20}(?:ไม่(?:ได้ให้|พร้อมใช้งาน|มีอยู่)|ว่างเปล่า|ขาดหายไป)",
    ),
    "tr": (
        r"\b(?:döküm|transkript|(?:toplantı|konuşma|görüşme)(?:nın|nin)? metni)\w*.{0,35}(?:sağlanma|verilme|sunulma|bulunm(?:uyor|adı)|mevcut değil|boş\b)",
    ),
    "uk": (
        r"\bне (?:бул[аои]? )?надан\w*.{0,20}(?:розшифровк|стенограм|транскрип)",
        r"\b(?:розшифровк|стенограм|транскрип)\w*.{0,35}(?:не (?:бул[аои]? )?(?:надан|додан|доступн)|відсутн|порожн)",
    ),
    "vi": (
        r"\bkhông có (?:bản ghi|bản chép lời|nội dung) (?:cuộc họp|cuộc gọi|âm thanh|nào)",
        r"\b(?:bản ghi|bản chép lời|nội dung cuộc họp)\b.{0,35}(?:không (?:được cung cấp|có sẵn)|bị thiếu|trống\b)",
    ),
}

_DENIAL_RES = [
    re.compile("|".join(f"(?:{pattern})" for pattern in patterns), re.IGNORECASE)
    for patterns in DENIAL_PATTERNS.values()
]


def denies_transcript(text: str) -> bool:
    """Does this text say, in any of these languages, that there is no transcript?

    Every language is tried: a model that ignores the transcript may ignore the language too,
    and a summary in another language than the requested one is kept with a mark.
    """
    return any(pattern.search(text) for pattern in _DENIAL_RES)
