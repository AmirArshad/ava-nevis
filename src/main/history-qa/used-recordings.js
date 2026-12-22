'use strict';

/**
 * Tells whether a recording that an answer uses changed in the library. The app writes every
 * change of a transcript, summary, name, title or tag to the record in `meetings.json`, so the
 * record is enough.
 */

function parseRecords(text) {
  const parsed = JSON.parse(text);
  const items = Array.isArray(parsed) ? parsed : parsed.meetings;
  return new Map(items.filter((item) => item && typeof item === 'object').map((item) => [String(item.id), JSON.stringify(item)]));
}

function createUsedRecordings({ fs, getLibraryPath }) {
  /** The records before a search, or null when they cannot be read. */
  async function snapshot() {
    try {
      return parseRecords(await fs.promises.readFile(getLibraryPath(), 'utf8'));
    } catch (_error) {
      return null;
    }
  }

  /** Synchronous, because the save asks for it right before its commit. A library that cannot be read counts as changed. */
  function areUnchanged(before, evidence) {
    try {
      const now = parseRecords(fs.readFileSync(getLibraryPath(), 'utf8'));
      return evidence.every(({ meetingId }) => now.has(String(meetingId)) && now.get(String(meetingId)) === before.get(String(meetingId)));
    } catch (_error) {
      return false;
    }
  }

  return { snapshot, areUnchanged };
}

module.exports = { createUsedRecordings };
