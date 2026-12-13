'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { createElectronTestLaunch } = require('./electron-test-helpers');

function runRendererFixture(signal) {
  const launch = createElectronTestLaunch(
    path.join(__dirname, 'history-detail-renderer-fixture.js'),
    { prefix: 'avanevis-history-detail-' },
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
      const marker = stdout.lastIndexOf('HISTORY_DETAIL_RESULT ');
      if (marker === -1) {
        reject(new Error(`Renderer fixture exited ${code} without a result.\n${stderr}\n${stdout}`));
        return;
      }
      const result = JSON.parse(stdout.slice(marker + 'HISTORY_DETAIL_RESULT '.length));
      if (result.error) {
        reject(new Error(result.error));
        return;
      }
      resolve(result);
    });
  });
}

function assertActionsReachable(measurement, minimumReadingHeight) {
  const detail = JSON.stringify(measurement);
  assert.ok(measurement.transcriptContentHeight >= minimumReadingHeight, detail);
  for (const button of measurement.buttons) {
    assert.equal(button.insidePane, true, `${button.id} extends outside the detail pane ${detail}`);
    assert.equal(button.reachable, true, `${button.id} stays clipped after scrolling ${detail}`);
  }
}

test('History and Chat preserve summary layout, pending edits, and keyboard controls', { timeout: 60000 }, async (t) => {
  const result = await runRendererFixture(t.signal);
  assert.ok(result.short.viewport.width >= 560 && result.short.viewport.width <= 660, JSON.stringify(result.short.viewport));
  assert.ok(result.short.viewport.height >= 360 && result.short.viewport.height <= 440, JSON.stringify(result.short.viewport));
  assertActionsReachable(result.short, 120);

  assert.ok(result.tallViewport.width >= 760 && result.tallViewport.width <= 860, JSON.stringify(result.tallViewport));
  assert.ok(result.tallViewport.height >= 860 && result.tallViewport.height <= 960, JSON.stringify(result.tallViewport));
  assertActionsReachable(result.tall, 200);

  assert.equal(result.summary.disabled, false);
  assert.match(result.summary.className, /\bis-loading\b/);
  assert.match(result.summary.className, /\bsummary-generation-active\b/);
  assert.equal(result.summary.hoverLabel, 'Cancel summary');
  assert.equal(result.summary.pointerEvents, 'auto');
  assert.notEqual(result.summary.color, 'rgba(0, 0, 0, 0)');
  assert.equal(result.summary.afterContent, 'none');
  assert.equal(result.hit.id, 'generate-summary-btn');
  assert.match(result.hoverAfter, /Cancel summary/);
  assert.equal(result.cancelCalls, 1);
  assert.equal(result.cancelling.pointerEvents, 'none');
  assert.equal(result.cancelCallsAfterBlockedClick, 1);

  assert.equal(result.install.pointerEvents, 'none');
  assert.equal(result.install.color, 'rgba(0, 0, 0, 0)');
  assert.notEqual(result.install.afterContent, 'none');

  assert.equal(result.speakerSave.readBeforeSummarySave, 0);
  assert.equal(result.speakerSave.preparedName, 'Maya Chen');
  for (const style of result.speakerSave.sectionStyles) {
    assert.deepEqual(style, result.speakerSave.sectionStyles[0]);
    assert.equal(style[1], '13px');
    assert.equal(style[5], 'none');
  }
  assert.equal(result.speakerSave.selectionBeforeSave, 'meeting-1');
  assert.equal(result.speakerSave.readBeforeSwitchSave, 0);
  assert.equal(result.speakerSave.selected, 'meeting-2');
  assert.deepEqual(result.speakerSave.reads, ['meeting-2']);

  assert.equal(result.chatAndTags.historyFocusRestored, true);
  assert.equal(result.chatAndTags.scopeFocusRestored, true);
  assert.equal(result.chatAndTags.escapeClosesScope, true);
  assert.deepEqual(result.chatAndTags.overflow, { maxHeight: '468px', overflowY: 'auto', topClipped: false });
  assert.equal(result.chatAndTags.scopeListLayout.popoverWidth, 460);
  assert.equal(result.chatAndTags.scopeListLayout.popoverHorizontalOverflow, false);
  assert.equal(result.chatAndTags.scopeListLayout.listMaxHeight, '240px');
  assert.equal(result.chatAndTags.scopeListLayout.listHorizontalOverflow, false);
  assert.match(result.chatAndTags.scopeListLayout.dateText, /^Nov 22, \d{1,2}:\d{2}\s[AP]M$/);
  assert.equal(result.chatAndTags.scopeListLayout.dateHasTitle, true);
  assert.equal(result.chatAndTags.scopeListLayout.dateSingleLine, true);
  assert.equal(result.chatAndTags.scopeListLayout.dateAlignedRight, true);
  assert.ok(result.chatAndTags.scopeListLayout.titleWidth >= 240, JSON.stringify(result.chatAndTags.scopeListLayout));
  assert.equal(result.chatAndTags.scopeListLayout.titleTruncated, true);
  assert.equal(result.chatAndTags.unavailableControls.sendDisabled, true);
  assert.ok(result.chatAndTags.unavailableControls.starterDisabled.length);
  assert.ok(result.chatAndTags.unavailableControls.starterDisabled.every(Boolean));
  assert.equal(result.chatAndTags.availableControls.emptySendDisabled, true);
  assert.equal(result.chatAndTags.availableControls.sendDisabled, false);
  assert.ok(result.chatAndTags.availableControls.starterDisabled.every((disabled) => !disabled));
  assert.deepEqual(result.chatAndTags.recoveryCards, ['ready', 'ready', 'unavailable']);
  assert.deepEqual(result.chatAndTags.sourceChip, { marginRight: '0px', textTransform: 'none' });
});
