'use strict';

const path = require('node:path');
const { randomBytes } = require('node:crypto');

/**
 * Writes the note that stands beside a recording until it has a transcript, or fails and leaves nothing.
 *
 * On a full disk the system creates a file and then refuses the text. A scan would take that empty file for the
 * transcript, so the note only gets its name once it is whole. `recording_file_names.py` knows the other name.
 */
async function writeTranscriptNote(fs, notePath, text) {
  const unfinished = path.join(
    path.dirname(notePath),
    `.${path.basename(notePath)}.${randomBytes(4).toString('hex')}.tmp`,
  );
  try {
    await fs.promises.writeFile(unfinished, text, 'utf8');
    await fs.promises.rename(unfinished, notePath);
  } catch (error) {
    await fs.promises.rm(unfinished, { force: true }).catch(() => {});
    throw error;
  }
}

module.exports = { writeTranscriptNote };
