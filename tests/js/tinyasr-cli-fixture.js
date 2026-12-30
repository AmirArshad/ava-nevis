'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { getTinyAsrCliName, writeTinyAsrIntegrityManifest } = require('../../src/ai-addon/tinyasr-cli-integrity');
const { writeSpeakrsLinuxElfFixture } = require('./speakrs-linux-elf-fixture');

/** The smallest file with the headers of a Windows x64 program. */
function writeWindowsProgram(filePath, payload) {
  const header = Buffer.alloc(0x48, 0);
  header.write('MZ', 0, 'ascii');
  header.writeUInt32LE(0x40, 0x3c);
  header.write('PE\0\0', 0x40, 'ascii');
  header.writeUInt16LE(0x8664, 0x44);
  fs.writeFileSync(filePath, Buffer.concat([header, Buffer.from(payload)]));
}

/** The smallest file with the headers of a program for Apple Silicon. */
function writeMacProgram(filePath, payload) {
  const header = Buffer.alloc(32, 0);
  header.writeUInt32LE(0xfeedfacf, 0);
  header.writeUInt32LE(0x0100000c, 4);
  fs.writeFileSync(filePath, Buffer.concat([header, Buffer.from(payload)]));
}

/** A made-up tinyasr-cli with its integrity file, as the build stages them. */
function stageTinyAsrFixture(binDir, platform, { payload = 'tinyasr-cli', withPin = true } = {}) {
  fs.mkdirSync(binDir, { recursive: true });
  const cliPath = path.join(binDir, getTinyAsrCliName(platform));
  if (platform === 'win32') writeWindowsProgram(cliPath, payload);
  else {
    if (platform === 'darwin') writeMacProgram(cliPath, payload);
    else writeSpeakrsLinuxElfFixture(cliPath);
    fs.chmodSync(cliPath, 0o755);
  }
  if (withPin) writeTinyAsrIntegrityManifest(binDir, platform);
  return cliPath;
}

module.exports = { stageTinyAsrFixture, writeWindowsProgram };
