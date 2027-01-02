//! The channel from the backend to the window. Control messages (`Tell`, `Ask`, `Gone`) and terminal/non-telemetry
//! events are lossless FIFO; high-frequency replaceable telemetry (`audio-levels` and in-progress numeric `%` ticks)
//! coalesce to the latest value per key so a stalled window never replays stale frames.
use std::{
    collections::VecDeque,
    pin::Pin,
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    task::{Context, Poll, Waker},
};

use futures::Stream;
use serde_json::Value;

use crate::backend::Heard;

/// Upper bound on distinct in-flight telemetry keys to guard against pathological payloads.
const MAX_TELEMETRY_KEYS: usize = 64;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TryRecvError {
    Empty,
    Closed,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum TelemetryKey {
    AudioLevels,
    Progress {
        channel: String,
        operation_id: Option<String>,
        meeting_id: Option<String>,
        feature: Option<String>,
        model_id: Option<String>,
        engine: Option<String>,
        phase: Option<String>,
    },
}

#[derive(Debug)]
struct Entry {
    key: Option<TelemetryKey>,
    epoch: u64,
    item: Heard,
}

#[derive(Debug)]
struct Shared {
    queue: VecDeque<Entry>,
    telemetry_count: usize,
    epoch: u64,
    waker: Option<Waker>,
    senders: usize,
    closed: bool,
    receiver_dropped: bool,
}

#[derive(Debug)]
pub struct HeardSender {
    shared: Arc<Mutex<Shared>>,
}

#[derive(Debug)]
pub struct HeardReceiver {
    shared: Arc<Mutex<Shared>>,
}

pub fn channel() -> (HeardSender, HeardReceiver) {
    let shared = Arc::new(Mutex::new(Shared {
        queue: VecDeque::new(),
        telemetry_count: 0,
        epoch: 0,
        waker: None,
        senders: 1,
        closed: false,
        receiver_dropped: false,
    }));
    (
        HeardSender {
            shared: Arc::clone(&shared),
        },
        HeardReceiver { shared },
    )
}

impl HeardSender {
    /// Queues a message without blocking. Returns `false` if the receiver has been dropped.
    pub fn send(&self, item: Heard) -> bool {
        let waker = {
            let mut shared = lock(&self.shared);
            if shared.receiver_dropped {
                return false;
            }
            match telemetry_key(&item) {
                Some(key) => {
                    let epoch = shared.epoch;
                    let existing = match &key {
                        // Instantaneous meter readings can coalesce across controls within the same helper session
                        // (never across `Heard::Gone`).
                        TelemetryKey::AudioLevels => shared
                            .queue
                            .iter()
                            .rposition(|entry| {
                                if matches!(entry.item, Heard::Gone { .. }) {
                                    return false;
                                }
                                entry.key.as_ref() == Some(&TelemetryKey::AudioLevels)
                            })
                            .filter(|&pos| {
                                !shared
                                    .queue
                                    .iter()
                                    .skip(pos + 1)
                                    .any(|entry| matches!(entry.item, Heard::Gone { .. }))
                            }),
                        // Progress ticks only coalesce within the current control epoch so a stale tick never
                        // jumps across a terminal/control event, and moving to back preserves phase order.
                        TelemetryKey::Progress { .. } => shared
                            .queue
                            .iter()
                            .rposition(|entry| entry.epoch == epoch && entry.key.as_ref() == Some(&key)),
                    };
                    if let Some(pos) = existing {
                        shared.queue.remove(pos);
                        shared.telemetry_count -= 1;
                    } else if shared.telemetry_count >= MAX_TELEMETRY_KEYS
                        && let Some(oldest) = shared.queue.iter().position(|entry| entry.key.is_some())
                    {
                        shared.queue.remove(oldest);
                        shared.telemetry_count -= 1;
                    }
                    shared.queue.push_back(Entry {
                        key: Some(key),
                        epoch,
                        item,
                    });
                    shared.telemetry_count += 1;
                }
                None => {
                    shared.epoch = shared.epoch.wrapping_add(1);
                    let epoch = shared.epoch;
                    shared.queue.push_back(Entry { key: None, epoch, item });
                }
            }
            shared.waker.take()
        };
        if let Some(waker) = waker {
            waker.wake();
        }
        true
    }
}

impl Clone for HeardSender {
    fn clone(&self) -> Self {
        lock(&self.shared).senders += 1;
        Self {
            shared: Arc::clone(&self.shared),
        }
    }
}

impl Drop for HeardSender {
    fn drop(&mut self) {
        let waker = {
            let mut shared = lock(&self.shared);
            shared.senders -= 1;
            if shared.senders == 0 {
                shared.closed = true;
                shared.waker.take()
            } else {
                None
            }
        };
        if let Some(waker) = waker {
            waker.wake();
        }
    }
}

impl HeardReceiver {
    pub fn try_recv(&mut self) -> Result<Heard, TryRecvError> {
        let mut shared = lock(&self.shared);
        if let Some(item) = pop_next(&mut shared) {
            return Ok(item);
        }
        if shared.closed {
            Err(TryRecvError::Closed)
        } else {
            Err(TryRecvError::Empty)
        }
    }
}

impl Drop for HeardReceiver {
    fn drop(&mut self) {
        let mut shared = lock(&self.shared);
        shared.receiver_dropped = true;
        shared.queue.clear();
        shared.telemetry_count = 0;
        shared.waker = None;
    }
}

impl Stream for HeardReceiver {
    type Item = Heard;

    fn poll_next(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        let mut shared = lock(&self.shared);
        if let Some(item) = pop_next(&mut shared) {
            return Poll::Ready(Some(item));
        }
        if shared.closed {
            return Poll::Ready(None);
        }
        shared.waker = Some(cx.waker().clone());
        Poll::Pending
    }
}

fn pop_next(shared: &mut Shared) -> Option<Heard> {
    let entry = shared.queue.pop_front()?;
    if entry.key.is_some() {
        shared.telemetry_count -= 1;
    }
    Some(entry.item)
}

fn telemetry_key(item: &Heard) -> Option<TelemetryKey> {
    let Heard::Event { channel, payload } = item else {
        return None;
    };
    if channel == "audio-levels" {
        return Some(TelemetryKey::AudioLevels);
    }
    if !matches!(
        channel.as_str(),
        "transcription-progress"
            | "transcription-queue-progress"
            | "diarization-progress"
            | "ai-addon-progress"
            | "transcription-engine-setup-progress"
    ) {
        return None;
    }
    let map = payload.as_ref()?.as_object()?;
    // Plain log strings or events without numeric `percent` stay lossless.
    map.get("percent").and_then(Value::as_f64)?;
    // Never coalesce errors or download-resume notices.
    for key in [
        "error",
        "errorCode",
        "errorDetails",
        "continuedFromBytes",
        "startedAgain",
    ] {
        if map.get(key).is_some_and(|value| !value.is_null()) {
            return None;
        }
    }
    let phase = map.get("phase").and_then(Value::as_str);
    let status = map.get("status").and_then(Value::as_str);
    if phase.is_some_and(is_non_replaceable_state) || status.is_some_and(is_non_replaceable_state) {
        return None;
    }
    let field = |name: &str| map.get(name).and_then(Value::as_str).map(String::from);
    Some(TelemetryKey::Progress {
        channel: channel.clone(),
        operation_id: field("operationId"),
        meeting_id: field("meetingId"),
        feature: field("feature"),
        model_id: field("modelId"),
        engine: field("engine"),
        phase: phase.map(String::from),
    })
}

fn is_non_replaceable_state(state: &str) -> bool {
    matches!(
        state.to_ascii_lowercase().as_str(),
        "done"
            | "complete"
            | "completed"
            | "error"
            | "failed"
            | "fail"
            | "cancelled"
            | "canceled"
            | "ready"
            | "installed"
            | "removed"
            | "started"
            | "starting"
            | "stopped"
            | "idle"
            | "paused"
            | "queued"
            | "pending"
    )
}

fn lock<T>(shared: &Mutex<T>) -> MutexGuard<'_, T> {
    shared.lock().unwrap_or_else(PoisonError::into_inner)
}

#[cfg(test)]
mod tests {
    use futures::{StreamExt as _, executor::block_on};
    use serde_json::json;

    use super::*;
    use crate::backend::{Question, Tell};

    fn event(channel: &str, payload: Value) -> Heard {
        Heard::Event {
            channel: channel.into(),
            payload: Some(payload),
        }
    }

    #[test]
    fn coalesces_audio_levels_to_latest_only() {
        let (tx, mut rx) = channel();
        for level in 1..=10 {
            assert!(tx.send(event("audio-levels", json!({ "mic": level }))));
        }
        assert_eq!(rx.try_recv(), Ok(event("audio-levels", json!({ "mic": 10 }))));
        assert_eq!(rx.try_recv(), Err(TryRecvError::Empty));
    }

    #[test]
    fn coalesces_in_progress_percent_per_job_and_phase_while_preserving_transitions() {
        let (tx, mut rx) = channel();
        tx.send(event(
            "ai-addon-progress",
            json!({ "feature": "summary", "modelId": "a", "phase": "downloading", "percent": 10 }),
        ));
        tx.send(event(
            "ai-addon-progress",
            json!({ "feature": "summary", "modelId": "a", "phase": "downloading", "percent": 42 }),
        ));
        tx.send(event(
            "ai-addon-progress",
            json!({ "feature": "diarization", "phase": "downloading", "percent": 25 }),
        ));
        tx.send(event(
            "ai-addon-progress",
            json!({ "feature": "summary", "modelId": "a", "phase": "done", "percent": 100 }),
        ));
        tx.send(event(
            "transcription-progress",
            json!("Speaker Identification failed; falling back.\n"),
        ));
        tx.send(event(
            "transcription-progress",
            json!({ "meetingId": "m1", "phase": "transcribing", "percent": 15 }),
        ));
        tx.send(event(
            "transcription-progress",
            json!({ "meetingId": "m1", "phase": "transcribing", "percent": 80 }),
        ));

        // Causal FIFO order across control/terminal barriers: 42% arrives BEFORE terminal "done".
        assert_eq!(
            rx.try_recv(),
            Ok(event(
                "ai-addon-progress",
                json!({ "feature": "summary", "modelId": "a", "phase": "downloading", "percent": 42 })
            ))
        );
        assert_eq!(
            rx.try_recv(),
            Ok(event(
                "ai-addon-progress",
                json!({ "feature": "diarization", "phase": "downloading", "percent": 25 })
            ))
        );
        assert_eq!(
            rx.try_recv(),
            Ok(event(
                "ai-addon-progress",
                json!({ "feature": "summary", "modelId": "a", "phase": "done", "percent": 100 })
            ))
        );
        assert_eq!(
            rx.try_recv(),
            Ok(event(
                "transcription-progress",
                json!("Speaker Identification failed; falling back.\n")
            ))
        );
        assert_eq!(
            rx.try_recv(),
            Ok(event(
                "transcription-progress",
                json!({ "meetingId": "m1", "phase": "transcribing", "percent": 80 })
            ))
        );
        assert_eq!(rx.try_recv(), Err(TryRecvError::Empty));
    }

    #[test]
    fn preserves_phase_order_operation_ids_and_queue_progress_coalescing() {
        let (tx, mut rx) = channel();
        // Returning to an earlier phase must not reverse phase order.
        tx.send(event(
            "ai-addon-progress",
            json!({ "feature": "summary", "phase": "downloading", "percent": 10 }),
        ));
        tx.send(event(
            "ai-addon-progress",
            json!({ "feature": "summary", "phase": "extracting", "percent": 20 }),
        ));
        tx.send(event(
            "ai-addon-progress",
            json!({ "feature": "summary", "phase": "downloading", "percent": 30 }),
        ));

        // Distinct operationIds are not coalesced into each other.
        tx.send(event(
            "transcription-engine-setup-progress",
            json!({ "operationId": "op-1", "engine": "parakeet", "phase": "downloading", "percent": 50 }),
        ));
        tx.send(event(
            "transcription-engine-setup-progress",
            json!({ "operationId": "op-2", "engine": "parakeet", "phase": "downloading", "percent": 5 }),
        ));
        tx.send(event(
            "transcription-engine-setup-progress",
            json!({ "operationId": "op-2", "engine": "parakeet", "phase": "downloading", "percent": 15 }),
        ));

        // transcription-queue-progress numeric ticks coalesce to latest.
        tx.send(event(
            "transcription-queue-progress",
            json!({ "meetingId": "m2", "phase": "transcribing", "percent": 12 }),
        ));
        tx.send(event(
            "transcription-queue-progress",
            json!({ "meetingId": "m2", "phase": "transcribing", "percent": 64 }),
        ));

        assert_eq!(
            rx.try_recv(),
            Ok(event(
                "ai-addon-progress",
                json!({ "feature": "summary", "phase": "extracting", "percent": 20 })
            ))
        );
        assert_eq!(
            rx.try_recv(),
            Ok(event(
                "ai-addon-progress",
                json!({ "feature": "summary", "phase": "downloading", "percent": 30 })
            ))
        );
        assert_eq!(
            rx.try_recv(),
            Ok(event(
                "transcription-engine-setup-progress",
                json!({ "operationId": "op-1", "engine": "parakeet", "phase": "downloading", "percent": 50 })
            ))
        );
        assert_eq!(
            rx.try_recv(),
            Ok(event(
                "transcription-engine-setup-progress",
                json!({ "operationId": "op-2", "engine": "parakeet", "phase": "downloading", "percent": 15 })
            ))
        );
        assert_eq!(
            rx.try_recv(),
            Ok(event(
                "transcription-queue-progress",
                json!({ "meetingId": "m2", "phase": "transcribing", "percent": 64 })
            ))
        );
        assert_eq!(rx.try_recv(), Err(TryRecvError::Empty));
    }

    #[test]
    fn never_drops_control_messages_and_keeps_gone_last() {
        let (tx, rx) = channel();
        tx.send(event("audio-levels", json!({ "mic": 1 })));
        tx.send(Heard::Tell(Tell::Started {}));
        tx.send(Heard::Ask {
            id: 7,
            question: Question::GpuInfo {},
        });
        tx.send(event("audio-levels", json!({ "mic": 2 })));
        tx.send(Heard::Gone {
            code: Some(0),
            problem: None,
        });
        drop(tx);

        let all: Vec<Heard> = block_on(rx.collect());
        assert_eq!(
            all,
            vec![
                Heard::Tell(Tell::Started {}),
                Heard::Ask {
                    id: 7,
                    question: Question::GpuInfo {},
                },
                event("audio-levels", json!({ "mic": 2 })),
                Heard::Gone {
                    code: Some(0),
                    problem: None,
                },
            ]
        );
    }

    #[test]
    fn dropping_receiver_reports_closed_on_send() {
        let (tx, rx) = channel();
        drop(rx);
        assert!(!tx.send(Heard::Tell(Tell::Alive {})));
    }
}
