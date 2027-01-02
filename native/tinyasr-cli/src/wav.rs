//! Reads a mono 16 kHz s16le WAV range by range, so a long recording never lies in memory as a whole.

use std::fs::File;
use std::io::{BufReader, ErrorKind, Read, Seek, SeekFrom};
use std::ops::Range;
use std::path::Path;

pub const RATE: usize = 16_000;

pub struct Wav {
    file: BufReader<File>,
    data_start: u64,
    /// Number of samples.
    pub len: usize,
}

impl Wav {
    pub fn open(path: &Path) -> Result<Wav, String> {
        let file = File::open(path).map_err(|error| format!("cannot open the WAV file: {error}"))?;
        let size = file
            .metadata()
            .map_err(|error| format!("cannot read the WAV file: {error}"))?
            .len();
        let mut file = BufReader::new(file);
        let mut header = [0u8; 12];
        file.read_exact(&mut header)
            .map_err(|_| "the WAV file has no header".to_string())?;
        if &header[0..4] != b"RIFF" || &header[8..12] != b"WAVE" {
            return Err("the input is not a RIFF/WAVE file".to_string());
        }
        let mut has_format = false;
        loop {
            let mut chunk = [0u8; 8];
            match file.read_exact(&mut chunk) {
                Ok(()) => {}
                Err(error) if error.kind() == ErrorKind::UnexpectedEof => {
                    return Err("the WAV file has no audio data".to_string());
                }
                Err(error) => return Err(format!("cannot read the WAV file: {error}")),
            }
            let chunk_size = u64::from(u32::from_le_bytes([chunk[4], chunk[5], chunk[6], chunk[7]]));
            let start = file
                .stream_position()
                .map_err(|error| format!("cannot read the WAV file: {error}"))?;
            match &chunk[0..4] {
                b"fmt " => {
                    let mut fmt = [0u8; 16];
                    if chunk_size < 16 || file.read_exact(&mut fmt).is_err() {
                        return Err("the format of the WAV file is damaged".to_string());
                    }
                    let format = u16::from_le_bytes([fmt[0], fmt[1]]);
                    let channels = u16::from_le_bytes([fmt[2], fmt[3]]);
                    let rate = u32::from_le_bytes([fmt[4], fmt[5], fmt[6], fmt[7]]);
                    let bits = u16::from_le_bytes([fmt[14], fmt[15]]);
                    if format != 1 || channels != 1 || rate as usize != RATE || bits != 16 {
                        return Err(format!(
                            "expected a mono 16 kHz s16le WAV file, got format={format} channels={channels} rate={rate} bits={bits}"
                        ));
                    }
                    has_format = true;
                }
                b"data" => {
                    if !has_format {
                        return Err("the WAV file has no format before its audio data".to_string());
                    }
                    // Else a damaged file would become a transcript that silently stops early.
                    if chunk_size % 2 != 0 || start + chunk_size > size {
                        return Err("the WAV file ends before its stated length".to_string());
                    }
                    return Ok(Wav {
                        file,
                        data_start: start,
                        len: (chunk_size / 2) as usize,
                    });
                }
                _ => {}
            }
            file.seek(SeekFrom::Start(start + chunk_size + chunk_size % 2))
                .map_err(|error| format!("cannot read the WAV file: {error}"))?;
        }
    }

    /// The samples of `range`, which must lie in the file, as -1...1.
    pub fn read(&mut self, range: Range<usize>) -> Result<Vec<f32>, String> {
        let mut bytes = vec![0u8; range.len() * 2];
        self.file
            .seek(SeekFrom::Start(self.data_start + range.start as u64 * 2))
            .and_then(|_| self.file.read_exact(&mut bytes))
            .map_err(|error| format!("cannot read the WAV file: {error}"))?;
        Ok(bytes
            .as_chunks::<2>()
            .0
            .iter()
            .map(|b| f32::from(i16::from_le_bytes(*b)) / 32768.0)
            .collect())
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use std::path::PathBuf;

    pub fn wav_bytes(samples: &[i16]) -> Vec<u8> {
        let mut out = b"RIFF\0\0\0\0WAVEfmt \x10\0\0\0\x01\0\x01\0".to_vec();
        out.extend(16_000u32.to_le_bytes());
        out.extend(32_000u32.to_le_bytes());
        out.extend([2, 0, 16, 0]);
        // An odd chunk with its padding byte, as some programs write before the sound.
        out.extend(b"LIST\x03\0\0\0abc\0data");
        out.extend((samples.len() as u32 * 2).to_le_bytes());
        out.extend(samples.iter().flat_map(|s| s.to_le_bytes()));
        out
    }

    pub fn temporary(name: &str, bytes: &[u8]) -> PathBuf {
        let path = std::env::temp_dir().join(format!("tinyasr-cli-{}-{name}", std::process::id()));
        std::fs::write(&path, bytes).unwrap();
        path
    }

    fn open(name: &str, bytes: &[u8]) -> Result<Wav, String> {
        let path = temporary(name, bytes);
        let wav = Wav::open(&path);
        std::fs::remove_file(path).unwrap();
        wav
    }

    #[test]
    #[cfg(unix)] // An open file cannot be removed on Windows.
    fn reads_any_range() {
        let mut wav = open("range.wav", &wav_bytes(&[0, 16384, -32768, 1])).unwrap();
        assert_eq!(wav.len, 4);
        assert_eq!(wav.read(1..3).unwrap(), [0.5, -1.0]);
        assert_eq!(wav.read(0..1).unwrap(), [0.0]);
        assert_eq!(wav.read(4..4).unwrap(), [0.0; 0]);
    }

    #[test]
    fn refuses_what_it_cannot_read() {
        let good = wav_bytes(&[1, 2, 3]);
        let with = |at: usize, value: u8| {
            let mut bytes = good.clone();
            bytes[at] = value;
            bytes
        };
        for (name, bytes, reason) in [
            ("empty", Vec::new(), "no header"),
            ("other", b"this is a text and no sound".to_vec(), "not a RIFF"),
            ("header", good[..12].to_vec(), "no audio data"),
            ("half-format", good[..30].to_vec(), "format of the WAV file is damaged"),
            ("cut", good[..good.len() - 2].to_vec(), "ends before"),
            ("float", with(20, 3), "format=3"),
            ("stereo", with(22, 2), "channels=2"),
            ("rate", with(24, 0), "rate="),
            ("bits", with(34, 8), "bits=8"),
        ] {
            let error = open(name, &bytes)
                .err()
                .unwrap_or_else(|| panic!("{name} was accepted"));
            assert!(error.contains(reason), "{name}: {error}");
        }
        assert!(Wav::open(Path::new("/no/such/file.wav")).is_err());
    }
}
