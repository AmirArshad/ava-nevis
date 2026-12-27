'use strict';

const path = require('node:path');
const { createHash, randomBytes } = require('node:crypto');

/** The longest file name on Linux and macOS, in bytes. Windows takes at least as many. */
const MAX_NAME_BYTES = 255;

/** The name until the note is whole. `recording_file_names.py` knows both forms. */
function unfinishedNameOf(noteName) {
  const random = randomBytes(4).toString('hex');
  const name = `.${noteName}.${random}.tmp`;
  if (Buffer.byteLength(name) <= MAX_NAME_BYTES) return name;
  const stem = createHash('sha256').update(path.parse(noteName).name).digest('hex').slice(0, 16);
  return `.note-${stem}.${random}.tmp`;
}

/** Gives the note its name, but only when no other file has it: that can be a transcript. */
async function publishIfAbsent(fs, unfinished, notePath, removeUnfinished) {
  try {
    await fs.promises.link(unfinished, notePath);
    await removeUnfinished();
    return;
  } catch (error) {
    if (error.code === 'EEXIST') {
      await removeUnfinished();
      return;
    }
  }
  // Not every disk has links. Then a look right before the rename has to do.
  try {
    await fs.promises.access(notePath);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await fs.promises.rename(unfinished, notePath);
    return;
  }
  await removeUnfinished();
}

/**
 * Writes the note that stands beside a recording until it has a transcript, or fails and leaves nothing.
 *
 * On a full disk the system creates a file and then refuses the text. A scan would take that empty file for the
 * transcript, so the note only gets its name once it is whole. With `keepExisting` a file that is there stays,
 * also one that arrives while the note is written.
 */
async function writeTranscriptNote(fs, notePath, text, { keepExisting = false } = {}) {
  const unfinished = path.join(path.dirname(notePath), unfinishedNameOf(path.basename(notePath)));
  const removeUnfinished = () => fs.promises.rm(unfinished, { force: true }).catch(() => {});
  try {
    await fs.promises.writeFile(unfinished, text, 'utf8');
    if (keepExisting) await publishIfAbsent(fs, unfinished, notePath, removeUnfinished);
    else await fs.promises.rename(unfinished, notePath);
  } catch (error) {
    await removeUnfinished();
    throw error;
  }
}

module.exports = { writeTranscriptNote };
