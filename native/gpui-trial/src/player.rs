//! Plays a file as a stream: the FFmpeg that the app ships reads, seeks, changes the speed and converts; this side only
//! hands the samples to the sound card. Nothing is decoded ahead of the small queue.
use std::{
    io::Read,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
        mpsc::{Receiver, sync_channel},
    },
    time::Instant,
};

use anyhow::{Context as _, Result};
use cpal::traits::{DeviceTrait as _, HostTrait as _, StreamTrait as _};

/// 8 pieces of 4,096 samples: about 0.7 seconds at 48,000 a second.
const PIECES: usize = 8;
const PIECE: usize = 4096;

pub struct Player {
    ffmpeg: PathBuf,
    file: PathBuf,
    from: f64,
    speed: f64,
    volume: f32,
    playing: Option<Playing>,
}

struct Playing {
    child: Child,
    stream: cpal::Stream,
    heard: Arc<AtomicU64>,
    rate: f64,
    first_sound: Arc<Mutex<Option<Instant>>>,
    tap: Arc<Mutex<Vec<f32>>>,
    started: Instant,
}

impl Drop for Playing {
    fn drop(&mut self) {
        // The file is free as soon as this process is gone.
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Player {
    pub fn new(ffmpeg: PathBuf, file: &Path) -> Self {
        Self {
            ffmpeg,
            file: file.to_path_buf(),
            from: 0.,
            speed: 1.,
            volume: 1.,
            playing: None,
        }
    }

    pub fn is_playing(&self) -> bool {
        self.playing.is_some()
    }

    pub fn position(&self) -> f64 {
        self.from
            + self.playing.as_ref().map_or(0., |p| {
                p.heard.load(Ordering::Relaxed) as f64 / p.rate * self.speed
            })
    }

    pub fn set_volume(&mut self, volume: f32) {
        self.volume = volume;
    }

    pub fn pause(&mut self) {
        self.from = self.position();
        self.playing = None;
    }

    pub fn seek(&mut self, seconds: f64) -> Result<()> {
        let was_playing = self.playing.take().is_some();
        self.from = seconds.max(0.);
        if was_playing { self.play() } else { Ok(()) }
    }

    pub fn set_speed(&mut self, speed: f64) -> Result<()> {
        let at = self.position();
        self.speed = speed;
        self.seek(at)
    }

    pub fn play(&mut self) -> Result<()> {
        let started = Instant::now();
        let device = cpal::default_host()
            .default_output_device()
            .context("No sound output")?;
        let config: cpal::StreamConfig = device.default_output_config()?.config();
        #[allow(clippy::useless_conversion)]
        let rate = u32::from(config.sample_rate);
        let channels = config.channels as usize;
        let mut child = Command::new(&self.ffmpeg)
            .args([
                "-v",
                "error",
                "-nostdin",
                "-ss",
                &format!("{:.3}", self.from),
                "-i",
            ])
            .arg(&self.file)
            .args([
                "-map",
                "0:a:0",
                "-af",
                &format!("atempo={}", self.speed),
                "-ac",
                "1",
                "-ar",
                &rate.to_string(),
                "-f",
                "f32le",
                "-",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?;
        let mut out = child.stdout.take().context("No output")?;
        let (send, receive) = sync_channel::<Vec<f32>>(PIECES);
        std::thread::spawn(move || {
            let mut bytes = vec![0u8; PIECE * 4];
            while out.read_exact(&mut bytes).is_ok() {
                let piece = bytes
                    .as_chunks::<4>()
                    .0
                    .iter()
                    .map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]]))
                    .collect();
                if send.send(piece).is_err() {
                    break;
                }
            }
        });
        let heard = Arc::new(AtomicU64::new(0));
        let first_sound = Arc::new(Mutex::new(None));
        let tap = Arc::new(Mutex::new(Vec::new()));
        let mut feed = Feed {
            receive,
            piece: Vec::new(),
            at: 0,
        };
        let (count, first, copy, volume) =
            (heard.clone(), first_sound.clone(), tap.clone(), self.volume);
        let stream = device.build_output_stream(
            config,
            move |out: &mut [f32], _: &cpal::OutputCallbackInfo| {
                for frame in out.chunks_mut(channels) {
                    let sample = feed.next();
                    frame.fill(sample.unwrap_or(0.) * volume);
                    if let Some(sample) = sample {
                        if count.fetch_add(1, Ordering::Relaxed) == 0 {
                            first.lock().unwrap().get_or_insert_with(Instant::now);
                        }
                        // For the checks only: the first second that was played.
                        let mut copy = copy.lock().unwrap();
                        if copy.len() < rate as usize {
                            copy.push(sample);
                        }
                    }
                }
            },
            |_| {},
            None,
        )?;
        stream.play()?;
        self.playing = Some(Playing {
            child,
            stream,
            heard,
            rate: rate as f64,
            first_sound,
            tap,
            started,
        });
        Ok(())
    }

    /// For the checks: milliseconds until the first sound, the process, and the pitch of the first second played.
    pub fn facts(&self) -> Option<(f64, u32, Option<f64>)> {
        let playing = self.playing.as_ref()?;
        let _ = &playing.stream;
        let first = (*playing.first_sound.lock().unwrap())?;
        let tap = playing.tap.lock().unwrap();
        let pitch = (tap.len() >= playing.rate as usize).then(|| pitch(&tap, playing.rate));
        Some((
            (first - playing.started).as_secs_f64() * 1000.,
            playing.child.id(),
            pitch,
        ))
    }
}

struct Feed {
    receive: Receiver<Vec<f32>>,
    piece: Vec<f32>,
    at: usize,
}

impl Feed {
    fn next(&mut self) -> Option<f32> {
        if self.at == self.piece.len() {
            self.piece = self.receive.try_recv().ok()?;
            self.at = 0;
        }
        self.at += 1;
        self.piece.get(self.at - 1).copied()
    }
}

/// Counts whole waves between the first and the last rise through zero, each placed between two samples.
fn pitch(samples: &[f32], rate: f64) -> f64 {
    let rises: Vec<f64> = samples
        .windows(2)
        .enumerate()
        .filter(|(_, w)| w[0] < 0. && w[1] >= 0.)
        .map(|(i, w)| i as f64 + (w[0] / (w[0] - w[1])) as f64)
        .collect();
    match (rises.first(), rises.last()) {
        (Some(first), Some(last)) if last > first => {
            (rises.len() - 1) as f64 * rate / (last - first)
        }
        _ => 0.,
    }
}
