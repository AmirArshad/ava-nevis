'use strict';

/** Made-up `downloadFacts` of the shape main sends. No number here is a fact about a real file. */

const source = (overrides = {}) => ({
  role: 'original', host: 'huggingface.co', repository: 'maker/model', revision: 'b'.repeat(40), version: null, ...overrides,
});

const part = (overrides = {}) => ({
  kind: 'model',
  bytes: 1006809760,
  fileCount: 1,
  sources: [source({ role: 'copy', repository: 'avanevis/model', revision: 'a'.repeat(40) }), source()],
  licenses: ['Apache-2.0'],
  licensesConfirmed: true,
  ...overrides,
});

const runtimePart = (overrides = {}) => part({
  kind: 'runtime',
  bytes: 10014052,
  sources: [source({ host: 'github.com', repository: 'maker/runtime', revision: null, version: 'v0.8.60' })],
  licenses: ['MIT'],
  ...overrides,
});

const facts = (overrides = {}) => ({
  totalBytes: 1016823812, upperBound: false, parts: [part(), runtimePart()], ...overrides,
});

/** One model file of `bytes`, for places that only care about the total. */
const factsOf = (bytes, overrides = {}) => facts({ totalBytes: bytes, parts: [part({ bytes })], ...overrides });

module.exports = { facts, factsOf, part, runtimePart, source };
