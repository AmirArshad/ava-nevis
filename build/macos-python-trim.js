'use strict';

/**
 * macOS packaged-Python trim: Tcl/Tk with the stdlib GUI code that needs it, and test suites of packages.
 *
 * Applied by build/prepare-resources.js on every macOS prepare and asserted by
 * scripts/verify-macos-packaged-app.sh. No backend, Parakeet or Speakrs flow
 * imports them, and the Linux and Windows builds already remove both.
 *
 * shortcut: headers and pydoc data stay, extend the rules to match build/linux-python-trim.js when macOS bundle size matters.
 */

const {
  defineTrimRules,
  findPrunableViolations,
  prunePaths,
} = require('./windows-trim-engine');

const MACOS_PYTHON_PRUNE_RULES = defineTrimRules([
  {
    label: 'stdlib Tk GUI, IDLE and turtle',
    dir: 'lib/python3.14',
    names: ['tkinter', 'idlelib', 'turtledemo', 'turtle.py'],
  },
  {
    label: 'Tk extension module',
    dir: 'lib/python3.14/lib-dynload',
    pattern: /^_tkinter\..*\.so$/i,
  },
  {
    label: 'Tcl/Tk shared libraries and script libraries',
    dir: 'lib',
    pattern: /^(?:lib(?:tcl|tk)[\w.]*\.dylib|(?:tcl|tk|itcl|thread)\d[\w.]*)$/i,
  },
  {
    label: 'IDLE launcher',
    dir: 'bin',
    pattern: /^idle3(?:\.\d+)?$/i,
  },
  {
    label: 'site-packages test suites (tests/)',
    dir: 'lib/python3.14/site-packages',
    names: ['tests'],
    kind: 'directory',
    recursive: true,
  },
]);

/** Remove every prunable path. Safe to re-run on a trimmed tree. */
function trimMacOSPackagedPython(pythonDir) {
  return prunePaths(pythonDir, MACOS_PYTHON_PRUNE_RULES);
}

/** Verifier view: human-readable violations (empty when the trim holds). */
function findMacOSPythonTrimViolations(pythonDir) {
  return findPrunableViolations(pythonDir, MACOS_PYTHON_PRUNE_RULES);
}

module.exports = { findMacOSPythonTrimViolations, trimMacOSPackagedPython };
