'use strict';

// The facts of a download that the page shows before it starts: exact bytes, sources and licences.
// They are read from the same pinned files that the set-up downloads, and only describe the download.
// A status puts them in `downloadFacts`; null means that there is no download to describe.

const { getSavedBytes } = require('./download-parts');
const { getModelMirror } = require('./model-mirrors');

const PART_KINDS = { model: 'model', vad: 'vad', runtime: 'runtime', wheel: 'runtime', language: 'language' };
const PART_ORDER = ['model', 'vad', 'runtime', 'language'];

function leadsTo(pathname, repository, revision) {
  return Boolean(repository) && pathname.includes(`/${repository}/`) && (!revision || pathname.includes(`/${revision}/`));
}

/** Who serves this address. A repository is named only when the address leads to it. */
function describeSource(url, { repository = null, revision = null, version = null }) {
  const { hostname: host, pathname } = new URL(url);
  const mirror = getModelMirror(repository, revision);
  if (mirror && leadsTo(pathname, mirror.repository, mirror.revision)) {
    return { role: 'copy', host, repository: mirror.repository, revision: mirror.revision, version: null };
  }
  if (repository && !leadsTo(pathname, repository, revision)) {
    return { role: 'original', host, repository: null, revision: null, version: null };
  }
  return { role: 'original', host, repository, revision, version };
}

const withoutPackageVersion = (source) => (source.repository ? source : { ...source, version: null });

function buildDownloadFacts(files, { upperBound = false } = {}) {
  const parts = new Map();
  for (const file of files) {
    const kind = PART_KINDS[file.kind];
    if (!kind || !file.urls.length) {
      throw new Error('A pinned file has no known kind or no address.');
    }
    const sources = file.urls.map((url) => describeSource(url, file));
    const bytes = Number.isSafeInteger(file.sizeBytes) && file.sizeBytes > 0 ? file.sizeBytes : null;
    // Packages have no repository: those from one host are one part, whatever their versions are.
    const shared = sources.map(withoutPackageVersion);
    const key = JSON.stringify([kind, shared]);
    let part = parts.get(key);
    if (part) {
      part.bytes = part.bytes === null || bytes === null ? null : part.bytes + bytes;
      part.fileCount += 1;
      part.sources = shared;
    } else {
      part = { kind, bytes, fileCount: 1, sources, licenses: [], licensesConfirmed: true };
      parts.set(key, part);
    }
    if (typeof file.license === 'string' && file.license.trim() && !part.licenses.includes(file.license)) {
      part.licenses.push(file.license);
    }
    if (file.licenseConfirmed === false) {
      part.licensesConfirmed = false;
    }
  }
  const ordered = [...parts.values()].sort((a, b) => PART_ORDER.indexOf(a.kind) - PART_ORDER.indexOf(b.kind));
  const totalBytes = ordered.some((part) => part.bytes === null)
    ? null
    : ordered.reduce((sum, part) => sum + part.bytes, 0);
  return { totalBytes, upperBound: Boolean(upperBound && totalBytes), parts: ordered };
}

/**
 * The facts of the files that `listFiles` returns: { kind, sizeBytes, urls, license, repository, revision,
 * version }, with the addresses in the order the set-up asks them. `upperBound` says that files on the
 * device may be kept. A file with `licenseConfirmed: false` has a licence text that is not from a record
 * of its own. With `userDataDir`, `savedBytes` says how much of it an earlier download left here, when there is any.
 * A fault gives null: a status never fails because of its facts.
 */
function describeDownload(listFiles, { userDataDir = null, fsModule, ...options } = {}) {
  try {
    const files = listFiles();
    const savedBytes = getSavedBytes({ userDataDir, files, fsModule });
    return { ...buildDownloadFacts(files, options), ...(savedBytes > 0 ? { savedBytes } : {}) };
  } catch (_error) {
    return null;
  }
}

/** `facts` with those of `more`, which is downloaded with it. An unknown size stays unknown. */
function joinDownloadFacts(facts, more) {
  if (!facts || !more) return facts || more;
  const known = facts.totalBytes !== null && more.totalBytes !== null;
  const savedBytes = (facts.savedBytes || 0) + (more.savedBytes || 0);
  return { ...facts, ...(savedBytes > 0 ? { savedBytes } : {}), totalBytes: known ? facts.totalBytes + more.totalBytes : null, parts: [...facts.parts, ...more.parts] };
}

/** The free space that is still needed when a part of the download is here already. */
function withoutSavedBytes(requiredBytes, facts) {
  return Math.max(0, requiredBytes - (facts?.savedBytes || 0));
}

/** The speaker models are one pack: a set-up keeps all of its files or downloads them all. */
function describeSpeakerDownload({ model, packCache, userDataDir = null, fsModule }) {
  const { modelPack, revision } = packCache.artifact;
  return describeDownload(() => modelPack.files.map((file) => ({
    kind: 'model',
    sha256: file.sha256,
    sizeBytes: file.sizeBytes,
    urls: file.downloadUrls || [file.downloadUrl],
    repository: model.sourceRepo,
    revision,
    license: model.license,
  })), { upperBound: packCache.valid, userDataDir, fsModule });
}

/** The model files that are still missing, and the runtime archives when `runtimeArtifact` is given. */
function describeSummaryDownload({
  source, modelFiles, runtimeArtifact = null, mayKeepFiles, userDataDir = null, fsModule,
}) {
  const facts = describeDownload(() => [
    ...modelFiles.map((file) => ({
      kind: 'model',
      sha256: file.sha256,
      sizeBytes: file.sizeBytes,
      urls: [file.downloadUrl],
      repository: source.repo,
      revision: source.revision,
      license: source.license,
    })),
    ...(runtimeArtifact ? runtimeArtifact.artifacts : []).map((archive) => ({
      kind: 'runtime',
      sha256: archive.sha256,
      sizeBytes: archive.sizeBytes,
      urls: [archive.downloadUrl],
      repository: runtimeArtifact.repository,
      version: runtimeArtifact.version,
      license: archive.license,
    })),
  ], { upperBound: mayKeepFiles, userDataDir, fsModule });
  // Rules of the maker for the use of the model, which a person sees before the download.
  return facts && source.rulesUrl ? { ...facts, rulesUrl: source.rulesUrl } : facts;
}

module.exports = {
  describeDownload, describeSpeakerDownload, describeSummaryDownload, joinDownloadFacts, withoutSavedBytes,
};
