'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('path');
const { createElectronTestLaunch } = require('./electron-test-helpers');

function runLayoutPolishFixture(signal) {
  const launch = createElectronTestLaunch(
    path.join(__dirname, 'layout-polish-renderer-fixture.js'),
    { prefix: 'avanevis-layout-polish-' },
  );
  return new Promise((resolve, reject) => {
    const child = spawn(launch.electronBinary, launch.args, {
      env: launch.env,
      windowsHide: true,
    });
    const onAbort = () => {
      try { child.kill(); } catch (_err) {}
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
      launch.cleanup();
    };
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', (err) => {
      cleanup();
      reject(err);
    });
    child.on('close', (code) => {
      cleanup();
      const marker = stdout.lastIndexOf('LAYOUT_POLISH_RESULT ');
      if (marker === -1) {
        reject(new Error(`Layout polish fixture exited ${code} without a result.\n${stderr}\n${stdout}`));
        return;
      }
      const result = JSON.parse(stdout.slice(marker + 'LAYOUT_POLISH_RESULT '.length));
      if (result.error) {
        reject(new Error(result.error));
        return;
      }
      resolve(result);
    });
  });
}

test('top settings bar, footer alignment, and About support email render cleanly across widths and scales', { timeout: 60000 }, async (t) => {
  const result = await runLayoutPolishFixture(t.signal);

  for (const motion of ['no-preference', 'reduce']) {
    const topSettings = result.topSettingsByMotion[motion];
    assert.ok(topSettings, `Missing top settings measurements for motion=${motion}`);

    for (const width of [600, 820, 900, 1200]) {
      const states = topSettings[width];
      assert.ok(states, `Missing top settings measurements for motion=${motion} width=${width}`);

      // Idle visually collapses the inactive Test mic visualizer while keeping the polite live region in the a11y tree.
      assert.notEqual(states.idle.statusDisplay, 'none', `motion=${motion} width=${width} idle live region stays in a11y tree`);
      assert.equal(states.idle.statusPosition, 'absolute', `motion=${motion} width=${width} idle statusPosition`);
      assert.ok(states.idle.statusHeight <= 1, `motion=${motion} width=${width} idle statusHeight=${states.idle.statusHeight}`);
      assert.ok(Math.abs(states.idle.imbalance) <= 0.5, `motion=${motion} width=${width} idle imbalance=${states.idle.imbalance}`);
      assert.equal(states.idle.overlapsControls, false, `motion=${motion} width=${width} idle overlap`);
      assert.equal(states.idle.clipped, false, `motion=${motion} width=${width} idle clipped`);

      // Active testing & stopped-with-result states display the visualizer without clipping or overlap.
      for (const [activeName, expectedState] of [['testing', 'listening'], ['stopped_detected', 'detected']]) {
        const m = states[activeName];
        const diag = JSON.stringify({
          state: m.statusState,
          display: m.statusDisplay,
          position: m.statusPosition,
          computedHeight: m.statusComputedHeight,
          height: m.statusHeight,
        });
        assert.equal(m.statusState, expectedState, `motion=${motion} width=${width} ${activeName} statusState (${diag})`);
        assert.equal(m.statusPosition, 'static', `motion=${motion} width=${width} ${activeName} statusPosition (${diag})`);
        assert.equal(m.statusDisplay, 'grid', `motion=${motion} width=${width} ${activeName} statusDisplay (${diag})`);
        assert.deepEqual(m.immediate, { height: 18, transitions: [] }, `motion=${motion} width=${width} ${activeName} must lay out at once`);
        assert.equal(m.statusHeight, 18, `motion=${motion} width=${width} ${activeName} statusHeight (${diag})`);
        assert.ok(m.sectionHeight > states.idle.sectionHeight, `motion=${motion} width=${width} ${activeName} should expand from idle`);
        assert.equal(m.overlapsControls, false, `motion=${motion} width=${width} ${activeName} overlap`);
        assert.equal(m.clipped, false, `motion=${motion} width=${width} ${activeName} clipped`);
      }

      // Returning to idle restores exact idle height and vertical centering.
      assert.equal(states.stopped_idle.sectionHeight, states.idle.sectionHeight, `motion=${motion} width=${width} stopped_idle height`);
      assert.equal(states.stopped_idle.statusPosition, 'absolute', `motion=${motion} width=${width} stopped_idle statusPosition`);
      assert.ok(Math.abs(states.stopped_idle.imbalance) <= 0.5, `motion=${motion} width=${width} stopped_idle imbalance`);
    }
  }

  for (const dpr of [1, 1.25, 1.5, 2]) {
    const scaleGroup = result.footer[`dpr_${dpr}`];
    assert.ok(scaleGroup, `Missing footer measurements for dpr=${dpr}`);
    for (const width of [400, 480, 640, 800, 1200, 1600]) {
      for (const mode of ['direct', 'store']) {
        const fm = scaleGroup[width][mode];
        assert.equal(fm.sponsorsHidden, mode === 'store', `dpr=${dpr} width=${width} mode=${mode} sponsorsHidden`);
        if (mode === 'store') {
          assert.equal(fm.sponsorsDisplay, 'none', `dpr=${dpr} width=${width} store sponsors computed display`);
          assert.equal(fm.sponsorsWidth, 0, `dpr=${dpr} width=${width} store sponsors width`);
          assert.equal(fm.sponsorsHeight, 0, `dpr=${dpr} width=${width} store sponsors height`);
        }
        if (width <= 480) {
          assert.equal(fm.sepDisplay, 'none', `dpr=${dpr} width=${width} narrow wrapped separator hidden`);
        }
        assert.ok(
          Math.abs(fm.offsetFromPaneMid) <= 0.5,
          `dpr=${dpr} width=${width} mode=${mode} offsetFromPaneMid=${fm.offsetFromPaneMid}`,
        );
        assert.ok(
          Math.abs(fm.offsetFromContentInnerMid) <= 0.5,
          `dpr=${dpr} width=${width} mode=${mode} offsetFromContentInnerMid=${fm.offsetFromContentInnerMid}`,
        );
        for (const lineOffset of fm.lineOffsetsFromPaneMid) {
          assert.ok(
            Math.abs(lineOffset) <= 0.5,
            `dpr=${dpr} width=${width} mode=${mode} wrapped lineOffset=${lineOffset}`,
          );
        }
      }
    }
  }

  assert.deepEqual(result.aboutPrivacy, {
    label: 'Privacy', text: 'Privacy policy', href: 'https://avanevis.com/privacy.html', target: '_blank', isUnderSupport: true,
  });
  assert.equal(result.aboutSupport.href, 'mailto:support@avanevis.com');
  assert.equal(result.aboutSupport.text, 'support@avanevis.com');
  assert.equal(result.aboutSupport.labelBefore, 'Copy');
  assert.equal(result.aboutSupport.labelAfterSuccess, 'Copied');
  assert.equal(result.aboutSupport.labelAfterUnavailable, 'Copy failed');
  assert.equal(result.aboutSupport.labelAfterRejected, 'Copy failed');
  assert.equal(result.aboutSupport.copiedText, 'support@avanevis.com');
  assert.equal(result.aboutSupport.dismissDisplayWhenHidden, 'none');
  assert.match(result.aboutCredits.direct, /25 European languages\), TinyASR \(Apache-2\.0, one small model for each language or a few related ones\) or optional Qwen3-ASR \(.*\) via CrispASR \(MIT\)\. Optional speaker labels/);
  assert.match(result.aboutCredits.store, /25 European languages\) or TinyASR \(Apache-2\.0, one small model for each language or a few related ones\)\. Optional speaker labels/);
  assert.doesNotMatch(result.aboutCredits.store, /Qwen3-ASR|CrispASR/);

  assert.equal(result.historySearch.placeholder, 'Search recordings…');
  assert.ok(
    result.historySearch.textWidth <= result.historySearch.availableWidth,
    `History search placeholder (${result.historySearch.textWidth}px) should fit within ${result.historySearch.availableWidth}px`,
  );
  assert.ok(
    result.historySearch.clearanceBeforeBadge >= 8,
    `History search placeholder should clear shortcut badge by >=8px (got ${result.historySearch.clearanceBeforeBadge}px)`,
  );

  assert.deepEqual(result.chatListFocus, { wide: true, collapsed: false, narrowClosed: false, narrowOpen: true, collapsedThenNarrowOpen: true });
  for (const [size, box] of Object.entries(result.chatScopeWindow)) {
    assert.ok(box.height >= 160 && box.top >= 0, `Chat scope window at ${size}: height=${box.height} top=${box.top}`);
  }
  assert.deepEqual(result.chatScopeSelect, { datesAboveButtons: true, listScrolls: true, panelScrolls: false });
  assert.ok(result.chatShortViewport.scrollHeight > 140, `Short Chat stream height=${result.chatShortViewport.scrollHeight}`);
  assert.ok(result.chatShortViewport.composerHeight <= 115, `Short Chat composer height=${result.chatShortViewport.composerHeight}`);
  assert.ok(result.chatShortViewport.sourcesHeight <= 145, `Short Chat expanded Sources height=${result.chatShortViewport.sourcesHeight}`);
  assert.equal(result.chatShortViewport.sourcesOverflowY, 'auto');
  assert.ok(
    result.chatShortViewport.sourcesScrollHeight > result.chatShortViewport.sourcesClientHeight,
    `Expanded Sources drawer should scroll (${result.chatShortViewport.sourcesScrollHeight} > ${result.chatShortViewport.sourcesClientHeight})`,
  );
});
