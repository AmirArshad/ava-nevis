'use strict';

const path = require('node:path');
const { runPythonScript } = require('./lib/python-interpreter');

process.exitCode = runPythonScript(path.join(__dirname, 'benchmark_finalization.py'), process.argv.slice(2));
