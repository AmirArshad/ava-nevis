# Audio import fixtures

Every file here is made up: a 440 Hz tone and a plain blue picture of 16 by 16 pixels, one second long.
Further audio tracks have a higher tone each, so that a test can tell which one it hears.
FFmpeg draws both itself. No file is, or holds a part of, a real recording or film.

`fixtures.js` lists the files with their type, audio format, number of audio tracks and length.
`FIXTURES` has one ordinary file for each type and audio format, which `tests/js/audio-import-formats.test.js`
reads with the FFmpeg that the app bundles. `SPECIAL_FIXTURES` has files without an audio track, with several,
with an empty or very short first one, and with tags. `tests/js/audio-import-video.test.js` imports them all.
Files that are cut off, point at another file or lie about themselves are made in that test from these.

`stand-in-decoder.js` plays FFmpeg for the tests that need to hold or stop a conversion.

`make-fixtures.js` makes all of them again from that list:

```bash
node tests/fixtures/audio-import/make-fixtures.js
```

It uses the bundled FFmpeg in `build/resources/ffmpeg`, or the one in `AVANEVIS_TEST_FFMPEG`, and never
one on the `PATH`. The committed files come from the Windows build of FFmpeg 8.1.2, which writes the same
bytes every time. The other builds may lack an encoder; the tests need none.

The only text in the files is what the formats ask for and the names of the libraries that wrote them
(such as `Lavc libx264`, `LAME3.100` and the libvorbis version). The files with tags also have a made-up
title, maker, device (`Examplephone 9`), place and chapter, and `fake-tracks.mkv` has tags that look like
lines of FFmpeg about more tracks. There is no date, path or name of a person or computer.

The repository ignores `*.mkv`, so a new Matroska file needs `git add -f`.
