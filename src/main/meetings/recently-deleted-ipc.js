'use strict';

/**
 * The four channels of Recently Deleted. Each answers a refusal with `{ success: false, code, message }` and
 * does not throw for it. A changing call whose outcome is not known rejects.
 * The three that change something are library actions, see library-actions.js.
 */

const { readSettledLibrary } = require('./library-attention');

const TOKEN_RE = /^[a-z0-9]{8,12}$/;
const CODE_RE = /^[A-Z][A-Z0-9_]+$/;
// A command line on Windows holds about 32,000 characters.
const TOKENS_PER_RUN = 500;

const isToken = (value) => typeof value === 'string' && TOKEN_RE.test(value);
const isCount = (value) => Number.isInteger(value) && value >= 0;
const isRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const refuse = (code, message) => ({ success: false, code, message });

/** The one value of a request that has exactly this key, else undefined. */
function onlyValue(request, key) {
  return isRecord(request) && Object.keys(request).length === 1 && Object.hasOwn(request, key) ? request[key] : undefined;
}

function isTokenList(value) {
  // Array.from also gives the holes of a list a turn, which every() alone skips.
  return Array.isArray(value) && value.length > 0
    && Array.from(value).every(isToken) && new Set(value).size === value.length;
}

/** The refusal of Python, or its answer when `isWhole` accepts it. Anything else is a broken call. */
function readAnswer({ code, output }, isWhole) {
  if (code !== 0) {
    throw new Error(output.getStderr().trim() || `Recently Deleted: Python ended with ${code}`);
  }
  output.assertStdoutWithinLimit();
  const answer = JSON.parse(output.getStdout());
  if (isRecord(answer) && answer.success === false && CODE_RE.test(answer.code)) {
    return refuse(answer.code, String(answer.message || answer.code));
  }
  if (!isRecord(answer) || answer.success !== true || !isWhole(answer)) {
    throw new Error('Recently Deleted: the answer of Python is not complete');
  }
  return answer;
}

const isWholeList = (answer) => Array.isArray(answer.entries) && Array.isArray(answer.unreadable)
  && isCount(answer.totalBytes) && isCount(answer.retentionDays);

const isWholeRestore = (token) => (answer) => answer.token === token
  && typeof answer.meetingId === 'string' && answer.meetingId !== ''
  && typeof answer.idChanged === 'boolean' && typeof answer.filesRenamed === 'boolean';

/** Every token that was named has exactly one outcome, and no other is told of. */
const isWholeDelete = (tokens) => ({ deleted, missing, failed, filesLeft }) => {
  if (![deleted, missing, failed].every(Array.isArray) || !isCount(filesLeft)
    || !failed.every((item) => isRecord(item) && CODE_RE.test(item.code))) return false;
  const told = [...deleted, ...missing, ...failed.map((item) => item.token)];
  const named = new Set(tokens);
  return told.length === tokens.length && new Set(told).size === told.length && told.every((token) => named.has(token));
};

function registerRecentlyDeletedIpc(ipcMain, context) {
  const {
    app, path, fs, assertTrustedRendererSender, runLibraryCommand, libraryActions,
    whenLibraryIsIdle, getMutationEpoch, trackMutation, notifyMeetingsMutated, onRecordingRestored,
  } = context;

  /** One change of the library in its turn. The answer of a change that may not begin is its refusal. */
  async function change(action) {
    try {
      return await libraryActions.run(() => trackMutation(action));
    } catch (error) {
      if (error.isLibraryRefusal) return refuse(error.code, error.reason);
      throw error;
    }
  }

  async function askPython(command, tokens, isWhole) {
    return readAnswer(await runLibraryCommand([command, ...tokens]), isWhole);
  }

  async function deleteBatch(tokens) {
    const answer = await askPython('delete-recently-deleted', tokens, isWholeDelete(tokens));
    if (answer.success && answer.deleted.length > 0) notifyMeetingsMutated({ action: 'delete-permanently' });
    return answer;
  }

  async function list() {
    try {
      // Python lists the folder without a lock: an entry that is made or removed meanwhile looks damaged.
      return await readSettledLibrary({
        whenLibraryIsIdle, getMutationEpoch, read: () => askPython('list-recently-deleted', [], isWholeList),
      });
    } catch (error) {
      // Nothing was to be changed, so there is no outcome to doubt: the list could not be read.
      return refuse('RECENTLY_DELETED_UNAVAILABLE', error.message);
    }
  }

  async function restore(token) {
    const answer = await askPython('restore-recently-deleted', [token], isWholeRestore(token));
    if (!answer.success) return answer;
    const { meetingId, idChanged, filesRenamed, title } = answer;
    notifyMeetingsMutated({ action: 'restore', meetingId });
    return { success: true, token, meetingId, idChanged, filesRenamed, title: typeof title === 'string' ? title : null };
  }

  async function deleteOne(token) {
    const answer = await deleteBatch([token]);
    if (!answer.success) return answer;
    if (answer.missing.length > 0) return refuse('ENTRY_NOT_FOUND', `There is no entry ${token}`);
    if (answer.failed.length > 0) return refuse(answer.failed[0].code, String(answer.failed[0].message || ''));
    return { success: true, token, filesLeft: answer.filesLeft };
  }

  /**
   * After a batch that broke off or did not begin. A delete that has begun gave the folder of its entry another name, so an
   * entry that still has its folder is kept, and one without is gone. Rejects when the folder cannot be read:
   * then nobody knows, and nothing may be called kept.
   */
  async function addTheRest(total, tokens, message) {
    const kept = new Set(await fs.promises.readdir(path.join(app.getPath('userData'), 'recently-deleted')));
    total.missing.push(...tokens.filter((token) => !kept.has(token)));
    total.failed.push(...tokens.filter((token) => kept.has(token)).map((token) => ({ token, code: 'DELETE_FAILED', message })));
  }

  async function deleteMany(tokens) {
    const total = { success: true, deleted: [], missing: [], failed: [], filesLeft: 0 };
    for (let start = 0; start < tokens.length; start += TOKENS_PER_RUN) {
      const batch = tokens.slice(start, start + TOKENS_PER_RUN);
      let answer;
      try {
        answer = start > 0 && libraryActions.isQuitting() ? refuse('QUIT_IN_PROGRESS', 'AvaNevis is closing.') : await deleteBatch(batch);
      } catch (error) {
        if (start === 0) throw error;
        answer = refuse('DELETE_FAILED', error.message);
      }
      if (!answer.success) {
        if (start === 0) return answer;
        await addTheRest(total, tokens.slice(start), answer.message);
        return total;
      }
      for (const outcome of ['deleted', 'missing', 'failed']) total[outcome].push(...answer[outcome]);
      total.filesLeft += answer.filesLeft;
    }
    return total;
  }

  ipcMain.handle('list-recently-deleted', async (event) => {
    assertTrustedRendererSender(event);
    return list();
  });

  ipcMain.handle('restore-recently-deleted', async (event, request) => {
    assertTrustedRendererSender(event);
    const token = onlyValue(request, 'token');
    if (!isToken(token)) return refuse('INVALID_REQUEST', 'restore-recently-deleted needs one token');
    const answer = await change(() => restore(token));
    if (answer.success) onRecordingRestored(answer.meetingId);
    return answer;
  });

  ipcMain.handle('delete-recently-deleted', async (event, request) => {
    assertTrustedRendererSender(event);
    const token = onlyValue(request, 'token');
    return isToken(token) ? change(() => deleteOne(token)) : refuse('INVALID_REQUEST', 'delete-recently-deleted needs one token');
  });

  ipcMain.handle('delete-all-recently-deleted', async (event, request) => {
    assertTrustedRendererSender(event);
    const tokens = onlyValue(request, 'tokens');
    return isTokenList(tokens)
      ? change(() => deleteMany(tokens))
      : refuse('INVALID_REQUEST', 'delete-all-recently-deleted needs one or more different tokens');
  });
}

module.exports = { isToken, registerRecentlyDeletedIpc };
