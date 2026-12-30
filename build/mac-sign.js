'use strict';

const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { promisify } = require('node:util');

const {
  writeSpeakrsPackagedIntegrityManifest,
} = require('./prepare-resources');
const {
  inspectPackagedSpeakrsLayout,
} = require('../src/ai-addon/speakrs-cli-integrity');
const { inspectPackagedTinyAsrCli, writeTinyAsrIntegrityManifest } = require('../src/ai-addon/tinyasr-cli-integrity');

const { isMachOFile } = require('../scripts/verify-parakeet-base-runtime');

const execFileAsync = promisify(execFile);

// Each signature waits for a timestamp from Apple, not for this computer.
const SIGNATURES_AT_ONCE = 6;

/**
 * True for a data file in a Resources folder of the app. @electron/osx-sign signs every file that is not text,
 * each with a timestamp from Apple. Only code needs that: the signature of the bundle covers its data files.
 *
 * @param {string} appPath
 * @param {string} filePath
 */
function isSealedDataFile(appPath, filePath) {
  return path.relative(appPath, filePath).split(path.sep).includes('Resources')
    && fs.statSync(filePath).isFile()
    && !isMachOFile(filePath);
}

/**
 * Build arguments to re-seal only the top-level macOS .app bundle after
 * updating Contents/Resources/bin/speakrs-integrity.json post-codesign.
 * Intentionally omits --deep so signed nested helpers/dylibs keep their seals
 * and per-component entitlements intact.
 *
 * @param {object} opts
 * @param {Function} [opts.optionsForFile]
 * @returns {string[]}
 */
function buildOuterBundleResealArgs(opts) {
  if (!opts || typeof opts.app !== 'string' || !opts.app) {
    throw new Error('buildOuterBundleResealArgs: opts.app path is required');
  }
  const identity = typeof opts.identity === 'string' && opts.identity.trim()
    ? opts.identity.trim()
    : '-';

  const perFileOptions = typeof opts.optionsForFile === 'function'
    ? (opts.optionsForFile(opts.app) || {})
    : {};

  const args = ['--sign', identity, '--force'];
  if (opts.keychain) {
    args.push('--keychain', opts.keychain);
  }

  if (perFileOptions.requirements) {
    if (perFileOptions.requirements.charAt(0) === '=') {
      args.push(`-r${perFileOptions.requirements}`);
    } else {
      args.push('--requirements', perFileOptions.requirements);
    }
  }

  if (perFileOptions.timestamp) {
    args.push(`--timestamp=${perFileOptions.timestamp}`);
  } else if (identity !== '-') {
    args.push('--timestamp');
  }

  const signatureFlags = [];
  if (Array.isArray(perFileOptions.signatureFlags)) {
    signatureFlags.push(...perFileOptions.signatureFlags);
  } else if (typeof perFileOptions.signatureFlags === 'string' && perFileOptions.signatureFlags.trim()) {
    signatureFlags.push(...perFileOptions.signatureFlags.split(',').map((flag) => flag.trim()).filter(Boolean));
  }
  if (perFileOptions.hardenedRuntime) {
    signatureFlags.push('runtime');
  }
  if (signatureFlags.length > 0) {
    args.push('--options', [...new Set(signatureFlags)].join(','));
  }

  if (Array.isArray(perFileOptions.additionalArguments) && perFileOptions.additionalArguments.length > 0) {
    args.push(...perFileOptions.additionalArguments);
  }

  const entitlements = perFileOptions.entitlements || opts.entitlements;
  if (entitlements) {
    args.push('--entitlements', entitlements);
  }

  args.push(opts.app);
  return args;
}

/**
 * Recompute Contents/Resources/bin/speakrs-integrity.json for the signed
 * darwin arm64 speakrs-cli binary without mutating any Mach-O executable.
 *
 * @param {string} appPath
 * @returns {{ manifestPath: string, resourcesPath: string }}
 */
function refreshMacOSSpeakrsIntegrity(appPath) {
  if (!appPath || typeof appPath !== 'string') {
    throw new Error('refreshMacOSSpeakrsIntegrity: appPath is required');
  }
  const resourcesPath = path.join(appPath, 'Contents', 'Resources');
  const binDir = path.join(resourcesPath, 'bin');
  const manifestPath = writeSpeakrsPackagedIntegrityManifest(binDir, 'darwin');
  const inspection = inspectPackagedSpeakrsLayout({
    platform: 'darwin',
    resourcesPath,
  });
  if (!inspection.ok) {
    throw new Error(
      `refreshMacOSSpeakrsIntegrity: packaged darwin Speakrs check failed (${inspection.kind}): ${inspection.reason}`,
    );
  }
  return { manifestPath, resourcesPath };
}

/**
 * Code files in Contents/Resources that no nested bundle holds, so that their order does not matter. A file reached
 * through a link is left out: another path leads to the same file.
 *
 * @param {string} appPath
 * @param {string[]} filePaths
 */
function listIndependentCode(appPath, filePaths) {
  const realAppPath = fs.realpathSync(appPath);
  return [...new Set(filePaths)].filter((filePath) => {
    const relative = path.relative(appPath, filePath);
    return relative.startsWith(path.join('Contents', 'Resources') + path.sep)
      && !/\.(app|appex|bundle|framework|plugin|xpc)(\/|$)/i.test(relative.split(path.sep).join('/'))
      && fs.realpathSync(filePath) === path.join(realAppPath, relative);
  });
}

/**
 * Signs the independent code files of the app, several at once, with the arguments that @electron/osx-sign would use.
 * After a failure no further file is started, the running ones end, and the first error is thrown.
 *
 * @param {object} opts the options of electron-builder for @electron/osx-sign
 * @param {string[]} filePaths
 * @returns {Promise<Set<string>>} the signed files
 */
async function signIndependentCode(opts, filePaths) {
  // Without these two @electron/osx-sign uses defaults of its own, so such a file stays with it.
  const files = listIndependentCode(opts.app, filePaths).filter((filePath) => {
    const { entitlements, hardenedRuntime } = opts.optionsForFile?.(filePath) || {};
    return typeof entitlements === 'string' && hardenedRuntime !== undefined;
  });
  const started = Date.now();
  const waiting = [...files];
  const errors = [];
  const signNext = async () => {
    while (waiting.length > 0 && errors.length === 0) {
      const args = buildOuterBundleResealArgs({ ...opts, app: waiting.shift() });
      try {
        await runWithRetry(() => execFileAsync('codesign', args, { maxBuffer: 1024 * 1024 * 16 }));
      } catch (error) {
        errors.push(error);
      }
    }
  };
  await Promise.all(Array.from({ length: SIGNATURES_AT_ONCE }, signNext));
  if (errors.length > 0) throw errors[0];
  console.log(`mac-sign: signed ${files.length} independent code files, ${SIGNATURES_AT_ONCE} at once, in ${Math.round((Date.now() - started) / 1000)} s.`);
  return new Set(files);
}

async function runWithRetry(fn, { retries = 3, delayMs = 5000 } = {}) {
  let lastError;
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (attempt < retries) {
        // Mostly Apple's timestamp service, which can be busy.
        console.warn(`mac-sign: try ${attempt} of ${retries} failed, trying again: ${error.stderr || error.message}`);
        await new Promise((resolve) => setTimeout(resolve, delayMs * attempt));
      }
    }
  }
  throw lastError;
}

/**
 * Custom electron-builder mac.sign hook:
 * 1. Signs the code files that no nested bundle holds, several at once.
 * 2. Signs the rest, the nested bundles and then the .app via @electron/osx-sign, one by one from the inside out,
 *    without the data files.
 * 3. Refreshes speakrs-integrity.json and tinyasr-integrity.json in Contents/Resources/bin against the signed programs.
 * 4. Re-seals only the outer .app bundle so CodeResources covers the updated manifests
 *    before electron-builder invokes notarization.
 *
 * @param {object} opts
 */
async function sign(opts) {
  const osxSign = await import('@electron/osx-sign');
  const signAsync = osxSign.signAsync || (osxSign.default && osxSign.default.signAsync);
  if (typeof signAsync !== 'function') {
    throw new Error('mac-sign: @electron/osx-sign signAsync export is unavailable');
  }
  // One function: osx-sign 1.3.3 silently drops a list.
  const ignore = (filePath) => Boolean(opts.ignore?.(filePath)) || isSealedDataFile(opts.app, filePath);
  const files = [...await osxSign.walkAsync(path.join(opts.app, 'Contents')), ...(opts.binaries || [])];
  const signed = await signIndependentCode(opts, files.filter((filePath) => !ignore(filePath)));
  await runWithRetry(() => signAsync({ ...opts, ignore: (filePath) => signed.has(filePath) || ignore(filePath) }));

  refreshMacOSSpeakrsIntegrity(opts.app);
  writeTinyAsrIntegrityManifest(path.join(opts.app, 'Contents', 'Resources', 'bin'), 'darwin');

  const resealArgs = buildOuterBundleResealArgs(opts);
  await execFileAsync('codesign', resealArgs, { maxBuffer: 1024 * 1024 * 16 });
  await execFileAsync('codesign', ['--verify', '--deep', '--strict', '--verbose=2', opts.app], {
    maxBuffer: 1024 * 1024 * 16,
  });

  const inspection = inspectPackagedSpeakrsLayout({
    platform: 'darwin',
    resourcesPath: path.join(opts.app, 'Contents', 'Resources'),
  });
  if (!inspection.ok) {
    throw new Error(
      `mac-sign: post-reseal Speakrs integrity check failed (${inspection.kind}): ${inspection.reason}`,
    );
  }
  const tinyAsr = inspectPackagedTinyAsrCli({
    platform: 'darwin',
    resourcesPath: path.join(opts.app, 'Contents', 'Resources'),
  });
  if (!tinyAsr.ok) {
    throw new Error(`mac-sign: post-reseal TinyASR integrity check failed: ${tinyAsr.reason}`);
  }
}

module.exports = Object.assign(sign, {
  buildOuterBundleResealArgs,
  default: sign,
  isSealedDataFile,
  listIndependentCode,
  refreshMacOSSpeakrsIntegrity,
  sign,
});
