import pytest

from backend.common.word_key import word_key


@pytest.mark.parametrize('one, other', [
    ('Hello,', 'hello'), ('"5."', '5'), ('(5)', '5,'), ('5!', '5'), ('...5', '5'), ('5-', '5'), ('1.5.', '1.5'),
    ('\u22125', '-5'), ('\u20135', '-5'), ('\uff0d5', '-5'), ('"-5,"', '-5'), ('-$5', '$-5'), ('1914\u20131918', '1914-1918'),
    ('COVID-19', 'covid19'), ('well-known', 'wellknown'), ("don't", 'dont'), ('-yes', 'yes'),
    ('\uff0c\uff15', '\uff15'),
])
def test_punctuation_and_case_make_no_other_word(one, other):
    assert word_key(one) == word_key(other) != ''


@pytest.mark.parametrize('one, other', [
    ('1.5', '15'), ('1,5', '15'), ('1,500', '1.500'), ('1,500', '1500'), ("1'500", '1500'), ('-5', '5'), ('\u22125', '5'),
    ('\uff0d5', '5'), ('+5', '-5'), ('\u00b15', '5'), ('-$5', '$5'), ('.5', '5'), ('-.5', '-5'), ('5:30', '530'), ('10-5', '105'),
    ('1/2', '12'), ('\u066b\u0665', '\u0665'), ('\uff0e\uff15', '\uff15'), ('\uff0d\uff0e\uff15', '\uff0d\uff15'),
])
def test_other_numbers_are_other_words(one, other):
    assert word_key(one) != word_key(other)


def test_punctuation_alone_is_no_word():
    assert [word_key(text) for text in ('', '...', '-', '\u2013', '?!')] == [''] * 5
