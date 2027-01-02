'use strict';

/**
 * Keeps the files of an AppImage in place until the last process that runs from them has ended.
 *
 * The AppImage runtime removes its mount as soon as nobody has the reading end of one pipe open. The main process
 * gets that pipe, but Electron closes it in its helpers, and some of them end a little later. One that then needs a
 * page of its program that was not read yet is ended with SIGBUS. So a small shell of the system, which runs from
 * outside the mount, has the pipe open too. It sleeps until the app has ended, in whatever way, and lets go when no
 * process uses a file of the mount any more. The app never waits for it.
 */

const childProcess = require('child_process');
const fs = require('fs');

// The input ends with the app. `maps` names the program and the libraries of each process.
const HOLD_SCRIPT = 'read -r _; while grep -qsF -- "$1/" /proc/[0-9]*/maps; do sleep 0.2; done';

/** Pipes from outside that this process reads: of its own pipes it has both ends. */
function findInheritedPipes(fdDir = '/proc/self/fd') {
  const pipes = new Map();
  for (const name of fs.readdirSync(fdDir)) {
    const fd = Number(name);
    let target;
    try {
      target = fs.readlinkSync(`${fdDir}/${name}`);
    } catch (_error) {
      continue; // The one that read the folder.
    }
    if (fd > 2 && target.startsWith('pipe:')) pipes.set(target, [...(pipes.get(target) || []), fd]);
  }
  return [...pipes.values()].filter((fds) => fds.length === 1).flat();
}

function getMountDir({ platform, env, resourcesPath }) {
  if (platform !== 'linux' || !env.APPIMAGE || !env.APPDIR) return null;
  // Another AppImage may have started this app, and then the two names are about that one.
  if (!resourcesPath.startsWith(`${env.APPDIR}/`)) return null;
  return fs.realpathSync(env.APPDIR);
}

/** Call it before anything that can end the app. Without the shell the app works as before. */
function holdAppImageMount({
  platform = process.platform,
  env = process.env,
  resourcesPath = process.resourcesPath || '',
  spawn = childProcess.spawn,
} = {}) {
  try {
    const mountDir = getMountDir({ platform, env, resourcesPath });
    if (!mountDir) return null;
    const child = spawn('/bin/sh', ['-c', HOLD_SCRIPT, 'avanevis-mount', mountDir], {
      cwd: '/',
      detached: true,
      // The paths of the AppImage would load libraries from the mount.
      env: { PATH: '/usr/bin:/bin' },
      stdio: ['pipe', 'ignore', 'ignore', ...findInheritedPipes()],
    });
    child.on('error', (error) => console.warn('The AppImage mount is not held:', error.message));
    child.stdin?.on('error', () => {});
    child.unref();
    return child;
  } catch (error) {
    console.warn('The AppImage mount is not held:', error?.message || error);
    return null;
  }
}

module.exports = { findInheritedPipes, holdAppImageMount };
