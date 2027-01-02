# Recording Library And Transcript Storage

This document describes what gets saved after a recording and how AvaNevis recovers existing recording data. (On-disk filenames such as `meetings.json` and `meeting_<id>.*`, as well as internal `meeting_manager.py` / `update-meeting` APIs, keep legacy `meeting` naming.)

## What Gets Saved

After a successful recording or audio import flow, the app stores:

- an audio file for the recording (`.opus` when compression succeeds, `.wav` fallback otherwise)
- a markdown transcript (`.md`)
- metadata in `meetings.json`

A recording made with **Record audio only** (v0.5.1 and later) has no transcript until you select **Transcribe** in Library.

Recording data lives in Electron's `userData` recordings directory, not in the repository.

## Library View Behavior

The renderer keeps the Library list responsive by separating metadata display from transcript loading:

- selecting a recording shows the details panel immediately
- transcript text loads asynchronously in the background
- a race guard prevents a late transcript load from overwriting a newer selection

## Transcript Loading Rules

When loading a recording by ID, the backend prefers:

1. the transcript markdown file on disk
2. legacy inline transcript text stored in older metadata records
3. an empty transcript if neither exists

That preserves transcript access for older recordings whose `.md` file is missing but whose metadata still contains inline transcript text.

## Scan / Import Recovery

The app rescans the recordings folder on launch and when you explicitly refresh Library. Listing or searching recordings does not rescan the filesystem on every load (that keeps large libraries responsive).

The scan looks for orphaned recordings that are not yet in `meetings.json`.

The recovery scan:

- prefers one audio candidate per filename stem
- skips duplicates already represented in metadata
- preserves suffixed IDs like `meeting_20260107_104555_1`
- prefers the healthy `.wav` fallback if both `.opus` and `.wav` exist for the same recording stem
- recovers or cleans orphan recorder temps (`.pcm.tmp`) before selecting scannable audio; never imports `.pcm.tmp`, legacy `*.temp.wav`, or `{stem}.capture/` spool files as recordings

That Opus/WAV preference matters when Opus compression failed but left behind a bad `.opus` file before the recorder fell back to `.wav`.

## Interrupted Capture Recovery (v2.5.0+)

If the app or recorder process dies mid-recording, durable `{stem}.capture/` track spools may remain on disk. On the next launch AvaNevis discovers those sessions asynchronously (after the first window paints) and offers:

- **Recover now** — finalize the capture into recording audio, then run the normal scan/import path so the recording appears in Library
- **Later** — dismiss the prompt; a banner keeps the deferred count/disk estimate visible; recovery remains available next launch

From v2.10, recovered recordings retain their captured engine/model/language
selection. A durable recovery handoff survives restart until meeting metadata
acknowledges that selection, including when finalization succeeds but its process
response is lost. An unavailable saved engine fails recoverably instead of
silently switching to another engine.

Recovery never auto-runs, never deletes capture files on dismiss or failure, and shares one maintenance gate with scan/start so an active recording always wins. Failed recoveries keep all capture files and offer **Retry**.

## Importing Local Audio

Use **Import** in Library or **Import audio or video…** in the sidebar to choose one local file:
WAV, MP3, Opus or M4A audio, or an MP4, MOV, M4V, MKV, WebM or AVI video. From a
video only the first audio track is imported; the video stays where it is,
unchanged. Confirm the recording language label, then start the import. AvaNevis
creates a playable copy in its own storage and queues its transcription;
the original file stays in place. You can cancel preparation before the copy is
saved. After it is saved, use **Recent recordings** on the Record page to cancel or retry transcription without
deleting the imported audio. Summaries remain a separate user-triggered action.

## Metadata Safety

`backend/meeting_manager.py` protects `meetings.json` with:

- `FileLock`-based cross-process locking
- atomic temp-file writes plus `os.replace()`
- duplicate-ID cleanup on load
- corrupt-file backups named `meetings.corrupt.*.json`
- path guards: meeting audio, transcript, and AI sidecar paths must stay under the recordings directory; symlinks are rejected

The Electron main process applies the same recordings-directory rules before spawning Python for meeting mutations and local AI work. Persisted `ai.*.error` fields are sanitized so tokens and other secrets do not land in `meetings.json`.

## Delete Behavior

A recording you delete in Library moves to Recently Deleted with its audio, transcript and any summary. It is
kept there for 30 days and then deleted permanently. Until then it still uses storage. Storage & Data in Settings
shows how much.

To open Recently Deleted, select its row under the list in Library, or select it in **Settings → Storage &
Data**. The row in Library is there only while Recently Deleted holds a recording. For each recording there:

- **Restore** puts it back in Library.
- **Delete now** deletes it permanently. This cannot be undone.

**Delete all** permanently deletes every recording in the list. This cannot be undone. A recording that cannot be read right now stays.

Answers in Chat keep the words they quoted from a deleted recording. While the recording is in
Recently Deleted, restore it to open it from Chat.

## Recent Recordings On The Record Page

The Record page lists running work first and then your ten latest recordings. Select one to open it there, with everything
Library offers for a single recording: play it, read the transcript or summary, name speakers, copy, export, ask in
Chat or delete it. **Show all in Library** leads to the rest. A new recording or an imported file opens there by itself when its transcript is ready, if nothing is open and the window is wide.

## Renaming Recordings

Open a recording on the Record page or in Library to rename it:

- Click the pencil icon next to the title, or choose **Rename** in the **⋯** menu, edit, then press Enter, click Rename, or click away to save.
- Esc cancels.
- The rename is persisted via the `update-meeting` IPC, which calls `MeetingManager.update_meeting(meeting_id, title=...)`.
- Filenames stay anchored to the recording ID; only the `title` field in `meetings.json` changes. Existing audio and transcript files are not moved or rewritten.

## Saving / Exporting Transcripts

Transcripts can be exported to disk via Electron's native save dialog:

- Open a recording on the Record page or in Library and choose **Export transcript…** in the **⋯** menu. **Save summary…** is there too.
- The default filename is derived from the recording title with filesystem-unsafe characters sanitized.
- Supported formats: Markdown (`.md`), Plain Text (`.txt`), Structured JSON (`.json`), SubRip Subtitles (`.srt`), and WebVTT Subtitles (`.vtt`).
- Wired through the `save-transcript-as` IPC, which uses `dialog.showSaveDialog` and replaces the chosen file in one step, so that no half-written file is left. The raw `.md` content from disk is preserved as the export source so `.md` exports keep the original Markdown formatting, while `.json` bundles recording details, optional speaker overlays, Markdown and plain-text transcript with `sourceTranscriptHash`, validated caption cues when fresh, and completed summary data without exposing host file paths.

## Transcript Retry And Derived Output (v2.10)

Failed transcription retries preserve the previous transcript and source audio.
A successful replacement clears obsolete speaker metadata. Newly generated
speaker sidecars carry the committed transcript hash; summaries use speaker text
only when that hash matches the current Markdown. Legacy or mismatched speaker
sidecars are not used as the source for new summaries.

## Recording Tags & Summary Formats (v3.1+)

Recordings can carry an optional tag from 11 canonical types: **Meeting**, **Appointment**, **Phone / Support Call**, **Interview**, **Lecture / Study**, **Podcast**, **Video**, **Voice Note**, **Brainstorm**, **Music**, or **Other**.

- Assign or change a tag from **Record**, **Import audio or video**, or an open recording on the Record page or in **Library**.
- Filter the **Library** list and **Chat** search scope by tag.
- Changing a tag updates metadata only (`meetings.json`) and never renames files or marks transcripts stale.
- **Prepare summary** always shows a **Summary format** selector (defaulting to the recording's tag, a previously matching format, or **General (Other)** when untagged) so you can pick any of the 11 formats for a summary run without changing the recording's saved tag. If a recording's tag later differs from its saved summary tag and format, the Summary panel offers a non-blocking **Regenerate** banner without overwriting the existing summary.

## Speaker Naming (v3.1+)

When speaker identification finds speakers (`Speaker 1`, `Speaker 2`, etc.):

- Open the speakers button above the transcript, for example **3 speakers**, on the Record page or in Library—or the optional **Speaker names** section inside **Prepare summary**—to assign real names.
- Each speaker row prefers a ≥5-second speech segment (capped at 12 seconds of preview playback, falling back to the longest timed segment) and shows a 1-line transcript quote plus a timestamped play button labeled **Sample** so you can identify voices quickly before naming them.
- Saving names updates `ai.diarization.speakerNames` in metadata, refreshing Library display, full-text search, Chat attribution, summaries, and `.md`/`.txt`/`.json`/`.srt`/`.vtt` exports while keeping the underlying `.md` transcript file untouched.

## Current Limitations

- Local SQLite FTS5 full-text search and optional local Chat Q&A (with clickable timestamp citations) are supported, while semantic/embedding search is not implemented.
- Manual filesystem edits inside the recordings directory can still confuse recovery if files are renamed arbitrarily.

## If You Need To Recover Recordings Manually

Keep matching audio and transcript files together in the recordings directory.

The scan/import flow expects:

- `meeting_<id>.<opus|wav>`
- `meeting_<id>.md`

Then use the Library refresh action so the app can re-scan the recordings directory.
