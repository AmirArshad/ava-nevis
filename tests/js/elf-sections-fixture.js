'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ELF64_EHDR_SIZE = 64;
const ELF64_SHDR_SIZE = 64;
const SHT_PROGBITS = 1;
const SHT_STRTAB = 3;

/**
 * Write a minimal little-endian ELF64 x86-64 shared object whose section header
 * table names exactly `sectionNames` (plus the null section and .shstrtab).
 */
function writeElfWithSections(filePath, sectionNames) {
  const names = [...sectionNames, '.shstrtab'];
  const nameOffsets = [];
  const strtabParts = [Buffer.from([0])];
  let strtabLength = 1;
  for (const name of names) {
    nameOffsets.push(strtabLength);
    const encoded = Buffer.from(`${name}\0`, 'latin1');
    strtabParts.push(encoded);
    strtabLength += encoded.length;
  }
  const strtab = Buffer.concat(strtabParts);
  const strtabOffset = ELF64_EHDR_SIZE;
  const shoff = strtabOffset + strtab.length + ((8 - (strtab.length % 8)) % 8);
  const shnum = names.length + 1;
  const buffer = Buffer.alloc(shoff + (shnum * ELF64_SHDR_SIZE));

  buffer.writeUInt32BE(0x7f454c46, 0);
  buffer[4] = 2; // ELFCLASS64
  buffer[5] = 1; // ELFDATA2LSB
  buffer[6] = 1; // EV_CURRENT
  buffer.writeUInt16LE(3, 16); // ET_DYN
  buffer.writeUInt16LE(62, 18); // EM_X86_64
  buffer.writeUInt32LE(1, 20);
  buffer.writeBigUInt64LE(BigInt(shoff), 0x28);
  buffer.writeUInt16LE(ELF64_EHDR_SIZE, 0x34);
  buffer.writeUInt16LE(ELF64_SHDR_SIZE, 0x3a);
  buffer.writeUInt16LE(shnum, 0x3c);
  buffer.writeUInt16LE(shnum - 1, 0x3e);
  strtab.copy(buffer, strtabOffset);

  names.forEach((name, index) => {
    const base = shoff + ((index + 1) * ELF64_SHDR_SIZE);
    const isStrtab = name === '.shstrtab';
    buffer.writeUInt32LE(nameOffsets[index], base);
    buffer.writeUInt32LE(isStrtab ? SHT_STRTAB : SHT_PROGBITS, base + 4);
    buffer.writeBigUInt64LE(BigInt(isStrtab ? strtabOffset : 0), base + 24);
    buffer.writeBigUInt64LE(BigInt(isStrtab ? strtab.length : 0), base + 32);
  });

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, buffer);
  return filePath;
}

const STRIPPED_PYTHON_SECTIONS = Object.freeze(['.dynsym', '.dynstr', '.text', '.symtab', '.strtab']);
const UNSTRIPPED_PYTHON_SECTIONS = Object.freeze([
  ...STRIPPED_PYTHON_SECTIONS,
  '.debug_info',
  '.rela.debug_info',
  '.debug_line',
]);

module.exports = {
  STRIPPED_PYTHON_SECTIONS,
  UNSTRIPPED_PYTHON_SECTIONS,
  writeElfWithSections,
};
