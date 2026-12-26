'use strict';

/** First-run setup does not open over a question that is waiting for its answer. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, settle } = require('./renderer-page-helpers');

/** A new user on the Record screen: nothing is recorded, nothing is set up, and setup is due. */
function open() {
  const loaded = loadRendererPage();
  const { page, set, document, byId } = loaded;
  const screen = byId('app-screen');
  const wizard = byId('onboarding-wizard-modal');
  wizard.classList.add('modal-overlay', 'hidden');
  document.body.append(screen, wizard);
  byId('record-mode-menu').hidden = true;
  // As in a real window: every element of the page is found, also one that was added later.
  document.querySelectorAll = (selector) => document.body.querySelectorAll(selector);
  byId('record-tab').classList.add('active');
  document.querySelector('.tab-pane.active').id = 'record-tab';
  page.renderOnboardingWizard = () => {};
  page.beginSetupLanguages = () => {};
  page.refreshQwen3AsrEngineStatus = async () => null;
  set({ recordingHydrated: true, isInitializing: false, recordingState: 'idle', parakeetEngineStatus: { status: 'not-installed' }, meetings: [] });
  const isOpen = () => !wizard.classList.contains('hidden');
  return { ...loaded, wizard, isOpen };
}

test('first-run setup opens for a new user when no question is open', async () => {
  const { page, isOpen } = open();
  assert.equal(await page.openOnboardingWizardAfterDeviceCheck({ attempts: 0 }), true);
  assert.equal(isOpen(), true);
});

test('first-run setup does not open over a question, whose buttons still answer', async () => {
  for (const [label, expected] of [['Cancel', false], ['Start recording', true]]) {
    const { page, document, isOpen } = open();
    const answer = page.askRecordingReminder();
    const question = document.body.children.at(-1);
    assert.equal(question.classList.contains('question-dialog'), true);

    assert.equal(await page.openOnboardingWizardAfterDeviceCheck({ attempts: 0 }), false);
    assert.equal(isOpen(), false);
    // An inert question takes no click in a real window.
    assert.equal(Boolean(question.inert), false, 'the question can still be clicked');
    question.querySelectorAll('button').find((button) => button.textContent === label).click();
    assert.equal(await answer, expected);
    await settle();
    assert.equal(document.body.children.some((child) => child.inert), false, 'the page is free again');

    // Setup was put off, not marked as done.
    assert.equal(page.loadSettings().onboardingCompleted, undefined);
    assert.equal(page.maybeOpenOnboardingWizard(), true, 'and is still due while nothing is recorded');
  }
});
