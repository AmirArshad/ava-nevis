"""The detector that reads the language of finished text (backend/common/text_language.py)."""
import json
import time
from pathlib import Path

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
    ('Rome in May', 'en'),
    ('Ich wohne in Berlin', 'de'),
    ('Abito in Italia con Marco', 'it'),
    ('What did she say about the price?', 'en'),
    ('Can you tell me who said that?', 'en'),
])
def test_a_word_that_languages_share_decides_nothing_alone(text, expected):
    assert detect_text_language(text) == expected


@pytest.mark.parametrize('text, expected', [
    # Short recordings that came out as Latvian or Filipino, because "no" and "may" stood only in those lists.
    ('Hello hello, test test, one two three. No, no. Okay.', None),
    ('Launch is May fifth. Review, May twelfth. Budget, May nineteenth. Okay.', 'en'),
    ('No, no. Vale. No sé. Venga, hasta luego. No, gracias.', None),
    ('Buongiorno Marco. No, no. Grazie.', None),
    ('No, no, that was Bob. No. Okay, no, Tuesday. No, maybe Friday. Right, no, I said no. Yes. Okay. '
     'Great, thanks, no, no worries, bye. Call Anna later, no rush, maybe Wednesday, okay, bye bye now.', 'en'),
    # The same with other words: Dutch "de", Portuguese "as", French "plus", Czech "den", Estonian "on".
    ('De Marco. De Roma. Hasta luego, gracias.', None),
    ('As planned, Marketing. As usual, Bob. Okay, thanks.', None),
    ('Sales plus Marketing plus Finance. Okay, thanks.', None),
    ('Den Marco, den Paul. Alles klar, danke.', None),
    ('Come on, come on. On Monday, Bob.', 'en'),
    # And in Cyrillic: "do" was only Ukrainian here, and "da" only Bulgarian and Macedonian.
    ('Хорошо, спасибо, до свидания.', None),
    ('Да, да. Спасибо, да.', None),
])
def test_one_common_word_never_names_a_language(text, expected):
    assert detect_text_language(text) == expected


def test_no_single_word_carries_the_answer_however_often_it_is_said():
    # Two Polish words, but only the repeated one puts Polish ahead of English.
    assert detect_text_language('Jak, jak, jak, to the car, it was not here') != 'pl'
    # One word and a name with the letters of the language are not enough. One word and such a letter in a plain word are.
    assert detect_text_language('Jak Łukasz Wałęsa') is None
    assert detect_text_language('Jak długo potrwa spotkanie') == 'pl'


def test_one_word_is_enough_among_a_few_languages_that_the_caller_names():
    text = 'Marta manda il preventivo lunedì'
    assert detect_text_language(text, candidates={'en', 'it'}) == 'it'
    assert detect_text_language(text) is None
    assert detect_text_language(text, candidates=DETECTABLE_LANGUAGES) is None


RECORDINGS = json.loads(
    (Path(__file__).parents[1] / 'manual/chat-search-language-fixtures.json').read_text(encoding='utf-8')
)['recordings']


@pytest.mark.parametrize('recording', RECORDINGS, ids=lambda recording: recording['id'])
def test_a_made_up_recording_is_recognized_and_no_part_of_it_is_taken_for_another_language(recording):
    turns = recording['turns']
    assert detect_text_language('\n'.join(turns)) == recording['language']
    assert {detect_text_language(turn) for turn in turns} <= {recording['language'], None}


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


# Short everyday lines full of words that English has too ("no", "on", "me", "to", "per").
SHARED_WORDS = [
    ('pl', 'Halo, halo. To test. No dobra. Do zobaczenia.'),
    ('pl', 'Marek ma ofertę. On to wyśle do Anny. No to do jutra.'),
    ('it', 'Come no. Per me ok. Ci sentiamo domani.'),
    ('es', 'No, a me no. Come algo. Hasta luego.'),
    ('fr', 'On y va. Plus tard. On me rappelle. Salut.'),
    ('fi', 'No niin, on aika lähteä. Me mennään nyt.'),
    ('pl', 'Cześć, tu Ola. No to do kiedy masz czas? On pyta.'),
    ('pl', 'Dobra, no to pa. My już kończymy.'),
    ('pl', 'Ewa, on nie może. We czwartek? No okej.'),
    ('cs', 'No nazdar. Ten kluč má on. Tak zatím.'),
    ('cs', 'Halo, test, test. On by přišel v sobotu.'),
    ('sk', 'No servus. On príde by som povedal o ôsmej.'),
    ('hr', 'No, gdje si? On me čeka vani.'),
    ('sl', 'No, zdravo. On me ne sliši. Greva domov.'),
    ('es', 'Hola, ¿me oyes? No, he perdido la llave.'),
    ('es', 'Me llamo Ana. He comido ya. No importa.'),
    ('es', 'Pepe no come carne. Me lo dijo ayer.'),
    ('pt', 'Alô, me ouve? Ela come pouco. No sábado eu volto.'),
    ('pt', 'Me passa o sal. Se for chuva, no carro.'),
    ('it', 'Pronto? Non so. Come stai? Me lo dici dopo.'),
    ('it', "Per ora no. Do un'occhiata e torno. So tutto."),
    ('it', 'A me piace. Come mai no? Dai, a dopo.'),
    ('fr', 'Allô ? On me dit non. Or il pleut. Plus rien.'),
    ('fr', 'Me revoilà. On mange. Plus de pain, merci.'),
    ('fi', 'No moi. Me ollaan kotona. He on töissä.'),
    ('fi', 'No joo, on se hyvä. Me odotetaan täällä.'),
    ('et', 'No tere. Me tuleme homme. Ta on tööl, all.'),
    ('nl', 'Hoi, met Jan. We komen later, want de bus was vol.'),
    ('nl', 'Per dag plus btw. Men zegt zoveel. We kijken wel.'),
    ('sv', 'Hej, kom in. Per ringer sen. Be henne vänta.'),
    ('sv', 'Tio kronor per kilo plus moms. Alla? All mjölk är slut.'),
    ('da', 'Hej, det er Per. To minutter. By eller strand?'),
    ('da', 'Per har to børn. Vi tager til by i dag, plus hunden.'),
    ('de', 'Hallo, hier Per. Was will er denn? So ein Mist.'),
    ('de', 'Zehn Euro per Stück plus Versand. Was noch? So.'),
    ('ro', 'Alo? El are mașina. Zece lei per bucată plus taxă.'),
    ('ro', 'Or fi acasă. Are balta pește. Care vine?'),
    ('tr', "Alo? On lira. Ali'nin not defteri. Bir an bekle."),
    ('hu', 'No, szia. Be van zárva. Ez az ára is.'),
    ('hu', 'No de hát gyere be. Kávé is van.'),
    ('fil', 'Hello po. So saan tayo, no? May ulan at hangin.'),
    ('lt', 'Labas. Ten nieko nėra. Be cukraus. Per anksti.'),
    ('lv', 'Čau. To gan nezināju. No Rīgas braucu.'),
    ('vi', 'A lô. Do trời mưa. To quá. So ra thì rẻ.'),
    ('id', 'Halo. Sepuluh ribu per kilo. Jadi per orang berapa?'),
    ('pl', 'No to co, my idziemy. On też by chciał.'),
    ('pl', 'We wtorek my to zrobimy. No dobra, pa.'),
    ('pl', 'No cześć. On by to do nas przywiózł.'),
    ('pl', 'To my, no hej. We środę plus minus.'),
    ('cs', 'No jo, ten to ví. My bychom by to chtěli.'),
    ('cs', 'No tak to on by musel. Ten plus ten.'),
    ('cs', 'Halo, no, on to má. Ahoj.'),
    ('sk', 'No dobre, on by to spravil. My to vieme.'),
    ('sk', 'No, ten to vie. On by do mesta išiel.'),
    ('hr', 'No dobro, on me zvao. To je more posla.'),
    ('hr', 'On me zna. No, do sutra.'),
    ('sl', 'No, on me kliče. To ne more biti.'),
    ('sl', 'No ja, me zebe. On more domov.'),
    ('es', 'Ya me voy. He visto a Marta. No me come el tiempo.'),
    ('es', 'No me llames. He quedado. Come tú.'),
    ('es', 'Me da igual. No he ido. Come bien.'),
    ('pt', 'Ele me disse no carro. Come devagar.'),
    ('pt', 'Me liga no domingo. As chaves, me dá.'),
    ('pt', 'Ela come no trabalho. Me espera.'),
    ('it', 'Non lo so. Te lo do io. Per me va bene.'),
    ('it', 'Io lo so, me lo ha detto. In all, come sempre.'),
    ('it', 'So che no. Do una mano in ufficio.'),
    ('fr', 'Me voilà. On arrive. Plus vite, or on perd.'),
    ('fr', 'On me dit plus. As tu fini ?'),
    ('fi', 'No joo, me tullaan. He on jo siellä.'),
    ('fi', 'He on kotona. No, me mennään. Moikka.'),
    ('fi', 'No on tämä hyvä plus halpa. Me ostetaan.'),
    ('et', 'No me lähme. On all korrusel. See on hea.'),
    ('et', 'No kuule, me on siin. Need on all.'),
    ('nl', 'Dat was het. We gaan, want het is laat.'),
    ('nl', 'Ja, we gaan. Per trein, want men wacht.'),
    ('nl', 'Was me dat wat. Ten eerste, we wachten.'),
    ('nl', 'Nou, we zien wel. Doe me een plezier, want ik was laat.'),
    ('sv', 'Kom in. Per ska be om all hjälp.'),
    ('sv', 'Be Per komma in. All mat är slut plus kaffe.'),
    ('da', 'To kaffe, tak. Per er i by. Plus to vand.'),
    ('da', 'Vi ses i by. Per tager to med.'),
    ('de', 'So, das will Per. Also plus eins an mich.'),
    ('de', 'Will er so? Per Mail, plus Anruf.'),
    ('de', 'Was will man. So, bis dann, per Du.'),
    ('ro', 'Are timp. Or veni ei. Plus că per total e bine.'),
    ('ro', 'Ea are treabă. Per persoană plus taxe, care or fi.'),
    ('tr', 'On kişi. Bir not aldım. Şu an gelirim.'),
    ('tr', 'Şu an not yok. On dakika.'),
    ('hu', 'No, be kell menni. Ez is jó. Szia.'),
    ('hu', 'No, gyere be. Az is ott van.'),
    ('fil', 'So, ano, no? May tao. At ako.'),
    ('fil', 'So punta tayo, no? May oras pa at pagkain.'),
    ('lt', 'Be to, ten jo nebuvo. Per daug.'),
    ('lt', 'Dėl to ten buvo. Be manęs.'),
    ('lv', 'No rīta to darīsim. To es zinu. No mājām.'),
    ('vi', 'Do anh ấy to quá. So với hôm qua.'),
    ('id', 'Per hari berapa? Plus ongkir per kilo.'),
    ('ms', 'Per bulan berapa? Plus caj per hari.'),
]
SHORT_ENGLISH = [
    'No, no. I may come by at ten. See you.',
    'So, on Monday, more or less. Per my email.',
    'Do we need more? No, not on Friday.',
    'Come on, be careful. See me at ten.',
    'Yes, we can do that by Monday.',
    'Hello, this is a short test. Okay, thanks.',
    'So no plans. Me and my men are out.',
    'No, we want more. He was in all day.',
    'Hi, we are here. Is he in? Yes.',
    'May I see it? No, not now. Maybe by ten.',
    'On my way. Be there by ten.',
    'We will do it. So be it.',
    'I want to come in. No, we are not on.',
    'He has a car. Are you in or out?',
    'Plus, we need care for all.',
]


@pytest.mark.parametrize('language,text', SHARED_WORDS)
def test_a_short_text_is_not_english_because_of_words_that_languages_share(language, text):
    # No answer is fine: then the language that somebody chose counts.
    assert detect_text_language(text, hint=language) in (language, None)
    assert detect_text_language(text) != 'en'


@pytest.mark.parametrize('hint', ['bg', 'pl', 'it', None])
@pytest.mark.parametrize('text', SHORT_ENGLISH)
def test_a_short_english_text_is_still_english_whatever_language_was_chosen(text, hint):
    assert detect_text_language(text, hint=hint) == 'en'


def test_a_close_pair_never_wins_over_the_choice_because_a_third_language_is_as_near():
    # Croatian and Czech have as many words here, and Slovenian one more.
    assert detect_text_language('No, gdje si? On me čeka vani.', hint='hr') in ('hr', None)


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
