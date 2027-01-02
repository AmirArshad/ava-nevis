'use strict';

const { app, BrowserWindow } = require('electron');
const path = require('path');

const indexHtml = path.join(__dirname, '../../src/renderer/index.html');

async function settle(win) {
  await win.webContents.executeJavaScript(
    'new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))',
  );
}

async function runMeasurements(win) {
  const dbg = win.webContents.debugger;
  dbg.attach('1.3');
  const setViewport = async (width, height, deviceScaleFactor = 1) => {
    await dbg.sendCommand('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor,
      mobile: false,
    });
    await settle(win);
  };

  await win.webContents.executeJavaScript(`(() => {
    const loading = document.getElementById('loading-screen');
    if (loading) loading.remove();
    document.querySelectorAll('.tab-pane').forEach((el) => el.classList.remove('active'));
    document.getElementById('record-tab').classList.add('active');
    const mic = document.getElementById('mic-select');
    const desk = document.getElementById('desktop-select');
    if (mic) {
      mic.innerHTML = '<option value="0">MacBook Pro Microphone</option>';
      mic.value = '0';
    }
    if (desk) {
      desk.innerHTML = '<option value="0">Desktop Audio (System)</option>';
      desk.value = '0';
    }
    return true;
  })()`);

  // CI's macOS and Windows hosts report Reduce Motion, desktops usually do not. Emulate both
  // explicitly so every host measures the same two modes.
  const setReducedMotion = async (value) => {
    await dbg.sendCommand('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value }],
    });
    await settle(win);
  };

  const topSettingsByMotion = {};
  const topWidths = [600, 820, 900, 1200];
  const states = [
    { name: 'idle', snapshot: { state: 'idle', active: false, level: 0, meterRatio: 0, message: '', detailMessage: '', deviceMatch: null, testedDeviceName: '' } },
    { name: 'testing', snapshot: { state: 'listening', active: true, level: 0.15, meterRatio: 0.65, message: 'Listening · MacBook Pro Microphone', detailMessage: 'Listening · MacBook Pro Microphone', deviceMatch: 'default', testedDeviceName: 'MacBook Pro Microphone' } },
    { name: 'stopped_detected', snapshot: { state: 'detected', active: false, level: 0, meterRatio: 0, message: 'Audio detected · MacBook Pro Microphone', detailMessage: 'Audio detected · MacBook Pro Microphone', deviceMatch: 'default', testedDeviceName: 'MacBook Pro Microphone' } },
    { name: 'stopped_idle', snapshot: { state: 'idle', active: false, level: 0, meterRatio: 0, message: '', detailMessage: '', deviceMatch: null, testedDeviceName: '' } },
  ];

  for (const motion of ['no-preference', 'reduce']) {
    await setReducedMotion(motion);
    const topSettings = {};
    topSettingsByMotion[motion] = topSettings;
    for (const width of topWidths) {
      await setViewport(width, 760, 1);
      topSettings[width] = {};
      for (const st of states) {
        const immediate = await win.webContents.executeJavaScript(`((snap) => {
          if (typeof renderMicPreflightState === 'function') {
            renderMicPreflightState(snap);
          }
          // Read in the same task, before any frame can finish a near-zero transition.
          const status = document.getElementById('mic-preflight-status');
          return {
            height: +status.getBoundingClientRect().height.toFixed(2),
            transitions: status.getAnimations().map((a) => a.transitionProperty || a.animationName || 'unknown'),
          };
        })(${JSON.stringify(st.snapshot)})`);
        await settle(win);
        topSettings[width][st.name] = await win.webContents.executeJavaScript(`(() => {
          const section = document.querySelector('.setup-section.compact');
          const mic = section.querySelector('.setup-item-mic');
          const desk = section.querySelector('.setup-item-desktop');
          const lang = document.getElementById('transcription-language-setup');
          const refresh = document.getElementById('refresh-devices');
          const status = document.getElementById('mic-preflight-status');
          void section.offsetHeight;
          void status.offsetHeight;
          const stStyle = getComputedStyle(status);
          const sRect = section.getBoundingClientRect();
          const mRect = mic.getBoundingClientRect();
          const dRect = desk.getBoundingClientRect();
          const lRect = lang.getBoundingClientRect();
          const bRect = refresh.getBoundingClientRect();
          const stRect = status.getBoundingClientRect();

          const ctrlTop = Math.min(mRect.top, dRect.top, lRect.top, bRect.top);
          const ctrlBottom = Math.max(mRect.bottom, dRect.bottom, lRect.bottom, bRect.bottom);
          const topSpace = ctrlTop - sRect.top;
          const bottomSpace = sRect.bottom - ctrlBottom;

          const statusVisuallyActive = stStyle.display !== 'none' && stStyle.position !== 'absolute' && stRect.height > 1;
          const overlapsControls = statusVisuallyActive && [mRect, dRect, lRect, bRect].some((c) =>
            !(stRect.right <= c.left + 0.5 || stRect.left >= c.right - 0.5 || stRect.bottom <= c.top + 0.5 || stRect.top >= c.bottom - 0.5)
          );
          const clipped = [mRect, dRect, lRect, bRect, ...(statusVisuallyActive ? [stRect] : [])].some((c) =>
            c.left < sRect.left - 0.5 || c.right > sRect.right + 0.5 || c.top < sRect.top - 0.5 || c.bottom > sRect.bottom + 0.5
          );

          return {
            sectionHeight: +sRect.height.toFixed(2),
            topSpace: +topSpace.toFixed(2),
            bottomSpace: +bottomSpace.toFixed(2),
            imbalance: +(bottomSpace - topSpace).toFixed(2),
            statusDisplay: stStyle.display,
            statusPosition: stStyle.position,
            statusComputedHeight: stStyle.height,
            statusState: status.dataset.state || '',
            statusHeight: +stRect.height.toFixed(2),
            overlapsControls,
            clipped,
          };
        })()`);
        topSettings[width][st.name].immediate = immediate;
      }
    }
  }
  await setReducedMotion('no-preference');

  const footer = {};
  const footerWidths = [400, 480, 640, 800, 1200, 1600];
  const scales = [1, 1.25, 1.5, 2];
  const modes = [
    { name: 'direct', mode: { distributionMode: 'direct', isStoreBuild: false, storeChannel: 'direct' } },
    { name: 'store', mode: { distributionMode: 'store', isStoreBuild: true, storeChannel: 'microsoft-store' } },
  ];

  for (const dpr of scales) {
    footer[`dpr_${dpr}`] = {};
    for (const width of footerWidths) {
      await setViewport(width, 760, dpr);
      footer[`dpr_${dpr}`][width] = {};
      for (const modeInfo of modes) {
        footer[`dpr_${dpr}`][width][modeInfo.name] = await win.webContents.executeJavaScript(`((distMode) => {
          if (typeof applySponsorsLinkVisibility === 'function') {
            applySponsorsLinkVisibility(distMode);
          }
          const pane = document.querySelector('.app-pane');
          const content = document.querySelector('.app-content');
          const line = document.querySelector('.app-footer-line');
          const sponsors = document.getElementById('app-footer-sponsors');
          const sep = line.querySelector('.app-footer-sep');
          const mainTextSpan = line.querySelector('span');
          const link = document.getElementById('app-footer-sponsors-link');

          const paneRect = pane.getBoundingClientRect();
          const contentRect = content.getBoundingClientRect();
          const contentStyle = getComputedStyle(content);
          const contentInnerLeft = contentRect.left + parseFloat(contentStyle.paddingLeft);
          const contentInnerRight = contentRect.right - parseFloat(contentStyle.paddingRight);
          const contentInnerMid = (contentInnerLeft + contentInnerRight) / 2;
          const paneMid = (paneRect.left + paneRect.right) / 2;
          const sponsorsStyle = getComputedStyle(sponsors);
          const sponsorsRect = sponsors.getBoundingClientRect();
          const sepStyle = sep ? getComputedStyle(sep) : null;

          const range = document.createRange();
          range.setStartBefore(mainTextSpan);
          range.setEndAfter(sponsors.hidden ? mainTextSpan : link);
          const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
          const visLeft = Math.min(...rects.map((r) => r.left));
          const visRight = Math.max(...rects.map((r) => r.right));
          const visMid = (visLeft + visRight) / 2;

          const lines = [];
          for (const r of rects) {
            const existing = lines.find((l) => Math.abs(l.top - r.top) < 4);
            if (existing) {
              existing.left = Math.min(existing.left, r.left);
              existing.right = Math.max(existing.right, r.right);
            } else {
              lines.push({ top: r.top, left: r.left, right: r.right });
            }
          }

          return {
            offsetFromPaneMid: +(visMid - paneMid).toFixed(2),
            offsetFromContentInnerMid: +(visMid - contentInnerMid).toFixed(2),
            lineCount: lines.length,
            lineOffsetsFromPaneMid: lines.map((l) => +(((l.left + l.right) / 2) - paneMid).toFixed(2)),
            sponsorsHidden: sponsors.hidden,
            sponsorsDisplay: sponsorsStyle.display,
            sponsorsWidth: +sponsorsRect.width.toFixed(2),
            sponsorsHeight: +sponsorsRect.height.toFixed(2),
            sepDisplay: sepStyle ? sepStyle.display : '',
          };
        })(${JSON.stringify(modeInfo.mode)})`);
      }
    }
  }

  // Verify About support email link, copy success, unavailable clipboard, and rejected clipboard
  await setViewport(1000, 760, 1);
  const aboutSupport = await win.webContents.executeJavaScript(`(async () => {
    document.querySelectorAll('.tab-pane').forEach((el) => el.classList.remove('active'));
    document.getElementById('settings-tab').classList.add('active');
    showSettingsArea(document.getElementById('about-settings'));
    if (typeof bindAboutSupportEmailCopy === 'function') {
      bindAboutSupportEmailCopy();
    }
    const link = document.getElementById('about-support-email-link');
    const btn = document.getElementById('copy-support-email-btn');
    let copiedText = null;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text) => { copiedText = text; },
      },
    });
    const labelBefore = btn ? btn.textContent.trim() : '';
    if (btn) btn.click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const labelAfterSuccess = btn ? btn.textContent.trim() : '';

    // Unavailable clipboard API
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: undefined,
    });
    if (btn) btn.click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const labelAfterUnavailable = btn ? btn.textContent.trim() : '';

    // Rejected clipboard write
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async () => { throw new Error('Clipboard permission denied'); },
      },
    });
    if (btn) btn.click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const labelAfterRejected = btn ? btn.textContent.trim() : '';

    // Verify Home Repair dismiss button computed display: none when [hidden]
    const dismissBtn = document.getElementById('ai-addon-cta-dismiss');
    if (dismissBtn) dismissBtn.hidden = true;
    const dismissDisplayWhenHidden = dismissBtn ? getComputedStyle(dismissBtn).display : '';

    return {
      href: link ? link.getAttribute('href') : '',
      text: link ? link.textContent.trim() : '',
      labelBefore,
      labelAfterSuccess,
      labelAfterUnavailable,
      labelAfterRejected,
      copiedText,
      dismissDisplayWhenHidden,
    };
  })()`);

  // The Store version has no Qwen3-ASR, so its licence line does not name it.
  const aboutCredits = {};
  for (const { name, mode } of modes) {
    aboutCredits[name] = await win.webContents.executeJavaScript(`(() => {
      if (typeof applyAboutCredits === 'function') applyAboutCredits(${JSON.stringify(mode)});
      return document.querySelector('.about-credits').innerText.replace(/\\s+/g, ' ');
    })()`);
  }

  // Verify History sidebar search placeholder fits cleanly without colliding with the shortcut hint badge
  await setViewport(1272, 760, 1);
  const historySearch = await win.webContents.executeJavaScript(`(() => {
    document.querySelectorAll('.tab-pane').forEach((el) => el.classList.remove('active'));
    document.getElementById('history-tab').classList.add('active');
    const input = document.getElementById('meeting-search');
    const badge = document.getElementById('meeting-search-shortcut-hint');
    const style = getComputedStyle(input);
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    ctx.font = style.font;
    const placeholder = input.getAttribute('placeholder') || '';
    const textWidth = ctx.measureText(placeholder).width;
    const inputRect = input.getBoundingClientRect();
    const badgeRect = badge.getBoundingClientRect();
    const availableWidth = inputRect.width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    const placeholderRight = inputRect.left + parseFloat(style.paddingLeft) + textWidth;
    const clearanceBeforeBadge = badgeRect.left - placeholderRight;
    return {
      placeholder,
      textWidth: +textWidth.toFixed(2),
      availableWidth: +availableWidth.toFixed(2),
      badgeWidth: +badgeRect.width.toFixed(2),
      clearanceBeforeBadge: +clearanceBeforeBadge.toFixed(2),
    };
  })()`);

  // Verify short Chat window height (<= 460px) compacts composer and caps expanded Sources drawer
  await setViewport(1000, 440, 1);
  const chatShortViewport = await win.webContents.executeJavaScript(`(() => {
    document.querySelectorAll('.tab-pane').forEach((el) => el.classList.remove('active'));
    document.getElementById('chat-tab').classList.add('active');
    const stream = document.getElementById('chat-messages');
    if (stream) {
      stream.innerHTML = '<div class="chat-turn-assistant"><div class="chat-markdown"><p>Answer</p></div><details class="chat-sources-drawer" open><summary>Sources</summary><div class="chat-sources-list">'
        + Array.from({ length: 8 }, (_, idx) => '<div style="height:40px">Source ' + (idx + 1) + '</div>').join('')
        + '</div></details></div>';
    }
    const scroll = document.querySelector('.chat-stream-scroll');
    const composer = document.querySelector('.chat-composer-shell');
    const sourcesList = document.querySelector('.chat-sources-list');
    const scrollRect = scroll.getBoundingClientRect();
    const composerRect = composer.getBoundingClientRect();
    const sourcesRect = sourcesList.getBoundingClientRect();
    const sourcesStyle = getComputedStyle(sourcesList);
    return {
      scrollHeight: +scrollRect.height.toFixed(2),
      composerHeight: +composerRect.height.toFixed(2),
      sourcesHeight: +sourcesRect.height.toFixed(2),
      sourcesClientHeight: sourcesList.clientHeight,
      sourcesScrollHeight: sourcesList.scrollHeight,
      sourcesOverflowY: sourcesStyle.overflowY,
    };
  })()`);

  // A chat list that is hidden, collapsed or as a closed drawer, takes no focus; the open one does.
  const chatListFocus = {};
  for (const [name, width, classes] of [
    ['wide', 1200, []], ['collapsed', 1200, ['is-sidebar-collapsed']],
    ['narrowClosed', 800, []], ['narrowOpen', 800, ['is-sidebar-drawer-open']], ['collapsedThenNarrowOpen', 800, ['is-sidebar-collapsed', 'is-sidebar-drawer-open']],
  ]) {
    await setViewport(width, 760, 1);
    chatListFocus[name] = await win.webContents.executeJavaScript(`(() => {
      const tab = document.getElementById('chat-tab');
      tab.classList.add(...${JSON.stringify(classes)});
      const search = document.getElementById('chat-thread-search');
      document.activeElement?.blur();
      search.focus();
      const focused = document.activeElement === search;
      search.blur();
      tab.classList.remove('is-sidebar-collapsed', 'is-sidebar-drawer-open');
      return focused;
    })()`);
  }

  // The scope window stays readable in a low window, for example at 200 % zoom.
  const chatScopeWindow = {};
  for (const [width, height] of [[600, 386], [1200, 386], [600, 760]]) {
    await setViewport(width, height, 1);
    chatScopeWindow[`${width}x${height}`] = await win.webContents.executeJavaScript(`(() => {
      const popover = document.getElementById('chat-scope-popover');
      popover.hidden = false;
      const box = popover.getBoundingClientRect();
      popover.hidden = true;
      return { height: Math.round(box.height), top: Math.round(box.top) };
    })()`);
  }

  // With recordings to select, the tags and dates stay above the buttons at the foot: the list gives up height.
  await setViewport(820, 860, 1);
  const chatScopeSelect = await win.webContents.executeJavaScript(`(() => {
    const popover = document.getElementById('chat-scope-popover');
    const panel = document.getElementById('chat-scope-selected-panel');
    const list = document.getElementById('chat-scope-meetings-list');
    list.innerHTML = '<label class="chat-scope-meeting-option"><input type="checkbox"> Recording</label>'.repeat(20);
    document.getElementById('chat-scope-tags-row').innerHTML = '<button class="chat-scope-tag-pill">Meeting</button>';
    popover.hidden = false;
    panel.hidden = false;
    const actions = popover.querySelector('.chat-scope-popover-actions').getBoundingClientRect();
    const dates = document.getElementById('chat-scope-dates-row').getBoundingClientRect();
    const result = {
      datesAboveButtons: Math.round(actions.top - dates.bottom) >= 8,
      listScrolls: list.scrollHeight > list.clientHeight,
      panelScrolls: popover.scrollHeight > popover.clientHeight,
    };
    popover.hidden = true;
    panel.hidden = true;
    return result;
  })()`);

  const aboutPrivacy = await win.webContents.executeJavaScript(`(() => {
    const link = document.getElementById('about-privacy-link');
    const [row, support] = [link, document.getElementById('about-support-email-link')].map((element) => element?.closest('.info-row'));
    return link && { label: row.querySelector('.info-label').textContent, text: link.textContent, href: link.href, target: link.target, isUnderSupport: support.nextElementSibling === row };
  })()`);

  return { error: null, aboutPrivacy, topSettingsByMotion, footer, aboutSupport, aboutCredits, historySearch, chatShortViewport, chatListFocus, chatScopeWindow, chatScopeSelect };
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 1200,
    height: 760,
    useContentSize: true,
    show: false,
    paintWhenInitiallyHidden: true,
    webPreferences: {
      backgroundThrottling: false,
      offscreen: true,
      contextIsolation: false,
      preload: path.join(__dirname, 'history-detail-renderer-preload.js'),
    },
  });
  let result = { error: null };
  try {
    await win.loadFile(indexHtml);
    await settle(win);
    result = await runMeasurements(win);
  } catch (error) {
    result = { error: error && error.stack ? error.stack : String(error) };
  }
  process.stdout.write(`\nLAYOUT_POLISH_RESULT ${JSON.stringify(result)}\n`);
  app.exit(result.error ? 1 : 0);
}).catch((error) => {
  process.stdout.write(`\nLAYOUT_POLISH_RESULT ${JSON.stringify({ error: error.stack || String(error) })}\n`);
  app.exit(1);
});
