'use strict';

const { interpreters, whyNot } = require('../../scripts/lib/python-interpreter');

let found;

/** The Python of the test scripts as [command, ...arguments]. A bare `python3` can be another one that does not start. */
function pythonCommand() {
  found ??= interpreters().find((interpreter) => !whyNot(interpreter, 'import sys'));
  if (!found) throw new Error('These tests need Python 3.');
  return [found.command, ...found.args];
}

module.exports = { pythonCommand };
