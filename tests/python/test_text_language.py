"""The detector that reads the language of finished text (backend/common/text_language.py)."""
import time

import pytest

from common.text_language import DETECTABLE_LANGUAGES, detect_text_language

# One clear made-up sentence about a project budget in every language the detector knows.
SENTENCES = {
    'ar': 'سوف نتحدث اليوم عن ميزانية المشروع والسعر ثابت في هذا العقد.',
    'bg': 'Ние ще обсъдим този въпрос и ще подготвим доклада за екипа.',
    'cs': 'Dobrý den, dnes ráno budeme mluvit o rozpočtu, který je pevný.',
    'da': 'Vi skal tale om projektets budget i dag, og prisen er ikke fast.',
    'de': 'Wir müssen das Projekt für die nächste Woche besprechen.',
    'el': 'Θα συζητήσουμε αυτό το θέμα στην επόμενη συνάντηση.',
    'en': 'The team will review the notes and confirm with you.',
    'es': 'Los datos están listos para la reunión con el equipo.',
    'et': 'Täna räägime projekti eelarvest ja hind on juba kindel, see ei muutu.',
    'fa': 'ما امروز درباره بودجه پروژه صحبت می‌کنیم و قیمت ثابت است.',
    'fi': 'Tämä päivä on hyvä ja puhumme tänään projektin budjetista.',
    'fil': 'Ngayon ay pag-uusapan natin ang badyet ng proyekto at hindi na magbabago ang presyo.',
    'fr': 'Nous allons revoir les notes avec vous dans cette réunion.',
    'hi': 'आज हम परियोजना के बजट के बारे में बात करेंगे।',
    'hr': 'Danas ćemo razgovarati o proračunu koji je također vrlo važan, ali nije konačan.',
    'hu': 'Kérem beszéljünk a következő lépésről, mert nagyon fontos.',
    'id': 'Hari ini kami akan membahas anggaran proyek karena harga sudah tetap dan tidak bisa diubah.',
    'it': 'Il prezzo è fisso e non possiamo cambiarlo per questo progetto.',
    'ja': '今日はプロジェクトの予算について話します。価格は固定です。',
    'ko': '오늘은 프로젝트 예산에 대해 이야기하겠습니다.',
    'lt': 'Šiandien kalbėsime apie projekto biudžetą, kuris yra labai svarbus, bet tai dar ne viskas.',
    'lv': 'Šodien mēs runāsim par projekta budžetu, kas ir ļoti svarīgs, bet tas vēl nav viss.',
    'mk': 'Ние ќе разговараме за ова прашање и ќе го подготвиме извештајот.',
    'ms': 'Hari ini kami akan berbincang tentang bajet projek kerana harga sudah tetap dan tidak boleh diubah.',
    'mt': 'Illum se nitkellmu dwar il-baġit li huwa importanti għal dan il-proġett.',
    'nl': 'We praten vandaag over het budget van het project en de prijs is niet vast.',
    'pa': 'ਅੱਜ ਅਸੀਂ ਪ੍ਰੋਜੈਕਟ ਦੇ ਬਜਟ ਬਾਰੇ ਗੱਲ ਕਰਾਂਗੇ।',
    'pl': 'Musimy omówić ten projekt i przygotować wszystko na jutro.',
    'pt': 'É muito bom falar com você hoje sobre o projeto.',
    'ro': 'Astăzi vorbim despre bugetul care este foarte important pentru acest proiect.',
    'ru': 'Мы обсудим этот вопрос на следующей встрече и подготовим отчёт.',
    'sk': 'Dnes budeme hovoriť o rozpočte, ktorý je veľmi dôležitý pre tento projekt.',
    'sl': 'Danes bomo govorili o proračunu, ki je zelo pomemben, vendar ni dokončen.',
    'sv': 'Vi ska prata om projektets budget idag och priset är inte fast.',
    'th': 'วันนี้เราจะคุยเรื่องงบประมาณของโครงการ',
    'tr': 'Bugün proje bütçesi hakkında konuşacağız ve fiyat sabit, değişmeyecek.',
    'uk': 'Ми обговоримо це питання на наступній зустрічі та підготуємо звіт.',
    'vi': 'Hôm nay chúng tôi sẽ nói về ngân sách của dự án và giá là cố định.',
    'yue': '我哋今日傾下個項目嘅預算，價錢係固定嘅，唔可以改。',
    'zh': '我们今天讨论项目的预算，价格是固定的。',
}


def test_every_known_language_has_a_sentence():
    assert set(SENTENCES) == DETECTABLE_LANGUAGES
    assert len(DETECTABLE_LANGUAGES) == 40


@pytest.mark.parametrize('language', sorted(SENTENCES))
def test_a_clear_sentence_names_its_language(language):
    assert detect_text_language(SENTENCES[language]) == language


@pytest.mark.parametrize('text', ['', '   ', 'ok', 'OK, thanks, bye', 'alpha beta', '12345 !!!', '好', 'Anna Petrov Berlin'])
def test_too_little_to_tell_gives_nothing(text):
    assert detect_text_language(text) is None


@pytest.mark.parametrize('text, expected', [
    # "in" is a word of five languages here, so it decides nothing alone.
    ('Is Marco in Rome in May?', 'en'),
    ('Answer in French', None),
    ('Rome in May', None),
    ('Ich wohne in Berlin', 'de'),
    ('Abito in Italia con Marco', 'it'),
    ('What did she say about the price?', 'en'),
    ('Can you tell me who said that?', 'en'),
])
def test_a_word_that_languages_share_decides_nothing_alone(text, expected):
    assert detect_text_language(text) == expected


def test_a_mixed_text_gives_its_main_language():
    italian, english = SENTENCES['it'], SENTENCES['en']
    assert detect_text_language(f'{italian} {italian} {english}') == 'it'
    assert detect_text_language(f'{italian} {english} {english}') == 'en'
    # English product words inside Persian speech do not change the language.
    assert detect_text_language('ما امروز درباره API و deployment صحبت می‌کنیم و قیمت ثابت است') == 'fa'


def test_clear_words_win_over_the_language_somebody_chose():
    assert detect_text_language(SENTENCES['en'], hint='bg') == 'en'
    assert detect_text_language(SENTENCES['da'], hint='sv') == 'da'
    assert detect_text_language(SENTENCES['fa'], hint='ar') == 'fa'


def test_the_chosen_language_decides_a_close_pair_only():
    # Every word here is as much Danish as Swedish.
    unsure = 'Vi kan om det men det har vi'
    assert detect_text_language(unsure) is None
    assert detect_text_language(unsure, hint='sv') == 'sv'
    assert detect_text_language(unsure, hint='da') == 'da'
    # A language outside the pair, or one the detector does not know, decides nothing.
    assert detect_text_language(unsure, hint='en') is None
    assert detect_text_language(unsure, hint='xx') is None
    # Chinese characters without a telling one: Cantonese only when somebody said so.
    plain = '今天天氣很好我想出去走走'
    assert detect_text_language(plain) == 'zh'
    assert detect_text_language(plain, hint='yue') == 'yue'
    assert detect_text_language(plain, hint='ja') == 'zh'


def test_persian_written_with_arabic_letter_forms_is_persian():
    assert detect_text_language('ما امروز درباره بودجه پروژه صحبت مي كنيم و قيمت ثابت است') == 'fa'


def test_candidates_limit_the_answer():
    assert detect_text_language(SENTENCES['tr'], candidates={'en', 'de'}) is None
    assert detect_text_language(SENTENCES['fa'], candidates={'en', 'bg'}) is None
    assert detect_text_language(SENTENCES['mk'], candidates={'bg', 'ru', 'uk'}) != 'mk'
    assert detect_text_language(SENTENCES['ja'], candidates={'zh', 'yue'}) in ('zh', 'yue')
    assert detect_text_language(SENTENCES['en'], candidates={'en', 'de'}) == 'en'


def test_a_long_transcript_is_read_quickly():
    text = ' '.join([SENTENCES['it']] * 20000)
    started = time.perf_counter()
    assert detect_text_language(text) == 'it'
    # About a million letters. Generous, so that a slow machine passes; a per-letter loop does not.
    assert time.perf_counter() - started < 5
