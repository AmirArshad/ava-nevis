'use strict';

/**
 * Settings shows one area at a time. Every way into it must land in the right area, in sight and with the focus, also
 * while the first opening still draws the cards. See tests/fixtures/electron/settings-areas.js for the table.
 */

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { availableParallelism } = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createElectronTestLaunch } = require('./electron-test-helpers');

const AREAS = ['General', 'Transcription', 'Recording & Export', 'GPU Acceleration', 'AI Add-ons', 'Storage & Data', 'Keyboard Shortcuts', 'Updates', 'About'];

async function readPage(signal, part) {
  const launch = createElectronTestLaunch(path.resolve(__dirname, '../fixtures/electron/settings-areas.js'), { prefix: 'avanevis-settings-areas-', extraArgs: ['--mute-audio', `--part=${part}`] });
  try {
    const output = await new Promise((resolve, reject) => {
      const child = spawn(launch.electronBinary, launch.args, { env: launch.env, windowsHide: true });
      signal.addEventListener('abort', () => child.kill('SIGKILL'), { once: true });
      let text = '';
      child.stdout.on('data', (chunk) => { text += chunk; });
      child.stderr.on('data', (chunk) => { text += chunk; });
      child.on('error', reject);
      child.on('close', () => resolve(text));
    });
    const line = output.split(/\r?\n/).find((item) => item.startsWith('SETTINGS_AREAS '));
    assert.ok(line, `the page gave no result:\n${output}`);
    const result = JSON.parse(line.slice('SETTINGS_AREAS '.length));
    assert.equal(result.error, undefined, result.error);
    return result;
  } finally {
    launch.cleanup();
  }
}

/** Runs `read` for every part, a few at a time: eight windows at once starve a hosted Mac, and the tests beside this one. */
async function readParts(parts, read) {
  const results = [];
  let next = 0;
  const work = async () => {
    while (next < parts.length) {
      const index = next;
      next += 1;
      results[index] = await read(parts[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.max(2, Math.min(parts.length, Math.floor(availableParallelism() / 2))) }, work));
  return results;
}

test('Settings, one area at a time', { timeout: 300000 }, async (t) => {
  const shares = [0, 1, 2, 3];
  const [session, signs, layout, contrast, ...tables] = await readParts(
    ['session', 'signs', 'layout', 'contrast', ...shares.map((share) => `routes,${share},${shares.length}`)], (part) => readPage(t.signal, part),
  );
  const routes = Object.assign({}, ...tables);

  for (const [name, route] of Object.entries(routes)) {
    await t.test(`${name} leads to its place`, () => {
      for (const way of ['warm', 'cold']) {
        const result = route[way];
        if (!result) continue;
        assert.equal(result.error, undefined, `${way}: ${result.error}`);
        for (const landing of [result.first, result.landing].filter(Boolean)) {
          assert.deepEqual([landing.isSettings, landing.areas, landing.current], [true, [route.area], [route.area]], way);
        }
        const { landing } = result;
        assert.ok(landing.isFocused, `${way}: the focus is on "${landing.focused}"`);
        assert.ok(landing.isInSight, `${way}: "${landing.focused}" is not in sight`);
        assert.ok(landing.isUnfolded, way);
        assert.doesNotMatch(landing.focused, /cancel|remove/i);
        if (!route.isLink) assert.ok(landing.outline >= 2, `${way}: no outline`);
        assert.ok([route.area, 'outside'].includes(landing.nextStop), `${way}: Tab goes on in ${landing.nextStop}`);
      }
    });
  }

  await t.test('a new start opens General, and later the area that was used last', () => {
    assert.equal(session.atStart, 'general-settings');
    assert.deepEqual(session.again, ['updates-settings', 'Settings']);
  });

  await t.test('the keyboard reaches the links and the chosen area, and no hidden one', () => {
    assert.equal(session.stops.filter((stop) => stop === 'link').length, AREAS.length);
    assert.deepEqual([...new Set(session.stops)].filter((stop) => stop !== 'settings'), ['link', 'updates-settings']);
    assert.deepEqual(session.byEnter, ['about-settings', 'About']);
  });

  await t.test('nine links, and one of each group in General', () => {
    assert.deepEqual(session.links, AREAS);
    assert.deepEqual(session.single, Array(5).fill('1 general-settings'));
  });

  await t.test('a person who scrolls while the cards are drawn is left alone', () => {
    assert.deepEqual(session.scrolledAway, [0, 'Repair'], 'the focus lands, and the place stays as it was scrolled');
  });

  await t.test('a link tells of a repair and of a download at the same time, to everyone', () => {
    assert.deepEqual(signs.repair, {
      'transcription-settings': { shown: '', warns: true, spoken: 'Transcription, Needs repair' },
      'ai-addons-settings': { shown: '', warns: true, spoken: 'AI Add-ons, Needs repair' },
    });
    assert.deepEqual(signs.both['ai-addons-settings'], { shown: '↓42%', warns: true, spoken: 'AI Add-ons, Needs repair, Downloading 42%' });
    assert.deepEqual(signs.updates, { shown: '↓12%', warns: false, spoken: 'Updates, Downloading 12%' });
  });

  await t.test('a hidden area goes on with its work, and what needs the person comes first, once', () => {
    assert.equal(signs.areaMeanwhile, 'general-settings');
    assert.equal(signs.hiddenProgress, '43%');
    assert.deepEqual(signs.attention, ['qwen3.5-9b-q4-k-m', 'gemma-4-12b']);
    assert.equal(signs.cards[0], signs.cards[1]);
  });

  await t.test('the links stand on the left from 1000 px and above the area below that', () => {
    for (const name of ['wide', 'edge']) assert.ok(layout[name].links.right <= layout[name].content.left, name);
    for (const name of ['belowEdge', 'narrow', 'zoomed', 'manyRows']) assert.ok(layout[name].links.bottom <= layout[name].content.top, name);
    for (const [name, view] of Object.entries(layout)) {
      assert.equal(view.sideways, 0, `${name} scrolls sideways`);
      assert.equal(view.pageScrolls, false, name);
      assert.ok(view.isCurrentInSight, name);
      assert.ok(view.contentScrolls, name);
    }
    for (const name of ['narrow', 'zoomed', 'manyRows']) assert.ok(layout[name].links.bottom - layout[name].links.top <= layout[name].height * 0.32 + 1, name);
    assert.ok(layout.manyRows.linksScroll);
  });

  await t.test('every text has a contrast of at least 4.5 in both looks', () => {
    for (const [look, { count, low }] of Object.entries(contrast)) {
      assert.ok(count > 200, `${look}: only ${count} texts were read`);
      assert.deepEqual(low, [], look);
    }
  });
});
