'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const pkg = require('../../package.json');
const ROOT = path.join(__dirname, '..', '..');
const installer = fs.readFileSync(path.join(ROOT, 'build', 'installer.nsh'), 'utf8').replace(/\r\n/g, '\n');
const EXE = `${pkg.build.productName}.exe`;
const SHORTCUT = `${pkg.build.nsis.shortcutName}.lnk`;

function readMacro(name) {
  const match = installer.match(new RegExp(`^!macro ${name}\\b.*\\n([\\s\\S]*?)^!macroend`, 'm'));
  assert.ok(match, `expected ${name} in build/installer.nsh`);
  return match[1];
}

// The PowerShell text exactly as NSIS hands it over: joined lines, "$$" as "$".
function readIconScript() {
  const match = installer.match(/!define AVANEVIS_SHORTCUT_ICON_SCRIPT "([^"]*)"/);
  assert.ok(match, 'expected the shortcut icon script in build/installer.nsh');
  return match[1].replace(/\\\n/g, '').replaceAll('$$', '$');
}

function runPowerShell(script, env) {
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
    timeout: 60000,
    windowsHide: true,
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

test('the shortcut icon in the installer is a complete Windows icon file', () => {
  const icon = fs.readFileSync(path.join(ROOT, 'build', 'icon.ico'));
  assert.deepEqual([icon.readUInt16LE(0), icon.readUInt16LE(2)], [0, 1]);
  const sizes = [];
  for (let index = 0; index < icon.readUInt16LE(4); index += 1) {
    const entry = 6 + index * 16;
    sizes.push(icon[entry] || 256);
    const length = icon.readUInt32LE(entry + 8);
    assert.ok(length > 0 && icon.readUInt32LE(entry + 12) + length <= icon.length, `icon image ${index} is cut off`);
  }
  for (const size of [16, 32, 48, 256]) assert.ok(sizes.includes(size), `icon has no ${size} pixel image`);
  assert.equal(pkg.build.directories.buildResources, 'build');
  assert.match(readMacro('customInstall'), /File "\/oname=\$R9" "\$\{BUILD_RESOURCES_DIR\}\\icon\.ico"/);
});

test('each install writes the shortcut icon under a new name and only repoints shortcuts that exist', () => {
  const install = readMacro('customInstall');
  assert.match(install, /CoCreateGuid\(g \.r0\)'\n\s*StrCpy \$R9 "\$INSTDIR\\resources\\shortcut-icon-\$0\.ico"/);
  // Shortcuts never point at an icon that was not written.
  assert.match(install, /File [^\n]*\n\s*\$\{ifNot\} \$\{Errors\}\n[\s\S]*Call avanevisUpdateShortcutIcons/);
  assert.match(install, /\$newDesktopLink\|\$newStartMenuLink/);
  // Pins belong to the user who started setup, not to the account that elevated it.
  assert.match(install, /UAC_AsUser_Call Function avanevisUpdateUserShortcutIcons/);
  const header = readMacro('customHeader');
  assert.match(header, /SetShellVarContext current\n[^\n]*\$QUICKLAUNCH\\User Pinned\\TaskBar\\\*\.lnk/);
  assert.match(header, /\$\{if\} \$installMode == "all"\n\s*SetShellVarContext all/);
  // 64-bit, so that Program Files in a pinned shortcut is read and saved correctly.
  assert.match(header, /\$WINDIR\\Sysnative\\WindowsPowerShell/);
  assert.doesNotMatch(installer, /CreateShortCut/i);
  assert.doesNotMatch(readMacro('customUnInstall'), /TaskBar|QUICKLAUNCH/i);
});

test('the icon update changes only the icon of shortcuts to this install', { skip: process.platform !== 'win32' }, () => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'shortcut icons é [1] '));
  try {
    const app = path.join(root, 'AvaNevis');
    const pins = path.join(root, 'TaskBar');
    const desktop = path.join(root, 'Desktop');
    const oldIcon = path.join(app, 'resources', 'shortcut-icon-old.ico');
    const newIcon = path.join(app, 'resources', 'shortcut-icon-new.ico');
    for (const dir of [path.join(app, 'resources'), pins, desktop, path.join(root, 'Other')]) fs.mkdirSync(dir, { recursive: true });
    for (const exe of [path.join(app, EXE), path.join(root, 'Other', EXE)]) fs.writeFileSync(exe, 'stub');
    fs.copyFileSync(path.join(ROOT, 'build', 'icon.ico'), newIcon);

    const exe = path.join(app, EXE);
    const imageres = path.join(process.env.SystemRoot, 'System32', 'imageres.dll');
    const links = [
      { file: path.join(desktop, SHORTCUT), target: exe, args: '', icon: exe },
      { file: path.join(pins, 'pin é.lnk'), target: exe, args: '--keep me', icon: exe },
      { file: path.join(pins, 'after an update.lnk'), target: exe, args: '', icon: oldIcon },
      { file: path.join(pins, 'own icon.lnk'), target: exe, args: '', icon: imageres },
      { file: path.join(pins, 'other install.lnk'), target: path.join(root, 'Other', EXE), args: '', icon: path.join(root, 'Other', EXE) },
    ];
    const template = path.join(root, 'template.lnk');
    const env = { TEST_LINKS: Buffer.from(JSON.stringify(links)).toString('base64'), TEST_TEMPLATE: template };
    const readLinks = "$links = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:TEST_LINKS)) | ConvertFrom-Json; $sh = New-Object -ComObject Shell.Application; ";
    const getLink = '$dir = [IO.Path]::GetDirectoryName($_.file); $link = $sh.NameSpace($dir).ParseName([IO.Path]::GetFileName($_.file)).GetLink; ';
    runPowerShell(`${readLinks}
      $local = [IO.Path]::Combine($env:TEMP, [Guid]::NewGuid().ToString() + '.lnk');
      $w = (New-Object -ComObject WScript.Shell).CreateShortcut($local); $w.TargetPath = $env:COMSPEC; $w.Save();
      [IO.File]::Move($local, $env:TEST_TEMPLATE);
      $links | ForEach-Object { [IO.File]::Copy($env:TEST_TEMPLATE, $_.file); ${getLink}
        $link.Path = $_.target; $link.Arguments = $_.args; $link.Description = 'd'; $link.SetIconLocation($_.icon, 0); $link.Save() }`, env);
    const read = () => JSON.parse(runPowerShell(`${readLinks}
      ConvertTo-Json -Compress @($links | ForEach-Object { ${getLink} $icon = ''; [void]$link.GetIconLocation([ref]$icon);
        [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($link.Path, $link.Arguments, $link.Description, $icon -join '|'))) })`, env))
      .map((line) => Buffer.from(line, 'base64').toString('utf8'));
    const expected = (iconOf) => links.map((link) => [link.target, link.args, 'd', iconOf(link)].join('|'));
    assert.deepEqual(read(), expected((link) => link.icon));
    const untouched = links.slice(3).map((link) => fs.readFileSync(link.file));

    runPowerShell(readIconScript(), {
      AVANEVIS_SHORTCUTS: [path.join(desktop, SHORTCUT), path.join(root, 'Start Menu', SHORTCUT), path.join(root, 'AvaNevis.lnk'), path.join(pins, '*.lnk')].join('|'),
      AVANEVIS_SHORTCUT_ICON: newIcon,
      AVANEVIS_INSTALL_DIR: app,
    });

    assert.deepEqual(read(), expected((link) => (links.indexOf(link) < 3 ? newIcon : link.icon)));
    assert.deepEqual(links.slice(3).map((link) => fs.readFileSync(link.file)), untouched);
    // A shortcut that the user removed does not come back.
    assert.deepEqual(fs.readdirSync(root).sort(), ['AvaNevis', 'Desktop', 'Other', 'TaskBar', 'template.lnk']);
    assert.equal(fs.readdirSync(pins).length, 4);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
