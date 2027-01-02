# The made-up library of the pictures

Every title, name and sentence here is invented. The Electron page (`../take.js`) and the Rust window read the same files. Dates are fixed; the pictures are taken as of 2026-03-18 09:30 UTC.

- `meetings.json`: recordings, newest first. `audioPath` and `transcriptPath` are relative to this folder. There are no sound files.
- `transcripts/<id>.md`: present when a recording has text. A completed recording without one has an empty transcript.
- `summaries/<id>.md`: present when `ai.summary` is there.
- `chats.json`: Chat threads with their messages and citations.
- `recently-deleted.json`: the entries of Recently Deleted.
