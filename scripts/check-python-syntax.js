'use strict';

/** Cross-platform wrapper for scripts/check_python_syntax.py. */

const path = require('node:path');
const { runPythonScript } = require('./lib/python-interpreter');

process.exitCode = runPythonScript(path.join(__dirname, 'check_python_syntax.py'));
