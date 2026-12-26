'use strict';

const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');

/** FFmpeg played by the test, with a clock that the test turns. */
function fakeDecoder() {
  const children = [];
  const ticks = new Set();
  return {
    children,
    clocks: ticks,
    options: {
      setInterval: (tick) => { ticks.add(tick); return tick; },
      clearInterval: (tick) => { ticks.delete(tick); },
      limits: { stallTicks: 3 },
      spawn: () => {
        const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), killed: [] });
        child.end = async (code) => {
          await Promise.all([child.stdout, child.stderr].map((stream) => new Promise((resolve) => { stream.once('end', resolve); stream.end(); })));
          child.emit('close', code);
        };
        child.kill = (signal) => { child.killed.push(signal); void child.end(null); };
        child.says = async (stream, text) => {
          const heard = new Promise((resolve) => { child[stream].once('data', resolve); });
          child[stream].write(text);
          await heard;
        };
        children.push(child);
        return child;
      },
    },
    tick: (times = 1) => { for (let index = 0; index < times; index += 1) [...ticks].forEach((tick) => tick()); },
    async child(number) {
      while (children.length < number) await new Promise((resolve) => { setImmediate(resolve); });
      return children[number - 1];
    },
  };
}

module.exports = { fakeDecoder };
