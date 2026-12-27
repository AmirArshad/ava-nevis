'use strict';

// What a disk or network share without a flush command answers.
const SYNC_UNSUPPORTED_CODES = new Set(['EINVAL', 'EISDIR', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP']);

module.exports = { SYNC_UNSUPPORTED_CODES };
