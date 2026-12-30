'use strict';

// What a person does on the languages page of Settings, for the tests that run the page scripts on a made-up page.

const assert = require('node:assert/strict');

const settled = async () => { for (let i = 0; i < 30; i += 1) await new Promise((resolve) => { setImmediate(resolve); }); };

function languagePage({ page, run, byId, document }) {
  const showAll = () => {
    run('languagePageState.allOpen = true');
    page.renderLanguagePage();
  };
  const showLine = (code) => {
    run(`languagePageState.open = '${code}'`);
    page.renderLanguagePage();
  };
  const buttonsOf = (hostId) => byId(hostId).querySelectorAll('button').filter((button) => button.dataset.action);
  /** The button of a model in "All models". */
  const find = (action, modelId) => {
    showAll();
    return buttonsOf('languages-all-list').find((button) => button.dataset.action === action && button.dataset.modelId === modelId);
  };
  const click = async (action, modelId) => {
    const button = find(action, modelId);
    assert.ok(button, `${action} ${modelId}`);
    button.click();
    await settled();
  };
  const dialog = () => document.body.children.find((element) => element.className.includes('question-dialog'));
  /** Presses a button of the open question and returns what the question said. */
  const answer = async (id) => {
    const open = dialog();
    assert.ok(open, 'a question is open');
    const text = open.querySelectorAll('h2, p, label').map((element) => element.textContent).join('\n');
    open.querySelectorAll('button').find((button) => button.dataset.answer === id).click();
    await settled();
    return text;
  };
  /** Everything a model's card says in "All models". */
  const textOf = (modelId) => {
    showAll();
    return byId('languages-all-list').children.find((card) => card.dataset.modelId === modelId)?.textContent || '';
  };
  return { showAll, showLine, find, click, answer, dialog, textOf, settled };
}

module.exports = { languagePage };
