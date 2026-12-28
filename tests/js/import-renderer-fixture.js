'use strict';
const { app, BrowserWindow } = require('electron');
const path = require('path');
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 1280, height: 860, webPreferences: { contextIsolation: false, preload: path.join(__dirname, 'import-renderer-preload.js') } });
  let result;
  try {
    await win.loadFile(path.join(__dirname, '../../src/renderer/index.html'));
    result = await win.webContents.executeJavaScript(`(async () => {
      document.getElementById('loading-screen')?.remove();
      // Waits for the state that is read next. On a timeout the test's assertion says what is missing.
      const until = async (ready) => {
        for (const end = Date.now() + 5000; !ready() && Date.now() < end;) await new Promise(resolve => setTimeout(resolve, 2));
      };
      // A short wait before a check that something did not change.
      const settle = () => new Promise(resolve => setTimeout(resolve, 30));
      const element = (id) => document.getElementById(id);
      const dialogReady = () => !element('import-audio-modal').classList.contains('hidden') && !element('import-audio-submit').hidden && !element('import-audio-submit').disabled;
      const imported = () => element('import-audio-title').textContent === 'Imported into History';
      const focused = (id) => document.activeElement.id === id;
      activateTab('record');
      const button = document.getElementById('import-audio-button');
      const railButton = document.getElementById('import-audio-rail-button');
      railButton.focus(); railButton.click();
      const railHistory = document.querySelector('.rail-btn[data-tab="history"]');
      const historyOpened = document.getElementById('history-tab').classList.contains('active') && railHistory.getAttribute('aria-current') === 'page';
      await until(dialogReady);
      const modal = document.getElementById('import-audio-modal');
      const opened = !modal.classList.contains('hidden');
      const name = document.getElementById('import-audio-name').textContent;
      const focus = document.activeElement.id;
      const inert = document.getElementById('history-tab').closest('body > *')?.inert;
      const resultActionsHidden = ['import-audio-open', 'import-audio-retry', 'import-audio-another'].every((id) =>
        getComputedStyle(document.getElementById(id)).display === 'none');
      const languageCollapsed = document.getElementById('import-audio-language-details')?.open === false;
      document.getElementById('import-audio-submit').click();
      await until(() => focused('import-audio-open'));
      const resultTitle = document.getElementById('import-audio-title').textContent;
      const resultFocus = document.activeElement.id;
      window.__importTest.queue({ seq: 10, jobs: [{ meetingId: 'new', status: 'active', phase: 'transcribing' }] });
      const activeStatus = document.getElementById('import-audio-status').textContent;
      window.__importTest.queue({ seq: 11, jobs: [{ meetingId: 'new', status: 'active', phase: 'completed' }] });
      const readyStatus = document.getElementById('import-audio-status').textContent;
      window.__importTest.queue({ seq: 10, jobs: [{ meetingId: 'new', status: 'active', phase: 'transcribing' }] });
      const staleStatus = document.getElementById('import-audio-status').textContent;
      const call = window.__importTest.calls[0];
      document.getElementById('import-audio-cancel').click();
      const closed = modal.classList.contains('hidden'); const restored = document.activeElement.id;
      await loadMeetingHistory();
      window.__importTest.transcript = '# Recording Awaiting Transcription\\n\\nThe recording was saved successfully, but a transcript is not available yet.';
      await selectMeeting('new');
      const placeholderText = document.getElementById('meeting-transcript').textContent;
      const hasActivity = [...document.querySelectorAll('#meeting-transcript button')].some(button => button.textContent === 'Cancel');
      window.__importTest.transcript = 'A previous transcript';
      currentMeetingId = null; await selectMeeting('new');
      const previousText = document.getElementById('meeting-transcript').textContent;
      activateTab('record');
      transcriptionQueueState = { jobs: [{ meetingId: 'new', title: 'Long meeting', status: 'active', phase: 'transcribing' }], seq: 20 };
      renderActivityList();
      const cancelAction = [...document.querySelectorAll('.activity-row button')].find(button => button.textContent === 'Cancel');
      cancelAction.focus();
      transcriptionQueueState = { jobs: [{ meetingId: 'new', title: 'Long meeting', status: 'failed', phase: 'cancelled' }], seq: 21 };
      renderActivityList();
      const cancelChip = document.querySelector('.activity-row .recording-row-state').textContent;
      const rowFocus = document.activeElement.closest('.activity-row')?.dataset.meetingId;
      activateTab('history');
      document.getElementById('meeting-title-edit').click();
      const titleInput = document.getElementById('meeting-title-input');
      titleInput.value = 'Draft title'; titleInput.focus(); railButton.focus(); railButton.click();
      await settle();
      const draftPreserved = document.getElementById('meeting-title-edit-form').style.display === 'flex' && titleInput.value === 'Draft title';
      await until(dialogReady);
      document.getElementById('import-audio-submit').click();
      await until(() => focused('import-audio-open'));
      document.getElementById('import-audio-open').click();
      const returnedToEdit = document.activeElement.id === 'meeting-title-input';
      document.getElementById('meeting-title-cancel').click();
      await until(() => focused('cap-play-btn'));
      const finalFocus = document.activeElement.id;
      window.__importTest.status = 'failed';
      window.__importTest.queue({ seq: 100, jobs: [{ meetingId: 'new', status: 'failed' }] });
      await until(() => element('retry-transcription-btn').style.display !== 'none' && /transcription failed/.test(element('transcript-retry').textContent));
      const failedRetryVisible = document.getElementById('retry-transcription-btn').style.display !== 'none';
      const failedText = document.getElementById('transcript-retry').textContent;
      window.__importTest.status = 'completed';
      window.__importTest.transcript = 'Finished transcript';
      window.__importTest.queue({ seq: 101, jobs: [{ meetingId: 'new', status: 'ready' }] });
      await until(() => element('retry-transcription-btn').style.display === 'none' && /Finished transcript/.test(element('meeting-transcript').textContent));
      const readyText = document.getElementById('meeting-transcript').textContent;
      const readyRetryHidden = document.getElementById('retry-transcription-btn').style.display === 'none';
      let releaseList;
      window.__importTest.listGate = new Promise(resolve => { releaseList = resolve; });
      button.click(); await until(dialogReady);
      document.getElementById('import-audio-submit').click(); await until(imported);
      document.getElementById('import-audio-cancel').click();
      releaseList(); window.__importTest.listGate = null;
      await settle();
      const focusAfterDismiss = document.activeElement.id;
      let releaseOpenList;
      window.__importTest.listGate = new Promise(resolve => { releaseOpenList = resolve; });
      window.__importTest.nextResult = { success: true, meeting: { id: 'fresh', title: 'Fresh', date: new Date().toISOString(), duration: '0:01', transcriptionStatus: 'pending' } };
      button.click(); await until(dialogReady);
      document.getElementById('import-audio-submit').click(); await until(() => imported() && !element('import-audio-open').hidden);
      document.getElementById('import-audio-open').click(); await until(() => focused('cap-play-btn'));
      const immediateOpenId = currentMeetingId;
      releaseOpenList(); window.__importTest.listGate = null;
      await settle();
      const immediateOpenFocus = document.activeElement.id;
      return { historyOpened, opened, name, focus, inert, resultActionsHidden, languageCollapsed, resultTitle, resultFocus, activeStatus, readyStatus, staleStatus, call, closed, restored, draftPreserved, returnedToEdit, finalFocus, placeholderText, hasActivity, previousText, cancelChip, rowFocus, failedRetryVisible, failedText, readyText, readyRetryHidden, focusAfterDismiss, immediateOpenId, immediateOpenFocus };
    })()`, true);
    win.setContentSize(420, 360);
    win.webContents.enableDeviceEmulation({
      screenPosition: 'desktop',
      screenSize: { width: 420, height: 360 },
      viewSize: { width: 420, height: 360 },
    });
    result.shortWindowLayout = await win.webContents.executeJavaScript(`(async () => {
      document.getElementById('import-audio-button').click();
      await new Promise(resolve => setTimeout(resolve, 50));
      const dialog = document.querySelector('#import-audio-modal .modal-content');
      document.getElementById('import-audio-name').textContent = 'QuarterlyPlanningSession'.repeat(10) + '.wav';
      const langDetails = document.getElementById('import-audio-language-details');
      if (langDetails) langDetails.open = true;
      dialog.getAnimations().forEach(animation => animation.finish());
      const footer = dialog.querySelector('.modal-actions');
      const formBody = dialog.querySelector('.modal-body');
      const lastField = document.getElementById('import-audio-language');
      const initialFooterTop = footer.getBoundingClientRect().top;
      formBody.scrollTop = formBody.scrollHeight;
      const dialogBounds = dialog.getBoundingClientRect();
      const footerBounds = footer.getBoundingClientRect();
      return {
        dialogFits: dialogBounds.top >= 0 && dialogBounds.bottom <= innerHeight,
        bodyScrolls: formBody.scrollHeight > formBody.clientHeight && formBody.scrollTop > 0,
        bodyFitsWidth: formBody.scrollWidth <= formBody.clientWidth,
        footerVisible: footerBounds.bottom <= dialogBounds.bottom &&
          footerBounds.top > lastField.getBoundingClientRect().bottom,
        footerStaysPut: footerBounds.top === initialFooterTop
      };
    })()`, true);
  } catch (error) { result = { error: error.stack || String(error) }; }
  process.stdout.write('IMPORT_RENDERER_RESULT ' + JSON.stringify(result) + '\n');
  app.exit(result.error ? 1 : 0);
});
