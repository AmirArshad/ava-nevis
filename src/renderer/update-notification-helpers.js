(function attachUpdateNotificationHelpers(root) {
  const TRUSTED_GITHUB_REPO_PATH_PREFIX = '/AmirArshad/ava-nevis';
  const RAIL_UPDATE_RING_RADIUS = 15;
  const RAIL_UPDATE_RING_CIRCUMFERENCE = 2 * Math.PI * RAIL_UPDATE_RING_RADIUS;

  function hasUnsafeUpdateUrlPath(rawUrl, parsedUrl) {
    const str = String(rawUrl || '').trim();
    const schemeMatch = str.match(/^https:\/\/[^/?#]+(\/[^?#]*)?/i);
    const rawPath = (schemeMatch && schemeMatch[1]) ? schemeMatch[1] : '';
    const pathname = String((parsedUrl && parsedUrl.pathname) || '');

    if (/%2f|%5c|\\/i.test(rawPath) || /%2f|%5c|\\/i.test(pathname)) {
      return true;
    }

    let decodedRawPath;
    let decodedPathname;
    try {
      decodedRawPath = decodeURIComponent(rawPath);
      decodedPathname = decodeURIComponent(pathname);
    } catch (_error) {
      return true;
    }

    if (
      decodedRawPath.includes('\\')
      || decodedRawPath.includes('\0')
      || decodedPathname.includes('\\')
      || decodedPathname.includes('\0')
    ) {
      return true;
    }

    if (decodedRawPath.split('/').some((seg) => seg === '.' || seg === '..')) {
      return true;
    }

    return decodedPathname.split('/').some((seg) => seg === '.' || seg === '..');
  }

  function isTrustedUpdateDownloadUrl(url) {
    try {
      const parsedUrl = new URL(String(url || ''));
      if (parsedUrl.protocol !== 'https:' || parsedUrl.hostname !== 'github.com') {
        return false;
      }
      if (parsedUrl.username || parsedUrl.password || parsedUrl.port) {
        return false;
      }
      if (hasUnsafeUpdateUrlPath(url, parsedUrl)) {
        return false;
      }

      return parsedUrl.pathname === TRUSTED_GITHUB_REPO_PATH_PREFIX
        || parsedUrl.pathname.startsWith(`${TRUSTED_GITHUB_REPO_PATH_PREFIX}/`);
    } catch (_error) {
      return false;
    }
  }

  function shouldAcceptUpdateState(currentSeq, nextState) {
    if (!nextState || typeof nextState !== 'object') {
      return false;
    }
    const nextSeq = Number(nextState.seq);
    if (!Number.isFinite(nextSeq)) {
      return false;
    }
    const prevSeq = Number.isFinite(Number(currentSeq)) ? Number(currentSeq) : -1;
    return nextSeq > prevSeq;
  }

  function formatVersionTag(version) {
    const raw = String(version || '').trim();
    if (!raw) {
      return '';
    }
    return raw.startsWith('v') || raw.startsWith('V') ? `v${raw.slice(1)}` : `v${raw}`;
  }

  function formatUpdateBytes(bytes) {
    const num = Number(bytes);
    if (!Number.isFinite(num) || num <= 0) {
      return '0 B';
    }
    // A number that rounds to 1,000 is one of the next unit: 999,999 bytes are 1.0 MB.
    const units = [['B', 0], ['KB', 0], ['MB', 1], ['GB', 1]];
    let size = num;
    let unit = 0;
    while (unit < units.length - 1 && Number(size.toFixed(units[unit][1])) >= 1000) {
      size /= 1000;
      unit += 1;
    }
    return `${size.toFixed(units[unit][1])} ${units[unit][0]}`;
  }

  function formatUpdateSpeed(bytesPerSecond) {
    const num = Number(bytesPerSecond);
    if (!Number.isFinite(num) || num <= 0) {
      return '';
    }
    return `${formatUpdateBytes(num)}/s`;
  }

  function formatUpdateLastChecked(isoString, nowMs = Date.now()) {
    if (!isoString) {
      return 'Never';
    }
    const parsedMs = Date.parse(String(isoString));
    if (!Number.isFinite(parsedMs)) {
      return 'Never';
    }
    const baseNow = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
    const diffSec = Math.max(0, Math.floor((baseNow - parsedMs) / 1000));
    if (diffSec < 60) {
      return 'Just now';
    }
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) {
      return `${diffMin}m ago`;
    }
    const diffHours = Math.floor(diffMin / 60);
    if (diffHours < 24) {
      return `${diffHours}h ago`;
    }
    const diffDays = Math.floor(diffHours / 24);
    return `${diffDays}d ago`;
  }

  function formatStoreUpdatesDescription(storeChannel) {
    switch (String(storeChannel || '').trim().toLowerCase()) {
      case 'microsoft-store':
        return 'Updates are managed by Microsoft Store.';
      case 'flathub':
        return 'Updates are managed by Flathub.';
      case 'mac-app-store':
      default:
        return 'Updates are managed by the App Store.';
    }
  }

  // What the two update switches can report. The Settings card shows nothing else about them.
  const UPDATE_SWITCH_TEXTS = Object.freeze({
    notSaved: 'The setting could not be saved. Try again.',
    checksOff: 'Turn on automatic checks to enable automatic downloads.',
    autoDownloadAlsoOff: 'Automatic downloads are also off.',
  });

  /** The row of the switch for automatic checks. `values` says whether it shows, is on and can be changed. */
  function buildAutoCheckSwitchView(values) {
    return {
      title: 'Check for updates automatically',
      hint: 'Updates can include security fixes.',
      ...values,
    };
  }

  function formatUpdateModeLabel(mode, manualPackageKind = null, storeChannel = null) {
    if (mode === 'store-managed') {
      switch (String(storeChannel || '').trim().toLowerCase()) {
        case 'microsoft-store':
          return 'Managed by Microsoft Store';
        case 'flathub':
          return 'Managed by Flathub';
        case 'mac-app-store':
          return 'Managed by Mac App Store';
        default:
          return 'Managed by App Store';
      }
    }
    if (mode === 'dev-unpackaged') {
      return 'Development build';
    }
    if (mode === 'manual-package') {
      if (manualPackageKind === 'dmg') {
        return 'Manual download (DMG)';
      }
      if (manualPackageKind === 'pacman') {
        return 'System package (pacman)';
      }
      if (manualPackageKind === 'deb') {
        return 'System package (deb)';
      }
      if (manualPackageKind === 'appimage') {
        return 'System package (AppImage)';
      }
      return 'System package';
    }
    return 'In-app';
  }

  function getManualPackageDownloadLabel(manualPackageKind, installerName = null) {
    if (manualPackageKind === 'dmg') {
      return 'Download .dmg';
    }
    if (manualPackageKind === 'pacman') {
      return 'Download .pkg.tar.zst';
    }
    if (manualPackageKind === 'deb') {
      return 'Download .deb';
    }
    if (manualPackageKind === 'appimage') {
      return 'Download .AppImage';
    }
    const name = String(installerName || '').trim();
    if (name.endsWith('.dmg')) {
      return 'Download .dmg';
    }
    if (name.endsWith('.pkg.tar.zst')) {
      return 'Download .pkg.tar.zst';
    }
    if (name.endsWith('.deb')) {
      return 'Download .deb';
    }
    return 'Download package';
  }

  function shouldAutoSurfaceUpdatePopover(prevState, nextState, options = {}) {
    const { isRecordingActive = false } = options;
    if (isRecordingActive) {
      return false;
    }
    if (!nextState || typeof nextState !== 'object') {
      return false;
    }
    if (nextState.mode === 'store-managed') {
      return false;
    }
    if (nextState.manualCheck !== true) {
      return false;
    }
    const prevStatus = prevState && typeof prevState === 'object' ? prevState.status : null;
    const prevManualCheck = Boolean(prevState && typeof prevState === 'object' && prevState.manualCheck === true);
    if (nextState.status === 'downloading') {
      return !prevManualCheck;
    }
    const surfaceableStatuses = new Set([
      'available',
      'ready-to-install',
      'manual-required',
      'up-to-date',
      'error',
    ]);
    if (!surfaceableStatuses.has(nextState.status)) {
      return false;
    }
    return prevStatus !== nextState.status || !prevManualCheck;
  }

  function clampPercent(value) {
    const num = Number(value);
    if (!Number.isFinite(num) || num <= 0) {
      return 0;
    }
    if (num >= 100) {
      return 100;
    }
    return num;
  }

  /** The view of an app that Microsoft Store updates: nothing to check, download or install here. */
  function buildStoreManagedUpdateView({
    state,
    status,
    mode,
    storeChannel,
    currentVersion,
    manualPackageKind,
    currentTag,
    nowMs,
  }) {
    const storeDescription = formatStoreUpdatesDescription(storeChannel);
    const storeModeLabel = formatUpdateModeLabel(mode, manualPackageKind, storeChannel);
    return {
      status,
      mode,
      currentVersion,
      availableVersion: null,
      versionDelta: currentTag || '',
      progress: {
        visible: false,
        percent: 0,
        percentText: '0%',
        transferredText: '',
        speedText: '',
        ringDashArray: Number(RAIL_UPDATE_RING_CIRCUMFERENCE.toFixed(2)),
        ringDashOffset: Number(RAIL_UPDATE_RING_CIRCUMFERENCE.toFixed(2)),
      },
      rail: {
        visible: false,
        showDot: false,
        showRing: false,
        tone: 'neutral',
        iconKind: 'arrow-up',
        tooltip: storeDescription,
        ariaLabel: storeDescription,
      },
      popover: {
        tone: 'neutral',
        chipLabel: 'Store managed',
        showTitleDot: false,
        compact: true,
        title: storeModeLabel,
        subtitle: '',
        versionDelta: currentTag || '',
        hasReleaseNotes: false,
        showProgress: false,
        showRecordingNotice: false,
        recordingNoticeText: 'Recording in progress — restart once recording stops.',
        showAiConfirm: false,
        showManualPackage: false,
        manualGuidance: storeDescription,
        manualInstallCommand: '',
        showError: false,
        errorMessage: '',
        primaryAction: { visible: false, action: null, label: '', disabled: true, variant: 'secondary' },
        secondaryAction: { visible: false, action: null, label: '', disabled: false },
        tertiaryAction: { visible: false, action: null, label: '' },
      },
      settings: {
        isStoreManaged: true,
        badgeText: 'Store managed',
        badgeTone: 'enabled',
        versionText: currentTag || 'Unknown',
        descriptionText: storeDescription,
        modeText: storeModeLabel,
        lastCheckedText: formatUpdateLastChecked(state.lastCheckedAt, nowMs),
        showLastChecked: false,
        showActions: false,
        showGithubLink: false,
        showAutoDownloadRow: false,
        autoCheck: buildAutoCheckSwitchView({ visible: false, checked: false, disabled: true }),
        showProgress: false,
        showRecordingNotice: false,
        showError: false,
        errorMessage: '',
        primaryAction: {
          visible: false,
          action: null,
          label: storeModeLabel,
          disabled: true,
          variant: 'secondary',
        },
        autoDownload: {
          checked: false,
          disabled: true,
          hint: storeDescription,
        },
      },
    };
  }

  /** Percent, sizes and speed of a running download. */
  function buildUpdateProgressFacts(state) {
    const rawProgress = state.progress && typeof state.progress === 'object' ? state.progress : null;
    const percent = clampPercent(rawProgress ? rawProgress.percent : 0);
    const roundedPercent = Math.round(percent);
    const transferred = rawProgress ? Number(rawProgress.transferred || 0) : 0;
    const total = rawProgress ? Number(rawProgress.total || 0) : 0;
    const speedText = rawProgress ? formatUpdateSpeed(rawProgress.bytesPerSecond) : '';
    const transferredText = total > 0
      ? `${formatUpdateBytes(transferred)} / ${formatUpdateBytes(total)}`
      : (transferred > 0 ? formatUpdateBytes(transferred) : '');
    const ringDashOffset = Number((RAIL_UPDATE_RING_CIRCUMFERENCE * (1 - (percent / 100))).toFixed(2));
    return {
      percent,
      roundedPercent,
      transferredText,
      speedText,
      ringDashOffset,
    };
  }

  /** What failed, in the words of the step that failed. */
  function describeUpdateError(error) {
    switch (error && error.step) {
      case 'download':
        return { title: 'Update download failed', fallback: 'Could not download the update.', isDownload: true };
      case 'install':
        return { title: 'Update could not be installed', fallback: 'Could not install the update.', isDownload: false };
      default:
        return { title: 'Update check failed', fallback: 'Could not check for updates.', isDownload: false };
    }
  }

  /** The update button in the side rail. */
  function buildUpdateRailView({
    failure,
    status,
    manualCheck,
    availableVersion,
    availableTag,
    dismissedVersion,
    manualPackageKind,
    roundedPercent,
  }) {
    const isDismissedForCurrentAvailable = Boolean(
      dismissedVersion
      && availableVersion
      && dismissedVersion === availableVersion
      && !manualCheck,
    );

    const railVisible = (
      status === 'available'
      || status === 'downloading'
      || status === 'ready-to-install'
      || status === 'installing'
      || status === 'manual-required'
      || status === 'error'
      || (status === 'checking' && manualCheck)
    );

    let railTone = 'lilac';
    let railIconKind = 'arrow-up';
    let railTooltip = 'Updates';
    let railShowDot = false;
    let railShowRing = false;

    switch (status) {
      case 'checking':
        railTone = 'lilac';
        railIconKind = 'spinner';
        railTooltip = 'Checking for updates…';
        railShowDot = false;
        break;
      case 'available':
        railTone = 'lilac';
        railIconKind = 'arrow-up';
        railTooltip = availableTag ? `Update ${availableTag} available` : 'Update available';
        railShowDot = !isDismissedForCurrentAvailable;
        break;
      case 'downloading':
        railTone = 'lilac';
        railIconKind = 'arrow-up';
        railTooltip = `Downloading ${roundedPercent}%`;
        railShowRing = true;
        railShowDot = false;
        break;
      case 'ready-to-install':
        railTone = 'emerald';
        railIconKind = 'check-restart';
        railTooltip = 'Restart to update';
        railShowDot = true;
        break;
      case 'installing':
        railTone = 'emerald';
        railIconKind = 'spinner';
        railTooltip = 'Restarting to update…';
        railShowDot = false;
        break;
      case 'manual-required':
        railTone = 'amber';
        railIconKind = 'arrow-up';
        railTooltip = availableTag
          ? `Update ${availableTag} available`
          : (manualPackageKind === 'dmg' ? 'Manual update' : 'Manual package update');
        railShowDot = !isDismissedForCurrentAvailable;
        break;
      case 'error':
        railTone = 'crimson';
        railIconKind = 'alert';
        railTooltip = failure.title;
        railShowDot = true;
        break;
      default:
        railTone = 'neutral';
        railIconKind = 'arrow-up';
        railTooltip = 'Up to date';
        railShowDot = false;
        break;
    }

    return {
      visible: railVisible,
      showDot: railShowDot,
      showRing: railShowRing,
      tone: railTone,
      iconKind: railIconKind,
      tooltip: railTooltip,
      ariaLabel: railTooltip,
    };
  }

  /** The update popover: text, notices and its three buttons. */
  function buildUpdatePopoverView({
    failure,
    state,
    status,
    mode,
    manualPackageKind,
    manualInstallCommand,
    isRecordingActive,
    aiConfirmPending,
    versionDelta,
    lastCheckedText,
    showRecordingNotice,
    errorMessage,
    actionProblem,
  }) {
    const formattedLastCheckedSubtitle = lastCheckedText === 'Never'
      ? ''
      : (lastCheckedText === 'Just now' ? 'Last checked just now' : `Last checked ${lastCheckedText}`);

    let popoverTone = 'neutral';
    let popoverChipLabel = '';
    let popoverTitle = 'Up to date';
    let popoverSubtitle = '';
    let popoverShowTitleDot = false;
    let primaryAction = { visible: false, action: null, label: '', disabled: false, variant: 'primary' };
    let secondaryAction = { visible: false, action: null, label: '', disabled: false };
    let tertiaryAction = { visible: false, action: null, label: '' };

    switch (status) {
      case 'idle':
        if (state.lastCheckedAt) {
          popoverTone = 'emerald';
          popoverChipLabel = '';
          popoverShowTitleDot = true;
          popoverTitle = 'Up to date';
          popoverSubtitle = formattedLastCheckedSubtitle;
        } else {
          popoverTone = 'neutral';
          popoverChipLabel = '';
          popoverTitle = 'Updates';
          popoverSubtitle = 'Not checked yet';
        }
        primaryAction = {
          visible: true,
          action: 'check',
          label: 'Check for updates',
          disabled: mode === 'dev-unpackaged',
          variant: 'secondary',
        };
        break;
      case 'checking':
        popoverTone = 'lilac';
        popoverChipLabel = 'Checking';
        popoverTitle = 'Checking for updates…';
        break;
      case 'available':
        popoverTone = 'lilac';
        popoverChipLabel = 'New release';
        popoverTitle = 'Update available';
        primaryAction = { visible: true, action: 'download', label: 'Download update', disabled: false, variant: 'primary' };
        secondaryAction = { visible: true, action: 'github', label: 'GitHub', disabled: false };
        tertiaryAction = { visible: true, action: 'later', label: 'Later' };
        break;
      case 'downloading':
        popoverTone = 'lilac';
        popoverChipLabel = 'Downloading';
        popoverTitle = 'Downloading update';
        secondaryAction = { visible: true, action: 'cancel', label: 'Cancel download', disabled: false };
        break;
      case 'ready-to-install':
        popoverTone = 'emerald';
        popoverChipLabel = 'Ready';
        popoverTitle = 'Ready to restart';
        primaryAction = {
          visible: true,
          action: 'install',
          label: 'Restart to update',
          disabled: isRecordingActive,
          variant: 'ready',
        };
        secondaryAction = { visible: true, action: 'later', label: 'Later', disabled: false };
        break;
      case 'installing':
        popoverTone = 'emerald';
        popoverChipLabel = 'Installing';
        popoverTitle = 'Restarting to update…';
        break;
      case 'manual-required':
        popoverTone = 'amber';
        popoverChipLabel = 'Manual update';
        popoverTitle = manualPackageKind === 'dmg' ? 'Update available' : 'Manual package update';
        primaryAction = {
          visible: true,
          action: 'download',
          label: getManualPackageDownloadLabel(manualPackageKind, state.installerName),
          disabled: false,
          variant: 'primary',
        };
        secondaryAction = { visible: true, action: 'github', label: 'GitHub', disabled: false };
        tertiaryAction = { visible: true, action: 'later', label: 'Later' };
        break;
      case 'error':
        popoverTone = 'crimson';
        popoverChipLabel = 'Error';
        popoverTitle = failure.title;
        primaryAction = { visible: true, action: failure.isDownload ? 'download' : 'retry', label: 'Retry', disabled: false, variant: 'primary' };
        secondaryAction = { visible: true, action: 'github', label: 'GitHub', disabled: false };
        break;
      case 'up-to-date':
      default:
        popoverTone = 'emerald';
        popoverChipLabel = '';
        popoverShowTitleDot = true;
        popoverTitle = 'Up to date';
        popoverSubtitle = formattedLastCheckedSubtitle;
        primaryAction = {
          visible: true,
          action: 'check',
          label: 'Check for updates',
          disabled: mode === 'dev-unpackaged',
          variant: 'secondary',
        };
        break;
    }

    const releaseNotesAllowedStatus = (
      status === 'available'
      || status === 'downloading'
      || status === 'ready-to-install'
      || status === 'manual-required'
    );
    const hasReleaseNotes = releaseNotesAllowedStatus
      && Boolean(state.releaseNotes && String(state.releaseNotes).trim());
    const showAiConfirm = status === 'ready-to-install' && aiConfirmPending && !isRecordingActive;
    if (showAiConfirm) {
      primaryAction = { ...primaryAction, visible: false };
      secondaryAction = { ...secondaryAction, visible: false };
      tertiaryAction = { ...tertiaryAction, visible: false };
    }
    const popoverCompact = (
      status === 'idle'
      || status === 'up-to-date'
      || status === 'checking'
      || status === 'installing'
    );
    const showManualPackage = mode === 'manual-package'
      && Boolean(manualInstallCommand)
      && (status === 'manual-required' || status === 'available');

    return {
      tone: popoverTone,
      chipLabel: popoverChipLabel,
      showTitleDot: popoverShowTitleDot,
      compact: popoverCompact,
      title: popoverTitle,
      subtitle: popoverSubtitle,
      versionDelta,
      hasReleaseNotes,
      showProgress: status === 'downloading',
      showRecordingNotice,
      recordingNoticeText: 'Recording in progress — restart once recording stops.',
      showAiConfirm,
      showManualPackage,
      manualGuidance: 'System package installs update through your package manager.',
      manualInstallCommand: manualInstallCommand || '',
      showError: Boolean(actionProblem) || status === 'error',
      errorMessage: actionProblem || errorMessage,
      primaryAction,
      secondaryAction,
      tertiaryAction,
    };
  }

  /** The updates card in Settings. */
  function buildUpdateSettingsView({
    failure,
    state,
    status,
    mode,
    storeChannel,
    manualPackageKind,
    currentTag,
    availableTag,
    roundedPercent,
    isRecordingActive,
    showRecordingNotice,
    errorMessage,
    settingsProblem,
    nowMs,
  }) {
    // Only an explicit `false` is off: before main has said anything, nothing is claimed to be off.
    const checksOff = state.autoCheck === false;
    let settingsBadgeText = 'Up to date';
    let settingsBadgeTone = 'enabled';
    let settingsPrimaryAction = {
      action: 'check',
      label: 'Check for updates',
      disabled: mode === 'dev-unpackaged',
      variant: 'primary',
    };

    switch (status) {
      case 'idle':
        settingsBadgeText = state.lastCheckedAt ? 'Up to date' : 'Not checked';
        settingsBadgeTone = state.lastCheckedAt ? 'enabled' : 'disabled';
        settingsPrimaryAction = {
          action: 'check',
          label: 'Check for updates',
          disabled: mode === 'dev-unpackaged',
          variant: 'primary',
        };
        break;
      case 'checking':
        settingsBadgeText = 'Checking…';
        settingsBadgeTone = 'installing';
        settingsPrimaryAction = {
          action: null,
          label: 'Checking…',
          disabled: true,
          variant: 'secondary',
        };
        break;
      case 'up-to-date':
        settingsBadgeText = 'Up to date';
        settingsBadgeTone = 'enabled';
        settingsPrimaryAction = {
          action: 'check',
          label: 'Check for updates',
          disabled: mode === 'dev-unpackaged',
          variant: 'primary',
        };
        break;
      case 'available':
        settingsBadgeText = availableTag ? `${availableTag} available` : 'Update available';
        settingsBadgeTone = 'installing';
        settingsPrimaryAction = {
          action: 'download',
          label: 'Download update',
          disabled: false,
          variant: 'primary',
        };
        break;
      case 'downloading':
        settingsBadgeText = `Downloading ${roundedPercent}%`;
        settingsBadgeTone = 'installing';
        settingsPrimaryAction = {
          action: 'cancel',
          label: 'Cancel download',
          disabled: false,
          variant: 'secondary',
        };
        break;
      case 'ready-to-install':
        settingsBadgeText = 'Ready to restart';
        settingsBadgeTone = 'enabled';
        settingsPrimaryAction = {
          action: 'install',
          label: 'Restart to update',
          disabled: isRecordingActive,
          variant: 'ready',
        };
        break;
      case 'installing':
        settingsBadgeText = 'Restarting…';
        settingsBadgeTone = 'installing';
        settingsPrimaryAction = {
          action: null,
          label: 'Restarting…',
          disabled: true,
          variant: 'ready',
        };
        break;
      case 'manual-required':
        settingsBadgeText = availableTag ? `${availableTag} manual` : 'Manual update';
        settingsBadgeTone = 'disabled';
        settingsPrimaryAction = {
          action: 'download',
          label: getManualPackageDownloadLabel(manualPackageKind, state.installerName),
          disabled: false,
          variant: 'primary',
        };
        break;
      case 'error':
        settingsBadgeText = 'Error';
        settingsBadgeTone = 'disabled';
        settingsPrimaryAction = {
          action: failure.isDownload ? 'download' : 'check',
          label: failure.isDownload ? 'Retry download' : 'Retry check',
          disabled: mode === 'dev-unpackaged',
          variant: 'primary',
        };
        break;
      default:
        break;
    }

    // A card at rest says that AvaNevis will not look by itself. Anything found, running or failed keeps its badge.
    if (checksOff && (status === 'idle' || status === 'up-to-date')) {
      settingsBadgeText = 'Manual checks';
      settingsBadgeTone = 'disabled';
    }

    const autoDownloadSupported = mode === 'in-app';
    let autoDownloadHint = 'When off, AvaNevis checks for new releases and waits for you to start the download.';
    if (mode === 'manual-package') {
      autoDownloadHint = manualPackageKind === 'dmg'
        ? 'Automatic in-app macOS updates require Developer ID signing. Download the latest .dmg from GitHub Releases to update.'
        : 'Unavailable for system package installs. Updates are installed through your package manager.';
    } else if (mode === 'dev-unpackaged') {
      autoDownloadHint = 'Unavailable in development builds.';
    } else if (checksOff) {
      autoDownloadHint = UPDATE_SWITCH_TEXTS.checksOff;
    }

    return {
      isStoreManaged: false,
      badgeText: settingsBadgeText,
      badgeTone: settingsBadgeTone,
      versionText: currentTag || 'Unknown',
      descriptionText: checksOff
        ? 'Checks GitHub Releases when you ask. No usage data is sent.'
        : 'Checks GitHub Releases after startup and every six hours. No usage data is sent.',
      modeText: formatUpdateModeLabel(mode, manualPackageKind, storeChannel),
      lastCheckedText: formatUpdateLastChecked(state.lastCheckedAt, nowMs),
      showLastChecked: true,
      showActions: true,
      showGithubLink: true,
      showAutoDownloadRow: true,
      autoCheck: buildAutoCheckSwitchView({
        visible: true,
        checked: !checksOff,
        disabled: typeof state.autoCheck !== 'boolean',
      }),
      showProgress: status === 'downloading',
      showRecordingNotice,
      showError: Boolean(settingsProblem) || status === 'error',
      errorMessage: settingsProblem || errorMessage,
      primaryAction: {
        visible: true,
        ...settingsPrimaryAction,
      },
      autoDownload: {
        checked: autoDownloadSupported && !checksOff && Boolean(state.autoDownload),
        disabled: !autoDownloadSupported || checksOff,
        hint: autoDownloadHint,
      },
    };
  }

  function buildUpdateViewModel(rawState, options = {}) {
    const state = rawState && typeof rawState === 'object' ? rawState : {};
    const status = String(state.status || 'idle');
    const mode = String(state.mode || 'in-app');
    const storeChannel = state.storeChannel ? String(state.storeChannel).trim() : null;
    const isStoreManaged = mode === 'store-managed';
    const currentVersion = String(state.currentVersion || '').trim();
    const availableVersion = state.availableVersion ? String(state.availableVersion).trim() : null;
    const manualPackageKind = state.manualPackageKind || null;
    const manualInstallCommand = state.manualInstallCommand ? String(state.manualInstallCommand).trim() : null;
    const manualCheck = Boolean(state.manualCheck);
    const isRecordingActive = Boolean(options.isRecordingActive);
    const dismissedVersion = options.dismissedVersion ? String(options.dismissedVersion).trim() : null;
    const aiConfirmPending = Boolean(options.aiConfirmPending);
    const nowMs = options.nowMs !== undefined ? options.nowMs : Date.now();

    const currentTag = formatVersionTag(currentVersion);

    if (isStoreManaged) {
      return buildStoreManagedUpdateView({
        state,
        status,
        mode,
        storeChannel,
        currentVersion,
        manualPackageKind,
        currentTag,
        nowMs,
      });
    }

    const availableTag = formatVersionTag(availableVersion);
    const versionDelta = currentTag && availableTag && currentTag !== availableTag
      ? `${currentTag} → ${availableTag}`
      : (availableTag || currentTag || '');

    const {
      percent,
      roundedPercent,
      transferredText,
      speedText,
      ringDashOffset,
    } = buildUpdateProgressFacts(state);
    const failure = describeUpdateError(state.error);
    const rail = buildUpdateRailView({
      failure,
      status,
      manualCheck,
      availableVersion,
      availableTag,
      dismissedVersion,
      manualPackageKind,
      roundedPercent,
    });
    const lastCheckedText = formatUpdateLastChecked(state.lastCheckedAt, nowMs);
    const showRecordingNotice = status === 'ready-to-install' && isRecordingActive;
    const errorMessage = (state.error && state.error.message)
      ? String(state.error.message)
      : failure.fallback;
    // The page drops it when a newer status error arrives, so here it is always the newest failure.
    const actionProblem = options.actionProblem || null;

    const popover = buildUpdatePopoverView({
      failure,
      state,
      status,
      mode,
      manualPackageKind,
      manualInstallCommand,
      isRecordingActive,
      aiConfirmPending,
      versionDelta,
      lastCheckedText,
      showRecordingNotice,
      errorMessage,
      actionProblem,
    });
    const settings = buildUpdateSettingsView({
      failure,
      state,
      status,
      mode,
      storeChannel,
      manualPackageKind,
      currentTag,
      availableTag,
      roundedPercent,
      isRecordingActive,
      showRecordingNotice,
      errorMessage,
      settingsProblem: options.settingsProblem || actionProblem,
      nowMs,
    });

    return {
      status,
      mode,
      currentVersion,
      availableVersion,
      versionDelta,
      progress: {
        visible: status === 'downloading',
        percent,
        percentText: `${roundedPercent}%`,
        transferredText,
        speedText,
        ringDashArray: Number(RAIL_UPDATE_RING_CIRCUMFERENCE.toFixed(2)),
        ringDashOffset,
      },
      rail,
      popover,
      settings,
    };
  }

  function renderSafeReleaseNotes(container, releaseNotes, options = {}) {
    const doc = options.documentObj || (typeof document !== 'undefined' ? document : null);
    if (!container || !doc) {
      return false;
    }

    if (typeof container.replaceChildren === 'function') {
      container.replaceChildren();
    } else {
      container.textContent = '';
    }

    const raw = String(releaseNotes == null ? '' : releaseNotes).trim();
    if (!raw) {
      return false;
    }

    const mdHelpers = options.markdownRenderHelpers
      || (typeof globalThis !== 'undefined' ? globalThis.markdownRenderHelpers : null);

    const sanitizedHtml = (mdHelpers && typeof mdHelpers.sanitizeMarkdownHtml === 'function')
      ? mdHelpers.sanitizeMarkdownHtml(raw)
      : null;

    if (typeof sanitizedHtml === 'string') {
      const template = doc.createElement('template');
      template.innerHTML = sanitizedHtml;
      container.appendChild(template.content);
      return true;
    }

    // Fail-closed plain-text fallback: never assign innerHTML with unsanitized strings.
    const paragraphs = raw.split(/\r?\n\s*\r?\n/);
    for (const block of paragraphs) {
      const text = block.trim();
      if (!text) {
        continue;
      }
      const p = doc.createElement('p');
      p.textContent = text;
      container.appendChild(p);
    }
    return true;
  }

  const helpers = {
    RAIL_UPDATE_RING_RADIUS,
    RAIL_UPDATE_RING_CIRCUMFERENCE,
    isTrustedUpdateDownloadUrl,
    shouldAcceptUpdateState,
    formatUpdateBytes,
    formatUpdateSpeed,
    formatUpdateLastChecked,
    formatStoreUpdatesDescription,
    formatUpdateModeLabel,
    UPDATE_SWITCH_TEXTS,
    buildUpdateViewModel,
    shouldAutoSurfaceUpdatePopover,
    renderSafeReleaseNotes,
  };

  if (typeof module === 'object' && module.exports) {
    module.exports = helpers;
  }

  root.updateNotificationHelpers = helpers;
})(typeof globalThis !== 'undefined' ? globalThis : this);
