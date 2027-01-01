'use strict';

/**
 * The message of the system when transcripts, summaries and downloads are done while AvaNevis is not in front.
 * It never holds the name or the text of a recording. Work of one kind that runs together gives one message.
 */

const LOOK_AGAIN_MS = 1500;

const WORDS = {
  transcript: { one: 'Transcript ready', many: 'transcripts ready', failed: 'Transcription failed', manyFailed: 'transcriptions failed' },
  summary: { one: 'Summary ready', many: 'summaries ready', failed: 'Summary failed', manyFailed: 'summaries failed' },
  download: { one: 'Download finished', many: 'downloads finished', failed: 'Download failed', manyFailed: 'downloads failed' },
};

function buildNoticeCopy(kind, { doneCount, failedCount }) {
  const words = WORDS[kind];
  const body = failedCount > 0 ? 'Open AvaNevis to see what happened.' : 'Open AvaNevis to see it.';
  if (doneCount === 0) return { title: failedCount === 1 ? words.failed : `${failedCount} ${words.manyFailed}`, body };
  const done = doneCount === 1 ? words.one : `${doneCount} ${words.many}`;
  return { title: failedCount > 0 ? `${done}, ${failedCount} failed` : done, body };
}

/**
 * @param {object} deps
 * @param {() => boolean} deps.isAppInFront
 * @param {(kind: string) => boolean} deps.isBusy - Whether more work of this kind runs or waits.
 * @param {(copy: { title: string, body: string }, onClick: () => void) => void} deps.showNotice - A click also brings
 *   the window to the front.
 */
function createWorkNotices({
  isAppInFront, isQuitCommitted, isBusy, showNotice, sendToRenderer, assertTrustedRendererSender, setTimeoutFn = setTimeout,
}) {
  // kind → id of the recording or the download → whether it failed
  const ended = new Map();
  let timer = null;
  // The page keeps the switch and tells its state when it starts.
  let isOn = true;

  const isWanted = () => isOn && !isAppInFront() && !isQuitCommitted();

  function lookLater() {
    if (timer) return;
    timer = setTimeoutFn(showWhenDone, LOOK_AGAIN_MS);
    timer.unref?.();
  }

  function showWhenDone() {
    timer = null;
    for (const [kind, results] of ended) {
      if (isBusy(kind)) continue;
      ended.delete(kind);
      if (!isWanted()) continue;
      const failedCount = [...results.values()].filter(Boolean).length;
      const id = results.size === 1 ? [...results.keys()][0] : null;
      showNotice(
        buildNoticeCopy(kind, { doneCount: results.size - failedCount, failedCount }),
        () => sendToRenderer('work-notice-opened', { kind, id }),
      );
    }
    if (ended.size > 0) lookLater();
  }

  /**
   * Work ended, and not because the person stopped it.
   * @param {'transcript'|'summary'|'download'} kind
   */
  function report(kind, { id, failed = false }) {
    if (!isWanted()) return;
    if (!ended.has(kind)) ended.set(kind, new Map());
    ended.get(kind).set(id, failed);
    lookLater();
  }

  function registerIpc(ipcMain) {
    ipcMain.handle('set-work-notices', (event, enabled) => {
      assertTrustedRendererSender(event);
      if (typeof enabled !== 'boolean') throw new TypeError('set-work-notices takes a boolean.');
      isOn = enabled;
    });
  }

  return { report, registerIpc };
}

module.exports = { createWorkNotices };
