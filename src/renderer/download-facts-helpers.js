// The words of a download, from the facts main sends about it (`downloadFacts`): exact size, hosts,
// pinned sources and licences. Nothing here types a size, a host or a licence of a real file.

(function initDownloadFactsHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }

  root.downloadFactsHelpers = factory();
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildDownloadFactsHelpers() {
  'use strict';

  const SIZE_UNAVAILABLE_TEXT = 'Download size unavailable';
  const DETAILS_LABEL = 'Download details';
  const NOTICES_LABEL = 'Open third-party notices';
  const PART_LABELS = Object.freeze({ model: 'Model', vad: 'Voice detection', runtime: 'Runtime' });
  // Display names for the licence strings of the lock and catalog files. Others are shown as they are.
  const LICENSE_NAMES = Object.freeze({
    'CC-BY-4.0': 'CC BY 4.0',
    'Apache-2.0': 'Apache 2.0',
    'apache-2.0': 'Apache 2.0',
    'MIT License': 'MIT',
    'BSD-3-Clause': 'BSD 3-Clause',
    'BSD 3-Clause License': 'BSD 3-Clause',
    '3-Clause BSD License': 'BSD 3-Clause',
    'BSD-2-Clause': 'BSD 2-Clause',
    'ISC License': 'ISC',
    'LicenseRef-NVIDIA-Proprietary': 'NVIDIA proprietary',
    'NVIDIA Software License Agreement (wheel LICENSE.txt)': 'NVIDIA Software License Agreement',
    'MIT + CC-BY-4.0 + Apache-2.0 (see pack ATTRIBUTION.md)': 'MIT, CC BY 4.0 and Apache 2.0',
    'MIT; LLVM OpenMP Apache-2.0 WITH LLVM-exception': 'MIT, Apache 2.0 with LLVM exception',
    'llama.cpp MIT; ai-dock build scripts MIT': 'MIT',
  });
  // Some packages record a whole licence text where the others record a name.
  const LONGEST_LICENSE_NAME = 60;
  const LISTED_LICENSES = 8;

  const isByteCount = (value) => Number.isSafeInteger(value) && value >= 0;
  const groupDigits = (value) => String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const exactBytes = (bytes) => `${groupDigits(bytes)} ${bytes === 1 ? 'byte' : 'bytes'}`;

  /** A transfer size counted in thousands, or null when `bytes` is not a byte count. */
  function formatDownloadSize(bytes) {
    if (!isByteCount(bytes)) return null;
    if (bytes === 0) return '0 bytes';
    const kilobytes = Math.max(1, Math.round(bytes / 1e3));
    if (kilobytes < 1000) return `${kilobytes} KB`;
    const megabytes = Math.round(bytes / 1e5) / 10;
    if (megabytes < 1000) return `${megabytes} MB`;
    return `${Math.round(bytes / 1e7) / 100} GB`;
  }

  /** `1.01 GB (1,006,809,760 bytes)`, or null. */
  function formatDownloadSizeExact(bytes) {
    if (!isByteCount(bytes)) return null;
    return bytes === 0 ? '0 bytes' : `${formatDownloadSize(bytes)} (${exactBytes(bytes)})`;
  }

  /** The total of a download for use inside a sentence, or null when it is not known. */
  function formatDownloadTotal(facts) {
    const size = formatDownloadSizeExact(facts?.totalBytes);
    if (size === null) return null;
    return facts.upperBound === true ? `up to ${size}` : size;
  }

  function licenseName(license) {
    const text = String(license);
    if (Object.hasOwn(LICENSE_NAMES, text)) return LICENSE_NAMES[text];
    return text.length > LONGEST_LICENSE_NAME || /[\r\n]/.test(text) ? 'other terms' : text;
  }

  // Names that nobody has confirmed for this very item are not shown; the part reads as one without any.
  const licensesOf = (part) => (part.licensesConfirmed === true ? [...new Set((part.licenses || []).map(licenseName))] : []);
  const isPackageGroup = (part) => part.kind === 'runtime' && part.fileCount > 1;

  function describeTotal(facts) {
    const bytes = facts?.totalBytes;
    if (!isByteCount(bytes)) {
      return { text: SIZE_UNAVAILABLE_TEXT, label: SIZE_UNAVAILABLE_TEXT, exact: '' };
    }
    const label = `${facts.upperBound === true ? 'Download up to' : 'Download'} ${formatDownloadSize(bytes)}`;
    const exact = bytes === 0 ? '' : exactBytes(bytes);
    return { text: exact ? `${label} (${exact})` : label, label, exact };
  }

  function describeBreakdown(facts, parts) {
    // Sizes of parts beside an unknown total would read as a partial sum.
    if (parts.length < 2 || !isByteCount(facts.totalBytes) || !parts.every((part) => isByteCount(part.bytes))) {
      return '';
    }
    return parts.map((part) => `${PART_LABELS[part.kind] || part.kind} ${formatDownloadSize(part.bytes)}`).join(' · ');
  }

  /**
   * One line for each distinct pair of the host asked first and the licences. With several lines,
   * each starts with the parts it stands for.
   */
  function describeSourceLines(parts) {
    const pairs = new Map();
    for (const part of parts) {
      const host = part.sources?.[0]?.host || '';
      const licenses = licensesOf(part);
      const key = JSON.stringify([host, licenses]);
      const pair = pairs.get(key) || { host, licenses, packages: 0, labels: new Set() };
      pair.labels.add(PART_LABELS[part.kind] || part.kind);
      if (isPackageGroup(part)) pair.packages += part.fileCount;
      pairs.set(key, pair);
    }
    return [...pairs.values()].map(({ host, licenses, packages, labels }) => [
      pairs.size > 1 ? [...labels].join(', ') : '',
      host,
      packages ? `${packages} packages` : '',
      licenses.length > 3 ? 'several licenses' : licenses.join(', '),
    ].filter(Boolean).join(' · '));
  }

  function describeSource(source, index) {
    let lead = 'From ';
    if (index > 0) lead = source.role === 'original' ? 'Original: ' : 'Also from ';
    else if (source.role === 'copy') lead = "From AvaNevis's copy · ";
    const where = [source.host, source.repository].filter(Boolean).join(' · ');
    let pin = null;
    if (source.revision) pin = ['revision', source.revision];
    else if (source.version) pin = ['version', source.version];
    return pin ? { text: `${lead}${where} · ${pin[0]} `, code: pin[1] } : { text: `${lead}${where}`, code: '' };
  }

  function describeLicenses(licenses) {
    if (!licenses.length) return 'License: see third-party notices';
    const more = licenses.length - LISTED_LICENSES;
    const listed = licenses.slice(0, LISTED_LICENSES).join(', ');
    return `License: ${listed}${more > 0 ? `, and ${more} more` : ''}`;
  }

  /** `code` is the pinned identifier that ends a line, shown in the fixed-width type. */
  function describePart(part) {
    const size = isByteCount(part.bytes) ? exactBytes(part.bytes) : 'size unavailable';
    let noun = isPackageGroup(part) ? 'package' : 'file';
    if (part.fileCount !== 1) noun += 's';
    const licenses = licensesOf(part);
    return {
      heading: `${PART_LABELS[part.kind] || part.kind}: ${size}, ${part.fileCount} ${noun}`,
      lines: [...(part.sources || []).map(describeSource), { text: describeLicenses(licenses), code: '' }],
    };
  }

  /**
   * Every text of the block of one download, as plain data.
   * @param {object|null|undefined} facts A `downloadFacts` value. Missing reads as `null`.
   */
  function describeDownloadFacts(facts) {
    const parts = Array.isArray(facts?.parts) ? facts.parts : [];
    return {
      total: describeTotal(facts),
      breakdown: facts ? describeBreakdown(facts, parts) : '',
      sources: describeSourceLines(parts),
      parts: parts.map(describePart),
      rulesUrl: facts?.rulesUrl || '',
      detailsLabel: DETAILS_LABEL,
      noticesLabel: NOTICES_LABEL,
    };
  }

  return {
    SIZE_UNAVAILABLE_TEXT,
    describeDownloadFacts,
    formatDownloadSize,
    formatDownloadSizeExact,
    formatDownloadTotal,
    licenseName,
  };
}));
