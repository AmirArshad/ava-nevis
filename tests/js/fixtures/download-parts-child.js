'use strict';

// One download in a process of its own, against the server of the test: argv is the port and the options as JSON.
const http = require('node:http');
const https = require('node:https');
const { downloadKept } = require('../../../src/ai-addon/download-parts');

const [port, options] = [process.argv[2], JSON.parse(process.argv[3])];
https.get = (url, ...rest) => {
  const callback = rest.pop();
  return http.get(`http://127.0.0.1:${port}/${encodeURIComponent(url)}`, { ...rest[0], agent: false }, callback);
};
downloadKept({ ...options, onProgress: ({ downloaded }) => process.stdout.write(`${downloaded}\n`) }).then(
  () => process.exit(0),
  (error) => { console.error(error); process.exit(1); },
);
