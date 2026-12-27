'use strict';

/**
 * Remove the transcript and captions of one attempt of either engine. Once its commit was sent, call this only
 * after a recorded failure proved that nothing was saved.
 */
async function removeAttemptFiles({ fs, cleanupAttemptCaptionsSidecar, candidatePath, captionsCandidatePath, commitDispatched }) {
  await cleanupAttemptCaptionsSidecar(captionsCandidatePath);
  if (!candidatePath) return;
  await fs.promises.rm(candidatePath, { force: true }).catch(() => {});
  if (commitDispatched) {
    // A commit stopped just before its save has already given the captions their final name.
    await fs.promises.rm(candidatePath.replace(/\.md$/, '.captions.json'), { force: true }).catch(() => {});
  }
}

module.exports = { removeAttemptFiles };
