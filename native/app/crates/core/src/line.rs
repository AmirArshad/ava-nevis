//! The line between the window and the helper: one JSON object on each line of standard input and output. The contract
//! is in `docs/development/contracts/ipc.md`, "The helper of the new window"; the other end is `src/helper/messages.js`.
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Value, error::Category, json};

use crate::backend::{Fault, Heard, Question, Tell, WindowEvent};

/// Above the largest answer, the library with all its search texts. A longer line means that something is broken.
pub const MAX_LINE_BYTES: usize = 64 * 1024 * 1024;

const PROTOCOL: u32 = 1;

/// The first message: what the helper must not guess.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Start {
    pub user_data: String,
    pub resources: String,
    pub is_packaged: bool,
    pub version: String,
    pub languages: Vec<String>,
}

/// What the window sends.
#[derive(Debug)]
pub enum ToHelper<'a> {
    Start(&'a Start),
    Call {
        id: u64,
        channel: &'a str,
        args: &'a [Value],
    },
    Window(WindowEvent),
    Answer {
        question: u64,
        answer: Result<Value, Fault>,
    },
}

impl ToHelper<'_> {
    /// The message with the end of its line. None when it is too long to be sent.
    pub fn to_line(&self) -> Option<Vec<u8>> {
        let message = match self {
            Self::Start(start) => {
                let mut start = json!(start);
                start["protocol"] = json!(PROTOCOL);
                json!({ "start": start })
            }
            Self::Call { id, channel, args } => json!({ "id": id, "call": channel, "args": args }),
            Self::Window(event) => json!(event),
            Self::Answer { question, answer } => match answer {
                Ok(value) => json!({ "answer": question, "value": value }),
                Err(fault) => json!({ "answer": question, "error": fault }),
            },
        };
        let mut line = message.to_string().into_bytes();
        line.push(b'\n');
        (line.len() <= MAX_LINE_BYTES).then_some(line)
    }
}

/// What the helper sends.
#[derive(Debug, PartialEq)]
pub enum FromHelper {
    Answer {
        id: u64,
        result: Result<Option<Value>, Fault>,
    },
    Heard(Heard),
}

#[derive(Debug, PartialEq)]
pub enum BadLine {
    /// It is no message at all, and nothing after it can be trusted.
    Broken,
    /// A message that this window does not know. A question of this kind still needs an answer.
    Unknown { question: Option<u64>, why: String },
}

#[derive(Deserialize)]
struct Fields {
    id: Option<u64>,
    #[serde(default, deserialize_with = "there")]
    value: Option<Value>,
    error: Option<Fault>,
    event: Option<String>,
    #[serde(default, deserialize_with = "there")]
    payload: Option<Value>,
    tell: Option<Value>,
    ask: Option<u64>,
    what: Option<Value>,
    details: Option<Value>,
}

/// Serde reads `null` as None, and then it could not be told from a field that is missing.
fn there<'de, D: Deserializer<'de>>(field: D) -> Result<Option<Value>, D::Error> {
    Value::deserialize(field).map(Some)
}

/// Reads one line, without its end. None for an empty one.
pub fn read(line: &[u8]) -> Result<Option<FromHelper>, BadLine> {
    let line = line.trim_ascii();
    match line.first() {
        None => return Ok(None),
        // Serde would take a list for the fields in their order.
        Some(b'{') => {}
        Some(_) => return Err(BadLine::Broken),
    }
    let unknown = |question, why: &dyn ToString| BadLine::Unknown {
        question,
        why: why.to_string(),
    };
    let fields: Fields = match serde_json::from_slice(line) {
        Ok(fields) => fields,
        // Who waits for it has to hear that it came, also when it cannot be read.
        Err(error) if error.classify() == Category::Data => {
            let message: Value = serde_json::from_slice(line).unwrap_or_default();
            return match message["id"].as_u64() {
                Some(id) => Ok(Some(FromHelper::Answer {
                    id,
                    result: Err(Fault::new("The answer of AvaNevis could not be read.")),
                })),
                None => Err(unknown(message["ask"].as_u64(), &error)),
            };
        }
        Err(_) => return Err(BadLine::Broken),
    };
    let heard = if let Some(id) = fields.id {
        let result = match fields.error {
            Some(fault) => Err(fault),
            None => Ok(fields.value),
        };
        return Ok(Some(FromHelper::Answer { id, result }));
    } else if let Some(channel) = fields.event {
        Heard::Event {
            channel,
            payload: fields.payload,
        }
    } else if let Some(tell) = fields.tell {
        let tell = serde_json::from_value::<Tell>(json!({ "tell": tell, "details": fields.details }));
        Heard::Tell(tell.map_err(|error| unknown(None, &error))?)
    } else if let Some(id) = fields.ask {
        let question = serde_json::from_value::<Question>(json!({ "what": fields.what, "details": fields.details }));
        Heard::Ask {
            id,
            question: question.map_err(|error| unknown(Some(id), &error))?,
        }
    } else {
        return Err(unknown(None, &"it has none of the known fields"));
    };
    Ok(Some(FromHelper::Heard(heard)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::backend::{MessageBox, WindowOrder};

    fn answer(line: &str) -> Result<Option<Value>, Fault> {
        match read(line.as_bytes()) {
            Ok(Some(FromHelper::Answer { id: 1, result })) => result,
            other => panic!("{line}: {other:?}"),
        }
    }

    fn heard(line: &str) -> Heard {
        match read(line.as_bytes()) {
            Ok(Some(FromHelper::Heard(heard))) => heard,
            other => panic!("{line}: {other:?}"),
        }
    }

    #[test]
    fn missing_null_empty_and_refused_stay_different() {
        assert_eq!(answer(r#"{"id":1}"#), Ok(None));
        assert_eq!(answer(r#"{"id":1,"value":null}"#), Ok(Some(Value::Null)));
        assert_eq!(answer(r#"{"id":1,"value":""}"#), Ok(Some(json!(""))));
        let fault = |code: Option<&str>| {
            Err(Fault {
                message: "no".into(),
                code: code.map(Into::into),
            })
        };
        assert_eq!(answer(r#"{"id":1,"error":{"message":"no"}}"#), fault(None));
        assert_eq!(
            answer(r#"{"id":1,"error":{"message":"no","code":"X"}}"#),
            fault(Some("X"))
        );
        let event = |payload| Heard::Event {
            channel: "a".into(),
            payload,
        };
        assert_eq!(heard(r#"{"event":"a"}"#), event(None));
        assert_eq!(heard(r#"{"event":"a","payload":null}"#), event(Some(Value::Null)));
    }

    #[test]
    fn an_answer_that_cannot_be_read_still_ends_the_wait() {
        for line in [
            r#"{"id":1,"error":{"message":42}}"#,
            r#"{"id":1,"error":"no"}"#,
            r#"{"id":1,"event":7}"#,
        ] {
            assert!(answer(line).is_err(), "{line}");
        }
    }

    #[test]
    fn what_is_no_message_breaks_the_line_and_an_unknown_one_does_not() {
        for broken in ["nonsense", "[1]", "null", "\"text\"", "{", "{\"id\":1}}"] {
            assert_eq!(read(broken.as_bytes()), Err(BadLine::Broken), "{broken}");
        }
        assert_eq!(read(b" \r"), Ok(None));
        let question = |line: &str| match read(line.as_bytes()) {
            Err(BadLine::Unknown { question, .. }) => question,
            other => panic!("{line}: {other:?}"),
        };
        for unknown in [
            "{}",
            r#"{"id":"1"}"#,
            r#"{"tell":"dance","details":{}}"#,
            r#"{"tell":"window","details":{"do":"dance"}}"#,
        ] {
            assert_eq!(question(unknown), None, "{unknown}");
        }
        assert_eq!(question(r#"{"ask":7,"what":"colour","details":{}}"#), Some(7));
        assert_eq!(question(r#"{"ask":7}"#), Some(7));
        assert_eq!(question(r#"{"ask":7,"event":7}"#), Some(7));
    }

    #[test]
    fn reads_what_the_helper_tells_and_asks() {
        assert_eq!(
            heard(r#"{"tell":"started","details":{}}"#),
            Heard::Tell(Tell::Started {})
        );
        assert_eq!(
            heard(r#"{"tell":"window","details":{"do":"hide"}}"#),
            Heard::Tell(Tell::Window {
                order: WindowOrder::Hide
            })
        );
        // `text` is missing when a message has no second part.
        assert_eq!(
            heard(r#"{"tell":"message","details":{"title":"A"}}"#),
            Heard::Tell(Tell::Message {
                title: "A".into(),
                text: String::new()
            })
        );
        assert_eq!(
            heard(r#"{"ask":2,"what":"gpu-info","details":{}}"#),
            Heard::Ask {
                id: 2,
                question: Question::GpuInfo {}
            }
        );
        let line = r#"{"ask":3,"what":"message-box","details":{"type":"warning","title":"T","message":"M","detail":"D","buttons":["A","B"],"defaultId":0,"cancelId":1,"noLink":true}}"#;
        assert_eq!(
            heard(line),
            Heard::Ask {
                id: 3,
                question: Question::MessageBox(MessageBox {
                    kind: "warning".into(),
                    message: "M".into(),
                    detail: "D".into(),
                    buttons: vec!["A".into(), "B".into()],
                    cancel_id: Some(1),
                })
            }
        );
    }

    #[test]
    fn writes_what_the_helper_reads() {
        let written = |message: ToHelper| {
            let line = message.to_line().expect("it is short");
            assert_eq!(line.iter().filter(|byte| **byte == b'\n').count(), 1);
            serde_json::from_slice::<Value>(&line).expect("it is JSON")
        };
        let start = Start {
            user_data: "/a".into(),
            resources: "/b".into(),
            is_packaged: false,
            version: "1".into(),
            languages: vec![],
        };
        assert_eq!(
            written(ToHelper::Start(&start)),
            json!({ "start": { "protocol": 1, "userData": "/a", "resources": "/b", "isPackaged": false, "version": "1", "languages": [] } })
        );
        let args = [json!("two\nlines"), Value::Null];
        assert_eq!(
            written(ToHelper::Call {
                id: 4,
                channel: "c",
                args: &args
            }),
            json!({ "id": 4, "call": "c", "args": ["two\nlines", null] })
        );
        assert_eq!(
            written(ToHelper::Window(WindowEvent::Close {})),
            json!({ "window": "close", "details": {} })
        );
        let state = WindowEvent::State {
            is_focused: true,
            is_visible: false,
            is_minimized: false,
        };
        assert_eq!(
            written(ToHelper::Window(state)),
            json!({ "window": "state", "details": { "isFocused": true, "isVisible": false, "isMinimized": false } })
        );
        let refused = ToHelper::Answer {
            question: 5,
            answer: Err(Fault::new("no")),
        };
        assert_eq!(written(refused), json!({ "answer": 5, "error": { "message": "no" } }));
        let long = [json!("x".repeat(MAX_LINE_BYTES))];
        assert_eq!(
            ToHelper::Call {
                id: 1,
                channel: "c",
                args: &long
            }
            .to_line(),
            None
        );
    }
}
