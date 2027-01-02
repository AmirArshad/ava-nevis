(function initFormatters(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }

  root.formatters = factory();
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildFormatters() {
  // Elapsed recording clock: MM:SS until one hour, then H:MM:SS.
  function formatElapsedDuration(totalSeconds) {
    const secondsTotal = Math.max(0, Math.floor(Number(totalSeconds) || 0));
    const hours = Math.floor(secondsTotal / 3600);
    const minutes = Math.floor((secondsTotal % 3600) / 60);
    const seconds = secondsTotal % 60;
    if (hours > 0) {
      return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
    }
    return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }

  const DATE_AND_TIME = { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' };
  const DAY = { month: 'short', day: 'numeric' };
  const DAY_AND_YEAR = { month: 'short', day: 'numeric', year: 'numeric' };
  const dateFormats = new Map();

  /**
   * The format of date.toLocaleString('en-US', options) for a list: `options` is one of a few constants.
   * Setting up a format costs far more than using it, so the rows drawn in one go share it.
   * It is dropped right after, because it would keep the time zone it was made in.
   */
  function shareDateFormat(options) {
    if (!dateFormats.has(options)) {
      if (dateFormats.size === 0) void Promise.resolve().then(() => dateFormats.clear());
      dateFormats.set(options, new Intl.DateTimeFormat('en-US', options));
    }
    return dateFormats.get(options);
  }

  function formatEnglishDate(date, options) {
    return Number.isNaN(date.getTime()) ? String(date) : shareDateFormat(options).format(date);
  }

  /** "14 Dec", and "14 Dec 2026" with DAY_AND_YEAR. */
  function formatDayFirst(date, options) {
    const parts = new Map(shareDateFormat(options).formatToParts(date).map(({ type, value }) => [type, value]));
    return ['day', 'month', 'year'].map((type) => parts.get(type)).filter(Boolean).join(' ');
  }

  // Format date helper
  function formatDate(dateString) {
    return formatEnglishDate(new Date(dateString), DATE_AND_TIME);
  }

  /** The day with its year, as in "14 Dec 2026". Empty for a date that cannot be read. */
  function formatDayMonthYear(dateString) {
    const date = new Date(dateString || NaN);
    return Number.isNaN(date.getTime()) ? '' : formatDayFirst(date, DAY_AND_YEAR);
  }

  /** "29 Dec 2026, 10:00". Empty for a date that cannot be read. */
  function formatDayMonthYearAndTime(dateString) {
    return [formatDayMonthYear(dateString), formatRecordingTime(dateString)].filter(Boolean).join(', ');
  }

  /**
   * A stored length is minutes and seconds, and its minutes grow past 59: "62:03" becomes "1:02:03". The library
   * stores 0:00 for a length it could not find out. No recording is that short, so this gives nothing for it.
   */
  function formatRecordingLength(duration) {
    const text = String(duration == null ? '' : duration).trim();
    if (!/[^0:]/.test(text)) return '';
    const [, minutes, seconds] = /^(\d+):(\d{2})$/.exec(text) || [];
    if (Number(minutes) < 60 || minutes === undefined) return text;
    return formatElapsedDuration(Number(minutes) * 60 + Number(seconds));
  }

  // Compact, Notion-style relative date for the meeting list
  function formatRelativeDate(dateString) {
    const date = new Date(dateString);
    if (Number.isNaN(date.getTime())) return '';
    const now = new Date();
    const diffMs = now - date;
    const diffSec = Math.floor(diffMs / 1000);
    const diffMin = Math.floor(diffSec / 60);
    const diffHr = Math.floor(diffMin / 60);
    const diffDay = Math.floor(diffHr / 24);

    // A clock that is a little behind is no news. A later date is shown as it is.
    if (diffSec < 60 && diffSec >= -60) return 'just now';
    if (diffSec < 0) {
      return formatDayFirst(date, date.getFullYear() === now.getFullYear() ? DAY : DAY_AND_YEAR);
    }
    if (diffMin < 60) return `${diffMin}m ago`;
    if (diffHr < 24) return `${diffHr}h ago`;
    if (diffDay < 7) return `${diffDay}d ago`;

    const sameYear = date.getFullYear() === now.getFullYear();
    return formatDayFirst(date, sameYear ? DAY : DAY_AND_YEAR);
  }

  const TIME_OF_DAY = { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' };

  /** "Today · 10:15", "Yesterday · 16:20", "14 Dec · 10:15", with the year for another year. */
  function formatRecordingDate(dateString, now = new Date()) {
    const date = new Date(dateString || NaN);
    if (Number.isNaN(date.getTime())) return '';
    const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    if (date.toDateString() === now.toDateString()) return 'Today';
    if (date.toDateString() === yesterday.toDateString()) return 'Yesterday';
    return formatDayFirst(date, date.getFullYear() === now.getFullYear() ? DAY : DAY_AND_YEAR);
  }

  /** The time of day of a recording, as in "09:30". */
  function formatRecordingTime(dateString) {
    const date = new Date(dateString || NaN);
    return Number.isNaN(date.getTime()) ? '' : shareDateFormat(TIME_OF_DAY).format(date);
  }

  function formatRecordingDay(dateString, now = new Date()) {
    return [formatRecordingDate(dateString, now), formatRecordingTime(dateString)].filter(Boolean).join(' · ');
  }

  /** The seconds of a stored length such as "24:16" or "1:02:03", and 0 for one that is not known. */
  function readRecordingLength(duration) {
    const text = String(duration == null ? '' : duration).trim();
    return /^\d+(?::\d{1,2}){1,2}$/.test(text) ? text.split(':').reduce((total, part) => total * 60 + Number(part), 0) : 0;
  }

  /** The length as a row of a list shows it: "45 s", "24 min", "1 h 12". The opened recording has the exact one. */
  function formatShortLength(duration) {
    const seconds = readRecordingLength(duration);
    if (!seconds) return '';
    if (seconds < 60) return `${seconds} s`;
    const minutes = Math.round(seconds / 60);
    return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, '0')}`;
  }

  /** The length in words, because a screen reader reads "24:16" as a time of day or without units. */
  function formatSpokenLength(duration) {
    const total = readRecordingLength(duration);
    const parts = [[Math.floor(total / 3600), 'hour'], [Math.floor(total / 60) % 60, 'minute'], [total % 60, 'second']];
    return parts.filter(([count]) => count).map(([count, unit]) => `${count} ${unit}${count === 1 ? '' : 's'}`).join(' ');
  }

  function formatStatusLabel(status) {
    const labels = {
      notConfigured: 'Not configured',
      needsAccount: 'Needs account',
      downloading: 'Downloading',
      validating: 'Validating',
      ready: 'Ready',
      error: 'Error',
      needsRepair: 'Needs repair',
      unsupported: 'Unsupported',
    };
    return labels[status] || 'Unknown';
  }

  const MEMORY_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];
  // Files, downloads and free space count in thousands: MB with one decimal place, GB and TB with two.
  const BYTE_UNITS = [['B', 1], ['KB', 1], ['MB', 10], ['GB', 100], ['TB', 100]];

  function formatDecimalBytes(bytes, round) {
    const value = Number(bytes) || 0;
    if (value <= 0) return '0 MB';
    let unit = 0;
    let unitBytes = 1;
    // Rounded with whole numbers: 670.1 MB must not become 670.2 MB because of a binary fraction.
    let amount = round(value);
    // A number that rounds to 1,000 is one of the next unit: 999,999 bytes are 1 MB.
    while (unit < BYTE_UNITS.length - 1 && amount >= 1000) {
      unit += 1;
      unitBytes *= 1000;
      const scale = BYTE_UNITS[unit][1];
      amount = round(value / (unitBytes / scale)) / scale;
    }
    return `${amount} ${BYTE_UNITS[unit][0]}`;
  }

  /** The one way to write a size, so the same file or download has the same number everywhere. */
  function formatBytes(bytes) {
    return formatDecimalBytes(bytes, Math.round);
  }

  /** Memory (RAM, VRAM, unified memory) stays in binary units (1 GiB = 1,024³ bytes). */
  function formatMemoryBytes(bytes) {
    let size = Number(bytes) || 0;
    if (size <= 0) return '0 MB';
    let unit = 0;
    while (size >= 1024 && unit < MEMORY_UNITS.length - 1) {
      size /= 1024;
      unit += 1;
    }
    return `${size.toFixed(unit >= 3 ? 1 : 0)} ${MEMORY_UNITS[unit]}`;
  }

  /** For free space that is needed or must be freed: rounded up, so the amount named is always enough. */
  function formatBytesRoundedUp(bytes) {
    return formatDecimalBytes(bytes, Math.ceil);
  }

  function formatCompactBytesForProgress(bytes) {
    return Number(bytes) > 0 ? formatBytes(bytes) : '0 B';
  }

  function formatSpeedForProgress(speedBytesPerSec) {
    const speed = Number(speedBytesPerSec);
    if (!Number.isFinite(speed) || speed <= 0) return '';
    const kb = 1000;
    const mb = kb * 1000;
    const gb = mb * 1000;
    if (speed < kb) return `${Math.round(speed)} B/s`;
    if (speed < mb) return `${Math.round(speed / kb)} KB/s`;
    if (speed < gb) return `${(speed / mb).toFixed(1)} MB/s`;
    return `${(speed / gb).toFixed(2)} GB/s`;
  }

  function formatEtaForProgress(etaSeconds) {
    if (etaSeconds == null || etaSeconds === '') return '';
    const value = Number(etaSeconds);
    if (!Number.isFinite(value) || value < 0) return '';
    if (value < 1) return '< 1s left';
    const total = Math.round(value);
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const seconds = total % 60;
    if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m left` : `${hours}h left`;
    if (minutes > 0) return seconds > 0 ? `${minutes}m ${seconds}s left` : `${minutes}m left`;
    return `${seconds}s left`;
  }

  const PAUSED_TEXT = 'Paused. Resume where you left off.';
  /** The same after a restart of the app, or when something else stopped the download. */
  const SAVED_TEXT = 'Your progress was saved. Resume where you left off.';

  /** "268 of 669 MB", with both units when they differ. '' without a total. */
  function formatSavedAmount(savedBytes, totalBytes) {
    if (!(totalBytes > 0) || !(savedBytes >= 0)) return '';
    const [saved, savedUnit] = formatBytes(Math.min(savedBytes, totalBytes)).split(' ');
    const [total, unit] = formatBytes(totalBytes).split(' ');
    return `${saved}${savedUnit === unit ? '' : ` ${savedUnit}`} of ${total} ${unit}`;
  }

  /** What is saved of a download that nobody continued yet: the sentence and the amount. */
  const describeSavedPart = (savedBytes, totalBytes) => `${SAVED_TEXT} ${formatSavedAmount(savedBytes, totalBytes)}`.trim();

  /** What a running download says when it goes on, or had to start again. Otherwise ''. */
  function describeContinuing({ continuedFromBytes = 0, startedAgain = '' } = {}) {
    if (startedAgain === 'changed') return 'The file changed on the server, so the download restarted.';
    if (startedAgain) return 'Couldn’t resume the partial download, so it restarted from the beginning.';
    return continuedFromBytes > 0 ? `Continuing from ${formatBytes(continuedFromBytes)}…` : '';
  }

  /** Too little space for a download of which a part is saved. */
  function describeSavedShortage(neededBytes, availableBytes) {
    const missing = neededBytes > availableBytes && availableBytes >= 0 ? formatBytesRoundedUp(neededBytes - availableBytes) : 'space';
    return `Not enough space. Free up ${missing} on this computer, then resume.`;
  }

  function formatAiAddonProgressText(progress) {
    const message = describeContinuing(progress || {}) || (progress && progress.message ? progress.message : 'Working…');
    const percent = Number.isFinite(progress && progress.percent)
      ? Math.max(0, Math.min(100, progress.percent))
      : null;
    const downloaded = Number(progress && progress.downloadedBytes) || 0;
    const total = Number(progress && progress.totalBytes) || 0;
    const speedLabel = formatSpeedForProgress(progress && progress.speedBytesPerSec);
    const etaLabel = total > 0 ? formatEtaForProgress(progress && progress.etaSeconds) : '';
    const hasTransferMetrics = Boolean(speedLabel || etaLabel);

    if (hasTransferMetrics && (downloaded > 0 || total > 0)) {
      const parts = [
        total > 0
          ? `${formatCompactBytesForProgress(downloaded)} / ${formatCompactBytesForProgress(total)}`
          : formatCompactBytesForProgress(downloaded),
      ];
      if (speedLabel) parts.push(speedLabel);
      if (etaLabel) parts.push(etaLabel);
      const pctSuffix = total > 0
        ? ` (${Math.round(percent !== null ? percent : ((downloaded / total) * 100))}%)`
        : '';
      return `${message} · ${parts.join(' · ')}${pctSuffix}`;
    }

    if (downloaded > 0 && total > 0) {
      return `${message} ${formatBytes(downloaded)} of ${formatBytes(total)} (${Math.round(percent || ((downloaded / total) * 100))}%)`;
    }
    if (downloaded > 0 && total <= 0) {
      return `${message} · ${formatCompactBytesForProgress(downloaded)}`;
    }
    if (percent !== null) {
      return `${message} ${Math.round(percent)}%`;
    }
    return message;
  }

  return {
    PAUSED_TEXT,
    SAVED_TEXT,
    describeContinuing,
    describeSavedPart,
    describeSavedShortage,
    formatSavedAmount,
    formatAiAddonProgressText,
    formatBytes,
    formatBytesRoundedUp,
    formatCompactBytesForProgress,
    formatMemoryBytes,
    formatDate,
    formatDayMonthYear,
    formatDayMonthYearAndTime,
    formatElapsedDuration,
    formatEnglishDate,
    formatRecordingDate,
    formatRecordingDay,
    formatRecordingTime,
    formatShortLength,
    formatSpokenLength,
    formatRecordingLength,
    formatRelativeDate,
    formatStatusLabel,
  };
}));
