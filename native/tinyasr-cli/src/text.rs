//! How the words of the library become written text.

#[derive(Clone, Debug, PartialEq)]
pub struct Word {
    pub text: String,
    /// Seconds from the start of the recording.
    pub start: f64,
    pub end: f64,
    /// Written without a space before it.
    pub joined: bool,
}

/// Marks that end a sentence in other scripts than the Latin one.
const OWN_ENDS: [char; 10] = ['。', '｡', '？', '！', '।', '။', '។', '።', '։', '۔'];

/// Repairs how the words are written together.
pub fn tidy(words: &mut [Word]) {
    let mut after_unspaced = false;
    for (index, word) in words.iter_mut().enumerate() {
        // The library does not know the end marks of every language and adds its own: "です。."
        let text = word.text.trim_end_matches('.');
        if text.ends_with(OWN_ENDS) {
            word.text.truncate(text.len());
        }
        // Chinese and Japanese have no space, also not between two sentences or beside a foreign word.
        word.joined = index > 0 && (word.joined || after_unspaced || word.text.starts_with(is_unspaced));
        after_unspaced = word.text.ends_with(is_unspaced);
    }
}

fn is_unspaced(c: char) -> bool {
    matches!(u32::from(c), 0x3000..=0x30FF | 0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xF900..=0xFAFF | 0xFF00..=0xFFEF | 0x20000..=0x3FFFF)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tidied(texts: &[(&str, bool)]) -> String {
        let mut words: Vec<Word> = texts
            .iter()
            .map(|&(text, joined)| Word {
                text: text.to_string(),
                start: 0.0,
                end: 0.3,
                joined,
            })
            .collect();
        tidy(&mut words);
        words
            .iter()
            .map(|w| format!("{}{}", if w.joined { "" } else { " " }, w.text))
            .collect()
    }

    #[test]
    fn words_are_written_together_as_the_language_does() {
        assert_eq!(
            tidied(&[
                ("出てくるでしょう。.", false),
                ("また", false),
                ("PH", false),
                ("です。...", false)
            ]),
            " 出てくるでしょう。またPHです。"
        );
        assert_eq!(tidied(&[("这", true), ("是。", true), ("钙", false)]), " 这是。钙");
        assert_eq!(
            tidied(&[("염", false), ("소", true), ("사", false), ("육.", true)]),
            " 염소 사육."
        );
        assert_eq!(tidied(&[("ရှုတ်ချထားသည်။.", false), ("သေချာ", false)]), " ရှုတ်ချထားသည်။ သေချာ");
        assert_eq!(
            tidied(&[("Well...", false), ("yes.", false), ("है.", false)]),
            " Well... yes. है."
        );
    }
}
