'use strict';

/**
 * Pictures of today's page, one PNG for each screen and state, from the made-up library in ./library. The window of
 * v0.6.0 is compared with them. No window is ever shown.
 *
 *   node tests/pictures/take.js --out <folder> [--only <part of a name>]
 *
 * <folder> also gets the catalog of all its pictures (see README.md). The screens are in screens.js.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PROCESSES = 3;
const option = (name) => {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? process.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3) : process.argv[at + 1];
};

if (process.versions.electron) startElectron();
else run().catch((error) => { console.error(error.message); process.exitCode = 1; });

/** Electron shows an error box for what nothing catches. A listener of our own keeps it off the screen. */
function startElectron() {
  const fail = (error) => process.stdout.write(`\nPICTURES ${JSON.stringify({ taken: 0, problems: [error.stack || String(error)] })}\n`, () => process.exit(1));
  process.on('uncaughtException', fail);
  try {
    require('./shoot').shoot({ out: option('out'), only: option('only') || '', shard: option('shard') });
  } catch (error) {
    fail(error);
  }
}

async function run() {
  const { spawn } = require('node:child_process');
  const { assertElectronCanLaunch, buildElectronTestEnv } = require('../js/electron-test-helpers');
  if (!option('out')) throw new Error('Usage: node tests/pictures/take.js --out <folder> [--only <name>]');
  assertElectronCanLaunch();
  const out = path.resolve(option('out'));
  fs.mkdirSync(out, { recursive: true });
  // A full run leaves no picture of an older one behind.
  if (!option('only')) for (const file of fs.readdirSync(out)) if (/--(dark|light)--[a-z0-9]+\.png$/.test(file)) fs.rmSync(path.join(out, file));
  if (!option('only')) fs.rmSync(path.join(out, 'text'), { recursive: true, force: true });
  const started = Date.now();
  const results = await Promise.all(Array.from({ length: PROCESSES }, (_, index) => new Promise((resolve) => {
    const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-pictures-'));
    const env = { ...buildElectronTestEnv(), TZ: 'UTC', LANG: 'en_US.UTF-8' };
    const child = spawn(require('electron'), [__filename, `--user-data-dir=${userData}`, '--out', out, '--only', option('only') || '', `--shard=${index}/${PROCESSES}`], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let text = '';
    let errors = '';
    child.stdout.on('data', (data) => { text += data; });
    child.stderr.on('data', (data) => { errors += data; });
    child.on('close', (code) => {
      fs.rmSync(userData, { recursive: true, force: true });
      const line = text.split('\n').find((item) => item.startsWith('PICTURES '));
      resolve(line ? JSON.parse(line.slice('PICTURES '.length)) : { taken: 0, problems: [`process ${index} ended with ${code}: ${errors.slice(-2000)}`] });
    });
  })));
  const taken = results.reduce((sum, result) => sum + result.taken, 0);
  const problems = results.flatMap((result) => result.problems);
  writeIndex(out);
  require('./catalog').writeCatalog(out);
  for (const problem of problems) console.log(problem);
  console.log(`${taken} pictures in ${Math.round((Date.now() - started) / 1000)} s, ${problems.length} problems. Index: ${path.relative(process.cwd(), path.join(out, 'index.html'))}`);
  if (problems.length || !taken) process.exitCode = 1;
}

function writeIndex(out) {
  const groups = new Map();
  for (const file of fs.readdirSync(out).filter((name) => name.endsWith('.png')).sort()) {
    const [name] = file.split('--');
    const area = name.split('-')[0];
    if (!groups.has(area)) groups.set(area, new Map());
    if (!groups.get(area).has(name)) groups.get(area).set(name, []);
    groups.get(area).get(name).push(file);
  }
  const body = [...groups].map(([area, names]) => `<h2 id="${area}">${area}</h2>${[...names].map(([name, files]) => `<h3>${name}</h3><div>${files.map((file) => `<figure><a href="${file}"><img loading="lazy" src="${file}" alt="${file}"></a><figcaption>${file.slice(name.length + 2, -4).replace('--', ', ')}</figcaption></figure>`).join('')}</div>`).join('')}`).join('\n');
  fs.writeFileSync(path.join(out, 'index.html'), `<!doctype html><meta charset="utf-8"><title>Pictures of the Electron page</title>
<style>body{font:14px system-ui;margin:24px;background:#777;color:#fff}div{display:flex;flex-wrap:wrap;gap:12px}figure{margin:0}img{width:420px;height:auto;display:block}nav a{color:#fff;margin-right:12px}</style>
<nav>${[...groups.keys()].map((area) => `<a href="#${area}">${area}</a>`).join('')}</nav>
${body}
`);
}
