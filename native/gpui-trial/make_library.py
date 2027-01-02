"""Makes the made-up library of the trial: real files, as the app writes them.

    python3 make_library.py <new folder> [--count 2000] [--wav]

Recording 1 has a transcript of three hours and its Opus sound. In that sound the pitch tells the time
(see `pitch_at`), so that a test can check where a player really is. `--wav` adds the same as an old
WAV file (about 1 GB).
"""
import argparse
import json
import random
import subprocess
from datetime import datetime, timedelta
from pathlib import Path

HOURS3 = 3 * 3600
TAGS = ["meeting", "appointment", "call", "interview", "lecture", "podcast", "video", "voice-note", "brainstorm", "music", "other"]
TOPICS = ["Budget review", "Planning the move", "Call with the landlord", "Interview, second round", "Notes on the walk",
          "Weekly check-in", "Lecture on tides", "Podcast draft", "Kitchen plans", "Choir rehearsal", "جلسه برنامه‌ریزی",
          "مصاحبه با مریم", "週次ミーティング", "A very long title that does not fit in its row and has to be cut off at the end"]
WORDS = ("we should look at the numbers again before the next meeting because the plan for spring is not final and "
         "nobody has asked the people who will use the room every day what they need from it and when").split()
PERSIAN = "ما باید پیش از جلسه بعد دوباره به برنامه نگاه کنیم چون هنوز همه نظر خود را نگفته‌اند و زمان زیادی نمانده است".split()
JAPANESE = ["次の会議の前にもう一度数字を確認しましょう。", "春の計画はまだ決まっていません。", "部屋を使う人に聞いてみます。"]


def clock(seconds):
    return f"{seconds // 3600:02d}:{seconds % 3600 // 60:02d}:{seconds % 60:02d}" if seconds >= 3600 else f"{seconds // 60:02d}:{seconds % 60:02d}"


def sentence(rng):
    kind = rng.random()
    if kind < 0.08:
        return " ".join(rng.choices(PERSIAN, k=rng.randint(6, 30))) + "."
    if kind < 0.12:
        return "".join(rng.choices(JAPANESE, k=rng.randint(1, 4)))
    words = rng.choices(WORDS, k=rng.randint(5, 45))
    return " ".join(words).capitalize() + "."


def transcript(rng, name, when, length, speakers):
    lines = ["# Audio Transcript", "", f"**File:** {name}", f"**Date:** {when:%Y-%m-%d %H:%M:%S}",
             f"**Duration:** {timedelta(seconds=length)}", "**Language:** English", "", "---", "", "## Transcript", ""]
    at = 0
    while at < length:
        end = min(length, at + rng.randint(3, 11))
        lines += [f"**[{clock(at)} - {clock(end)}]** **SPEAKER_{rng.randrange(speakers):02d}:**", sentence(rng), ""]
        at = end
    return "\n".join(lines)


def sound(path, length, codec):
    # 300 Hz at the start, one Hz more every 10 seconds: f(t) = 300 + t / 10, and the phase is its integral.
    wave = f"aevalsrc='0.3*sin(2*PI*(300*t+t*t/20))':s=48000:d={length}"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", wave, *codec, str(path)], check=True)


def main():
    options = argparse.ArgumentParser()
    options.add_argument("folder", type=Path)
    options.add_argument("--count", type=int, default=2000)
    options.add_argument("--wav", action="store_true")
    args = options.parse_args()
    recordings = args.folder / "recordings"
    recordings.mkdir(parents=True)  # Never into a folder that exists.
    rng = random.Random(60)
    opus = ["-c:a", "libopus", "-b:a", "24k"]
    short = []
    for length in range(5, 25):
        short.append((length, recordings / f".short-{length}.opus"))
        sound(short[-1][1], length, opus)
    rows, when = [], datetime(2026, 12, 30, 17, 0)
    for number in range(args.count):
        identity = f"{when:%Y%m%d_%H%M%S}"
        audio, text = recordings / f"meeting_{identity}.opus", recordings / f"meeting_{identity}.md"
        if number == 0:
            length, title = HOURS3, "Three hours with six speakers"
            sound(audio, length, opus)
            if args.wav:
                sound(recordings / "old.wav", length, ["-c:a", "pcm_s16le"])
        else:
            length, source = rng.choice(short)
            title = f"{rng.choice(TOPICS)} {number}"
            audio.write_bytes(source.read_bytes())
        text.write_text(transcript(rng, audio.name, when, length, 6 if number == 0 else rng.randint(1, 3)), encoding="utf-8")
        rows.append({"id": identity, "title": title, "date": when.isoformat(), "duration": clock(length), "durationSeconds": length,
                     "audioPath": str(audio.resolve()), "transcriptPath": str(text.resolve()), "language": "en",
                     "model": "parakeet", "transcriptionStatus": "completed", "transcriptionError": None, "tag": rng.choice(TAGS)})
        when -= timedelta(minutes=rng.randint(40, 1400))
    for _, path in short:
        path.unlink()
    (recordings / "meetings.json").write_text(json.dumps(rows, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"{len(rows)} recordings in {recordings}")


if __name__ == "__main__":
    main()
