'use strict';

/**
 * Runs src/main.js and answers as Electron answers the page: by a structured copy, which keeps `undefined`, dates and
 * numbers that JSON would change. The stand-ins for Electron are those of the helper.
 *
 * Started with `fork(…, { serialization: 'advanced' })`. First message: what the window says at the start.
 */

const { createDesktop } = require('../../../src/helper/desktop');
const { useDesktop } = require('../../../src/main/desktop');

for (const name of ['log', 'info', 'debug']) console[name] = console.error;
const line = {
  sendEvent: (event, payload) => process.send({ event, payload }),
  tell: (tell, details = {}) => process.send({ tell, details }),
  ask: async (_what, _details, otherwise) => otherwise,
  whenSent: async () => {},
};
let app = null;
process.on('message', async ({ start, id, call, args }) => {
  if (start) {
    process.resourcesPath = start.resources;
    app = createDesktop(start, line);
    useDesktop(app.desktop);
    require('../../../src/main');
    return;
  }
  try {
    process.send({ id, value: await app.call(call, args) });
  } catch (error) {
    process.send({ id, error: { message: error.message } });
  }
});
process.on('disconnect', () => process.exit(0));
