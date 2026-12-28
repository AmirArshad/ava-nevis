'use strict';

/**
 * A further reporter for `npm run test:js`. Ends the run with an error unless every test that
 * AVANEVIS_REQUIRED_TESTS names, one per line, ran and passed: a test that skips itself, or that was
 * renamed or removed, would else go unnoticed.
 */
module.exports = async function* requiredTestsReporter(events) {
  const missing = new Set((process.env.AVANEVIS_REQUIRED_TESTS ?? '').split('\n').map((name) => name.trim()).filter(Boolean));
  if (missing.size === 0) throw new Error('AVANEVIS_REQUIRED_TESTS names no test.');
  for await (const { type, data } of events) {
    if (type === 'test:pass' && data.skip === undefined && data.todo === undefined) missing.delete(data.name);
  }
  for (const name of missing) {
    process.exitCode = 1;
    yield `::error title=Required test did not pass::${name}\n`;
  }
};
