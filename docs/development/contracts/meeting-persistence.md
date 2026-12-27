# Meeting persistence contract

`meeting_manager.py` retains instance seams, FileLock cross-process locking, atomic temp plus `os.replace`, transactional add-before-source-delete, corrupt backup naming, suffixed-ID scan/import preservation, recorder-temp recovery before scans, and a delete that moves the whole recording to Recently Deleted or leaves it whole. Saved Markdown is the transcript source of truth; rename changes metadata by ID and never files.

### Meeting metadata persistence

Changing `backend/meeting_manager.py` must preserve: `FileLock` cross-process locking (`meetings.json.lock` for atomic metadata transactions, plus separate `scan_recovery.lock` serialized outside `meetings.json.lock` for slow recorder-temp recovery and filesystem/duration probing so `list_meetings`, `update_meeting`, `add_meeting`, and `delete_meeting` never wait behind recovery scans); atomic temp-file + `os.replace()` writes; transactional add that removes originals only **after** metadata is saved; corrupt-metadata backups named `meetings.corrupt.*.json`; scan/import preservation of suffixed IDs like `meeting_20260107_104555_1`; and recorder-temp recovery before selecting scannable `.opus`/`.wav` files (never import `.pcm.tmp` or legacy `*.temp.wav` as meetings). A delete tolerates short Windows file locks with a retry and moves every file of the recording (see [Recently Deleted](#recently-deleted)).

Each recording record supports an optional canonical `tag` field (`VALID_RECORDING_TAGS` in `backend/meetings/normalization.py`: `meeting`, `appointment`, `call`, `interview`, `lecture`, `podcast`, `video`, `voice-note`, `brainstorm`, `music`, `other`). Legacy entries without `tag` remain readable and normalize lazily to `None` on read without forced file migration; clearing `tag` (`None` or `""`) sets `tag = None` and invalid values are rejected. Updating `tag` is non-destructive and never mutates audio/transcript paths, `sourceTranscriptHash`, or `summaryStale`. Completed summary metadata (`ai.summary` in `backend/meetings/paths.py`) independently persists the canonical summary format slug in `template` alongside the recording's `tag` at generation time and `templateVersion`, so choosing or overriding a summary format never mutates `meeting.tag`.

Schema-v1 caption timing sidecars store pre-merge fine-grained millisecond cues (and optional word timings) bound to the committed transcript via LF-normalized `sourceTranscriptHash` (`sha256`). Legacy meetings can read `{audioStem}.captions.json`. Transcription attempts prepare `{audioStem}.transcript-{attemptId}.captions.json` alongside their new Markdown and commit both paths in one atomic metadata write. The previous pair remains readable until that write succeeds. Successful commits clean up superseded files, and a delete takes both referenced and legacy captions along. Saved Markdown remains the human-readable source of truth. Stale sidecars are rejected so subtitle exporters never fabricate millisecond timings.

Transcript Markdown, captions and `.speakers.json` are written to a temporary file in the same folder, synced and renamed over the target. The rename waits out short Windows file locks. A commit that was sent may have been saved even when its reply is lost, so its files are removed only after `fail_transcription_attempt` returned `failed`. In doubt they stay. A job refuses an attempt whose file is already the saved transcript, and resume reads each recording again before it starts a job. A commit never removes an old file that another recording still refers to.

Speaker names live in `ai.diarization.speakerNames`, keyed by `Speaker 1` through `Speaker 99` or a two-digit `SPEAKER_XX` ID. A patch merges individual names under the metadata lock. An empty sanitized value clears the name. The same lock checks the expected transcript hash and, when supplied, the committed attempt ID before saving the patch. Saving names preserves the Markdown and all sidecars. Successful re-transcription clears the overlay with the previous diarization metadata, after the user agreed (see [Replacing a transcript](#replacing-a-transcript)). Failed attempts retain it. Public meeting responses expose a derived `speakerNamesHash`. History Search and Chat use it to refresh indexed speaker labels while keeping the original citation timestamps and transcript hash.

Public methods stay instance methods — the tests monkeypatch them as seams.

### Replacing a transcript

- A new transcript removes the speaker names and the saved Markdown, also when a person edited it. `backend/meetings/transcript_replacement.py` alone says what would be lost (`get --with-replacement`: `speakerNameCount`, `textEdited`, `textMayBeEdited`, `textReadable`) and makes the stamp over the transcript path, the text with LF line ends, the names and the two flags.
- Text counts as edited only when it matches none of the stored hashes (`transcriptionResult.transcriptHash`, `captionsSourceTranscriptHash`, the timing file's `sourceTranscriptHash`), as it is or with LF line ends. Without a stored hash nobody can say, so `textMayBeEdited` is true and the page asks as it does for an edit. No hash is stored afterwards to make up for a missing one. The note that waits for a transcript is never an edit.
- `commit_transcription_attempt` makes the stamp again under the metadata lock and fails with `TRANSCRIPT_CHANGED_DURING_ATTEMPT` on a difference, which keeps the old transcript and the names. An attempt without a stamp commits only when it is certain that nothing would be lost: a text that is there and cannot be read refuses the commit. Main sends the stamp with every Retry, also when nobody had to be asked: for a transcript without a stored hash the stamp is all that notices a change made during the attempt. Known limit: a difference that loses nothing, such as a name cleared or the old file removed during the job, fails the attempt too, and the next Retry works.
- The stamp is never stored, and nothing else about this is. After a restart a waiting recording with names, edited text or text that may be edited waits for the user (see `ipc.md`), and a job that is resumed carries the stamp of that look.
- A commit also replaces `transcriptionResult` whole, and a new attempt replaces `transcriptionRequest` whole, so fields inside them that this version does not know go with them. Every other field of a record that this version does not know survives every write (`tests/python/test_record_unknown_fields.py`).

### Damaged library files and interrupted deletes

- **Damage:** invalid text or JSON, a value that is not a list, entries that are not objects, rows without a usable ID, and repeated IDs. Every sound row is loaded. One byte-exact `meetings.corrupt.*.json` is forced to disk before the library is overwritten. If that fails, the save fails and the file stays. This also covers the clean-up of duplicates. Rows with a non-string date are kept as they are and count as sound.
- **IDs:** a row without a usable ID, or a second recording under a used one, gets a stable ID from its audio file name or its content. Such a row never shares a transcription attempt ID with another row.
- **Add:** the audio and transcript copies, and their folder where the platform allows it, are forced to disk before the library is saved. The originals go after that. A failed copy or flush leaves the originals and removes the copies.
- **macOS:** the library, its folder, the copies and the `meetings.corrupt.*.json` backup also get `F_FULLFSYNC` after the plain flush (`flush_drive_cache` in `backend/audio/disk_sync.py`). A disk without it keeps the plain flush. If it reports a lost write, the new library is not put in place. An error for the folder is ignored, as before.
- **Deletes of v0.5.4 and earlier** renamed the files to `.<name>.deleting.<pid>`, saved the library and removed the renamed files. This version makes no such files, but a person can go back to the older one and return. So each scan still settles its leftovers under the library lock (`backend/meetings/leftovers.py`): a file that is still listed, or that belongs to a listed recording by its name, is put back, never over an existing file, and any other is removed. It does not go behind a folder link.
- **Doubt:** a leftover is never removed when the library is damaged or empty, or when it is named in `recordings/.library-leftovers-to-keep`. That record gets the leftovers and import markers present when the library is found damaged or empty, or is written again after it went missing. It also gets, once, every leftover that an earlier version left. An unreadable record keeps everything.
- **Known limits:** leftovers in doubt stay hidden on disk until someone removes them by hand; Needs attention gives their number and size. Going back to an older version, losing the library there and updating again is not covered.

### Recently Deleted

A delete in History moves the recording to `recently-deleted/`, a folder beside `recordings/`, never inside it. It stays there for 30 days. `backend/meetings/recently_deleted.py` owns the folder; its three neighbours hold the file work (`recently_deleted_io.py`), the clock (`recently_deleted_clock.py`) and what finishes or undoes a cut-off (`recently_deleted_settle.py`). A change of where recordings are stored must take this folder along.

```
recently-deleted/
  clock.json            latestSeenAt, earlierSince, dueFirstSeen, clockStart
  <token>/              one deleted recording; 8 to 12 characters of a-z0-9, never its title or ID
    entry.json          schemaVersion 1, token, recordingId, deletedAt (UTC), files, row, rowFingerprint
    restore.json        only while a restore runs
    1.opus, 2.md, …     short names, for the path limit of Windows
  .<token>.removing/    is being deleted permanently and is never listed again
```

- **The entry.** `row` is the record from `meetings.json` word for word, unknown keys included. `files` names each file with its real name, its place in `recordings/`, its stored name, kind, size and whether it was shared. An entry with a higher `schemaVersion`, or one that is damaged or cannot be opened, is shown as unreadable, and nothing changes or removes it. So is one whose `restore.json` is damaged or names a file that is not the entry's.
- **Which files go along.** What the record lists, and what belongs to the recording by its name (`owned_files.py`, `recording_file_names.py`): the same audio in another format and unfinished audio for any name; transcripts, timings, speaker labels, summaries, the recovery request and unfinished writes for names that the app gives. A file that another recording lists, or that belongs to one by name, is copied into the entry and stays. Never the library's own files, `*.capture` folders, import markers, links, or anything outside `recordings/`. A file that should go along and cannot, because it is outside the folder, a link, no regular file, or has a name this system refuses, refuses the whole delete: it is never left out in silence. Only a file that is gone by then is passed over.
- **Names of another system.** `:` and `\` are refused in a stored place on Windows only, where they name a drive, a hidden part of a file or a folder. On macOS and Linux they are plain letters. An entry with such a name that is read on Windows cannot be restored there and stays whole.
- **Order of a delete.** The entry file, the copies, the renames, then the one save of `meetings.json` without the recording. That save decides. All of it runs under the library lock. If a file is in use, or the save fails, every file goes back and the recording stays in History. Known limit: a file that cannot go back at that moment stays in the entry, the recording is still listed, and the next scan puts the file back.
- **Order of a restore.** `restore.json` with the new record and the file map, the renames, the save of `meetings.json`, then the entry goes. The recording keeps its ID when it is free and else gets the next free one. File names that are taken are changed, in the record and its paths too. Paths are matched by their place in `recordings/`, because two folders may hold the same name. A shared file that is still there with the same content is used again. An existing file is never written over. When a file was missing at the delete and one of that name has come since, the recording gets other names too, so that it does not play the audio of another one.
- **After a cut-off** each scan settles the folder first, under the library lock, and so do a delete and a restore, so that no recording ends up in two entries. When a part of the recording cannot come back yet, that delete or restore is refused like for a file in use; so is the delete of a recording that lacks a file while any entry cannot be read. A recording that is still listed gets its files back. A restore whose record is listed is finished, any other is undone. **An entry goes only when all it holds lies in `recordings/`, byte for byte,** also a file it shared: an older list that was put back may need the last copy, and v0.5.4 writes a transcript of its own ("pending") for the audio of a cut-off restore. Else the entry stays whole and visible, History gets a copy of what it lacks, and a restore brings the entry back beside the listed recording. **A file that a listed recording refers to is never taken away,** also when the list names it by its short Windows name or in a library that was moved: v0.5.4 may have listed the files of a cut-off restore as a new recording, or another recording may use the same transcript. The entry then gets a copy. A `restore.json` that does not name each file of the entry once is damaged, and nothing is done with it. An entry that has none of its files left goes. A folder that holds only an unfinished entry file, or is marked as being removed, goes. A list that is damaged, missing or empty decides nothing; beside an empty one a person can still restore the entry or delete it permanently. A listed recording counts as the entry's own only when ID, date and audio file name agree, and the audio has not another size in both places, because an older version can give the ID again. Nothing that goes wrong with one entry stops the others or the scan. Known limit: an entry whose place another file has taken cannot be deleted permanently while its recording is in History; restore it, or delete that recording first.
- **IDs.** New recordings do not get an ID that an entry holds. v0.5.4 does not know this folder: it leaves it alone, and may give such an ID again.
- **The clock.** `check-recently-deleted` is the only thing that removes by age. An entry goes when it is past 30 days, and a check at least 24 hours after the first one that found it so finds it again. **Between two checks at most 7 days are counted**, because a clock that jumped looks like an app that was closed. So a wrong clock takes at most 7 days from an entry each time it jumps, and an entry stays longer than 30 days when the app was not opened for more than a week. `clockStart` holds the start of the 30 days for each entry and moves by what is not counted. `clock.json` is written before anything is removed; when that fails nothing is removed. When it is missing or damaged, the 24 hours begin again. An entry without a start, because of that or because the last check could not read it, counts at most 7 days since the delete. A clock that was set back removes nothing, and an entry that is not due by it needs both checks again. When it stays back for 24 hours, the later time counts as wrong and is dropped, and no 30 days begin later than now. An entry deleted while the clock is behind the latest time seen, or dated in the future, gets its full 30 days. Nothing is removed while the list of recordings cannot be read, nor an entry whose recording is still listed, whose restore is not settled, or whose audio a listed recording with the same ID and audio name is missing.
- **A permanent delete** first renames the entry folder. From then on it is not listed, also when a file is still in use; each scan and check tries again to remove the rest.
- **Two disks.** `recordings/` may be a link to another disk. Then a move is a flushed copy, after which the original goes, and a cut-off is settled by comparing the content. A restore writes the paths of the record through that link, so they still hold when the folder behind it moves. `recently-deleted/` itself may not be a link, and links inside it, junctions too, are not followed: a permanent delete removes only the link.
- **What does not see it:** History, search, Chat, the scan and the ZIP export. The storage numbers do.
- **An unfinished save of the list** (`meetings.*.tmp`) goes with the next scan, because it still holds titles of recordings that were deleted since. Beside a damaged or empty list it stays.

### Needs attention

`meeting_manager.py attention` (`backend/meetings/attention.py`) says what a person should know about the recordings folder. It works without a `MeetingManager`, takes no lock file and creates, changes and removes nothing. It answers:

| Field | What it holds |
|---|---|
| `folderUnreadable` | the folder or the list could not be read; then nothing else is said. No folder at all in a new profile is no fault |
| `captures` | per capture folder a `kind`: `recoverable`, `unreadable` with the reason, `no-manifest`, or `desktop-kept` (the recording was saved without its desktop audio) |
| `damagedList` | whether the present list is damaged, and its copies `meetings.corrupt.*.json`, `recent` for 7 days, with the number of recordings in them up to 50 MiB |
| `missingAudio` | recordings whose audio file is certainly not in the folder. A path outside the folder, or one that cannot be looked at, is not called missing |
| `keptInDoubt` | number and size of leftovers of a delete that no scan will remove |
| `leftOut` | number and size of the files that a scan leaves out, by reason |

Main adds `scanFailure` and the reason of a recovery that failed (see `ipc.md`); the page adds the entries of Recently Deleted that cannot be read. Not shown, on purpose: what the next scan settles by itself, repaired rows of a damaged list (the row for the list names the copy), import markers, a transcript that cannot be read (every one would have to be opened), and damaged Chat files.

### IDs and dates of scanned recordings

- The ID comes from the file name, or from the time of the scan when the name holds none. If another recording has that ID, the scanned one gets the next free number (`20260713_120000_1`), chosen under the library lock. A number that is in the name of a waiting `meeting_*` file is left for that file.
- A file belongs to a listed recording when its name without extension is that of a listed audio or transcript file. It is then skipped, so two recordings never share a transcript, and a second scan adds nothing twice.
- Where the disk takes two names that differ only in case for one, a file also belongs to the listed recording of the other name. The scan asks the disk for each such name, so two real files on a case-sensitive disk stay two recordings.
- An empty audio file is no recording, unless a finished transcript is beside it. It never takes the place of a good file with the same name.
- The reply of the `scan` command lists both kinds in `leftOut`, as `{name, reason}` with the reason `empty` or `same-name`, the latter with `listedName`. The scan never renames or removes these files. History shows them under Needs attention.
- Recorder files (`recording_YYYY-MM-DDTHH-MM-SS`) carry UTC in their name. The ID keeps it. The date and the title are local time, like those of every other recording. Recordings that an earlier version scanned keep their date.

### Reading metadata from Node

`list-meetings` and `get-meeting` read `meetings.json` directly in
`src/main/meeting-manager-client.js` instead of starting Python. The fast path applies
only when no mutation is running, the file is a regular file of at most 50 MiB, and its
stat is identical before and after the read. Anything else falls back to the locked
Python path. Parsed results are cached by stat signature, ignored if the file changed
within the last 25 ms, and returned as deep copies. Python remains the only writer.

A row without a usable text ID, a repeated ID, a non-string date or text that is not valid
UTF-8 also goes to Python, which repairs it.

Because of this, record normalization exists twice: `backend/meetings/normalization.py`
and `src/main/meetings/normalize-records.js`. Change both together, with their tests.

### Local audio import commit

Main converts and verifies a user-selected source into a unique app-owned
`recordings/.audio-import-*/audio.opus` staging directory before passing it to
the ordinary add path. The source is never passed to the destructive add path.
For this staged import, the backend flushes both staged files before acquiring
the metadata lock, then creates a durable `.meeting-import-<id>` marker before
promoting the files by atomic rename. It retains the pending transcription
request and attempt guard in that same atomic metadata write. Metadata is the
commit point. Scan holds the metadata lock while reconciling markers and scanning:
uncommitted final files are removed, while a committed meeting and its files are
retained. If the metadata cannot be trusted, recovery preserves both the files
and markers, and scans and saves go on: the scan can then list an import that was
never committed, with its complete audio. The same holds for markers recorded in doubt
(see [Damaged library files](#damaged-library-files-and-interrupted-deletes)). Abandoned staging cleanup must leave these root markers alone. A failed
cleanup leaves its marker for a later reconciliation; it must not expose a partial
import as a scanned meeting.

Scan imports a recovered capture whose handoff says `audioOnly: true` as `failed` with
`AUDIO_ONLY_NOT_TRANSCRIBED` and no `transcriptionRequest`, even when a transcript
file with that stem already exists. It removes the handoff only after the metadata
commit (see `recording.md`).
Scan imports any other recording that has a handoff and no transcript with the handoff's
`transcriptionRequest`, as `pending`, and removes the handoff after the same commit.
The note that the app writes beside a recording without a transcript is no transcript. It stays
behind when the History save fails or the library is lost. `missing_transcript_kind` in
`scan_import.py` knows it by its whole text: such a recording is `pending`, or audio only when
the note says `Saved without a transcript`. The scan leaves the note as it is. Any other text,
also a note with something added to it, is a finished transcript with engine `unknown`. Change
the note's wording and that check together. A scan never changes a recording that History lists.

### Derived History Search Index & Chat Thread Persistence (`userData` only)

- **Search cache (`userData/search/history-index.sqlite`):** Disposable SQLite FTS5 cache (`INDEX_SCHEMA_VERSION = "6"`, `INDEX_FINGERPRINT_VERSION = "fp-v3"`, `journal_mode=WAL`, `synchronous=NORMAL`, `busy_timeout=5000`, `porter unicode61 remove_diacritics 2`, storing `tag` and `speaker_names_hash` on `indexed_meetings`) rebuilt atomically via temp file (built with journaling and sync off, then switched back before the swap) + writable-handle `fsync` (`r+b` for Windows `FlushFileBuffers`) + `os.replace()` + POSIX parent-dir `fsync` whenever missing, stale in schema, or unreadable (`sqlite3.DatabaseError`), mapping `filelock.Timeout`, SQLite busy/locked errors, and an index file that another Windows handle still holds after the swap retries to `HistoryIndexBusyError` (`SQLITE_BUSY`). `search/cli.py` prints that as `History index is busy: …`, and the search service turns the prefix into its own busy message. Denied permissions and real disk errors are never reported as busy: `backend/search/win_files.py` asks for delete access, which fails with a sharing violation only when a handle is open. `meetings.json`, `.md`, caption timing sidecars, and completed summary sidecars (with matching `sourceTranscriptHash` or legacy completed summaries lacking `sourceTranscriptHash`) remain the sole source of truth; a recording that was deleted leaves the index at the next sync, so it never surfaces in search or Q&A; a restored one comes back the same way. Transient read failures or racy mtimes (`< 25 ms`) withhold per-meeting and global stat-fingerprint caching so subsequent syncs self-heal automatically. Signatures use size, modified time, inode and change time. Windows Python reports the creation time as `st_ctime` and no inode from a directory listing, so the NTFS change time is read separately (one listing per folder, no file opens) and takes the `st_ctime` slot; without it, in-place edits that keep both size and modified time are missed. Filesystems that keep no change time (FAT, exFAT) retain that gap. `src/main/history-search-service.js` performs disk fingerprint scanning asynchronously off the Electron main thread with bounded stat concurrency.
- **What the index holds:** `indexed_meetings.spoken_language` holds the language of the transcript's words, else the saved one, else empty (schema 6; an older index is rebuilt once). A finished transcript and its summary stay searchable while a new attempt is `pending` and after it `failed`; only the placeholder file is left out. The transcript passages are the spoken lines: the header the app writes and the `No speech transcribed.` notice are cut off by `spoken_markdown` in `backend/summaries/summary_pipeline.py`, which summaries use too. Speaker labels are brought to the form that names are stored under (`speaker 01` is `Speaker 1`), timed or not, before the saved name is put in; `Unknown` is no speaker. Bump `INDEX_SCHEMA_VERSION` when passage building changes, because unchanged files are not read again. A query word in a script that puts words together without spaces (Chinese, Japanese, Korean, Thai, Lao, Burmese, Khmer) is looked up by its letters in every passage in scope, because `unicode61` does not see it as a word; other words, also in the same query, use the FTS5 index. A command that can build the index may run for 10 minutes, a search in a finished index (`--no-sync`) for 30 seconds. A build first removes the temporary files of builds that were stopped, under the rebuild lock.
- **Chat threads (`userData/chat/threads.json`):** Owned by main-process `src/main/chat-thread-store.js` with serialized mutations, same-directory temp file + `fsync` + atomic rename, and corrupt-file quarantine (`threads.corrupt.<timestamp>.json`). Thread scopes accept canonical types `'all'`, `'selected_meetings'`, and `'none'` (General chat), while corrupt saved scopes fail closed to `{ type: 'selected_meetings', meetingIds: [] }`. Assistant messages persist `chatMode` (`'general'` / `'grounded'`), grounded `retrievalMode` (`'direct_full'` / `'overview'` / `'targeted'`), and optional citation `passageKey` metadata. An assistant message with status `answered` may carry `leftOutLines`, a whole number above 0: the paragraphs left out because no passage says them. The page, the copy button and the readable chat in the export show it through `describeLeftOutLines`; it is never part of `content`, of the history sent to the model, of the title, the preview or the chat search. Builds before `v0.5.4` ignore the field and drop it at their next save. Deleting a recording leaves historical chat messages intact. A citation of a recording that is not in History says so; when it is in Recently Deleted, the citation says that, and a click says how to open it.

### Output & naming boundary

- Default generated titles use `Recording YYYY-MM-DD HH:MM` (renderer helpers recognize both `Recording` and legacy `Meeting` prefixes as default titles); transcript Markdown begins with `# Audio Transcript`, and summary Markdown begins with `# Summary` (localized equivalents in `backend/summaries/language_labels.py`).
- On-disk storage (`meetings.json`, `meeting_<id>.*`, `meetings.corrupt.*.json`) and `backend/meeting_manager.py` APIs intentionally retain legacy `meeting` naming until a dedicated refactor.
