// Auto quality: when the connection gets faster, the better quality shows within seconds instead of after
// everything already downloaded in the lower quality has played (up to a minute).
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const player = read('web/player.js');

function load() {
  const block = player.slice(player.indexOf('const UPGRADE_CHECK_MS'), player.indexOf('/** Attaches hls.js;'))
    .replace(/^export /gm, '');
  const context = { setInterval: jest.fn(() => 7), clearInterval: jest.fn() };
  vm.runInNewContext(`${block}\n;globalThis.upgradeSoon = upgradeSoon;`, context);
  return context;
}

// Levels by bitrate, as hls.js sorts them: 360p, 480p, 720p, 1080p.
function setup({ bufferedLevel = 0, best = 3, auto = true, paused = false } = {}) {
  const context = load();
  const handlers = {};
  const stream = { nextLevelSwitch: jest.fn(), getBufferedFrag: jest.fn(() => (bufferedLevel === null ? null : { level: bufferedLevel })) };
  const hls = {
    levels: [{ bitrate: 8e5 }, { bitrate: 1.5e6 }, { bitrate: 3.1e6 }, { bitrate: 3.8e6 }],
    autoLevelEnabled: auto, nextAutoLevel: best, streamController: stream,
    on: (event, fn) => { handlers[event] = fn; },
  };
  const media = { paused, currentTime: 30 };
  let clock = 100000;
  const check = context.upgradeSoon(hls, { Events: { DESTROYING: 'destroying' } }, media, () => clock);
  return { check, hls, stream, media, handlers, context, tick: (ms) => { clock += ms; } };
}

test('switches up when the video buffered ahead is worse than what Auto would pick now', () => {
  const { check, stream, context } = setup();
  expect(context.setInterval).toHaveBeenCalledWith(check, 2000);
  check();
  expect(stream.getBufferedFrag).toHaveBeenCalledWith(45); // past the segment playing and the next one
  expect(stream.nextLevelSwitch).toHaveBeenCalledTimes(1);
});

test('leaves the buffer alone when it is already good enough, empty, paused or on a chosen quality', () => {
  for (const options of [{ bufferedLevel: 3 }, { bufferedLevel: 3, best: 2 }, { bufferedLevel: null }, { paused: true }, { auto: false }]) {
    const { check, stream } = setup(options);
    check();
    expect(stream.nextLevelSwitch).not.toHaveBeenCalled();
  }
});

test('switches at most once every 5 seconds, and stops checking when the player goes', () => {
  const { check, stream, tick, handlers, context } = setup();
  check();
  tick(4000);
  check();
  expect(stream.nextLevelSwitch).toHaveBeenCalledTimes(1);
  tick(1000);
  check();
  expect(stream.nextLevelSwitch).toHaveBeenCalledTimes(2);
  handlers.destroying();
  expect(context.clearInterval).toHaveBeenCalledWith(7);
});

test('the pinned hls.js still has the internals the switch relies on', () => {
  const version = player.match(/const HLS = '([\d.]+)'/)[1];
  const hls = read(`web/vendor/hls.light-${version}.min.js`);
  expect(hls).toContain('this.streamController.nextLevelSwitch()');
  expect(hls).toMatch(/nextLevelSwitch\(\)\{/);
  expect(hls).toMatch(/getBufferedFrag\(t\)\{return this\.fragmentTracker\.getBufferedFrag/);
});
