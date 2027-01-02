'use strict';

/** Loaded with `node -r` before the helper by the Rust tests: they get the Python of the other tests. */

const { pythonCommand } = require('../../js/python-command');

const [python, ...args] = pythonCommand();
if (args.length === 0) process.env.AVANEVIS_PYTHON ??= python;
