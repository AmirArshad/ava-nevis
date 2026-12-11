'use strict';

// Small PE32+ image with real import/delay descriptors and file-backed names.
function makeStoreLlamaPe({ imports = ['cublas64_13.dll'], delays = [] } = {}) {
  const bytes = Buffer.alloc(0x800);
  bytes.write('MZ');
  bytes.writeUInt32LE(0x80, 0x3c);
  bytes.write('PE\0\0', 0x80);
  bytes.writeUInt16LE(0x8664, 0x84);
  bytes.writeUInt16LE(1, 0x86);
  bytes.writeUInt16LE(0xf0, 0x94);
  bytes.writeUInt16LE(0x20b, 0x98);
  bytes.writeUInt32LE(16, 0x98 + 108);
  const section = 0x98 + 0xf0;
  bytes.writeUInt32LE(0x1000, section + 12);
  bytes.writeUInt32LE(0x600, section + 16);
  bytes.writeUInt32LE(0x200, section + 20);
  let nameAt = 0x500;
  for (const [names, index, tableAt, size, nameOffset] of [
    [imports, 1, 0x200, 20, 12], [delays, 13, 0x300, 32, 4],
  ]) {
    if (!names.length) continue;
    const directory = 0x98 + 112 + index * 8;
    bytes.writeUInt32LE(0x1000 + tableAt - 0x200, directory);
    bytes.writeUInt32LE((names.length + 1) * size, directory + 4);
    names.forEach((name, i) => {
      const descriptor = tableAt + i * size;
      if (index === 13) bytes.writeUInt32LE(1, descriptor);
      bytes.writeUInt32LE(0x1000 + nameAt - 0x200, descriptor + nameOffset);
      bytes.write(name, nameAt, 'ascii');
      nameAt += Buffer.byteLength(name) + 1;
    });
  }
  return bytes;
}
module.exports = { makeStoreLlamaPe };
