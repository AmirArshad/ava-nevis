'use strict';

/** What a cold start gave. A start that never finished has no time: the wait would go into the median. */
function coldStartOutcome({ domOk, hasRecordBtn }, { initDone, initDoneEpochMs }, startEpochMs) {
  return {
    outcome: domOk && hasRecordBtn && initDone ? 'success' : 'failed',
    appInitCompleteMs: initDone ? Math.max(0, initDoneEpochMs - startEpochMs) : null,
  };
}

/** 1 when a trial failed, so that a report without results is not taken for a good run. */
const exitCodeOf = (trials) => (trials.every((trial) => trial.outcome === 'success') ? 0 : 1);

module.exports = { coldStartOutcome, exitCodeOf };
