'use strict';

/**
 * One running AvaNevis for each userData folder, also beside a program that is not built on Electron, for which the
 * single-instance lock of Electron means nothing. It is a lock of the operating system on an empty file, taken through
 * SQLite. It ends with the process, however that ends. The exact rule is in
 * docs/development/contracts/meeting-persistence.md ("One app for each library"): both programs are written from it.
 */

const fs = require('fs');
const path = require('path');

const LOCK_FILENAME = 'app-open.lock';
/** How long a start waits for an app that is closing, for example after an update. */
const WAIT_MS = 3000;
const SQLITE_BUSY = 5;

/** Kept until the process ends, because an unused connection is closed, and the lock goes with it. */
const heldLocks = [];

/** An open connection that holds the lock. */
function openLock(userDataPath, waitMs) {
  const { DatabaseSync } = require('node:sqlite');
  const lockPath = path.join(userDataPath, LOCK_FILENAME);
  fs.mkdirSync(userDataPath, { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(lockPath, '', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  // A file that can only be read would be opened without an error, and would lock nobody out.
  fs.accessSync(lockPath, fs.constants.W_OK);
  const lock = new DatabaseSync(lockPath, { timeout: waitMs });
  try {
    // Nothing is ever written, so no journal file has to lie beside the lock.
    lock.exec('PRAGMA journal_mode = MEMORY');
    lock.exec('BEGIN EXCLUSIVE');
  } catch (error) {
    lock.close();
    throw error;
  }
  return lock;
}

/**
 * False only when another program has this folder open. When the lock cannot be made for any other reason the app
 * starts without it, because that must never stop the only app.
 */
function takeAppLock({ userDataPath, waitMs = WAIT_MS }) {
  try {
    heldLocks.push(openLock(userDataPath, waitMs));
    return true;
  } catch (error) {
    // The low byte is the kind of error, the rest says more about it.
    if ((error.errcode & 0xff) === SQLITE_BUSY) return false;
    console.warn('The lock of the library could not be made, so AvaNevis starts without it:', error.code || error.name, error.errcode ?? '');
    return true;
  }
}

/** The one thing that a refused start does. Linux shows no message before Electron is ready. */
function showAlreadyOpenAndExit({ app, dialog }) {
  return app.whenReady().then(() => {
    dialog.showMessageBoxSync({
      type: 'info',
      title: 'AvaNevis',
      message: 'AvaNevis is already open',
      detail: 'To use this version, quit the one that’s open first.',
      buttons: ['OK'],
    });
    // Not quit: nothing was started, so there is nothing to ask or to clean up.
    app.exit(0);
  });
}

module.exports = { takeAppLock, showAlreadyOpenAndExit };
