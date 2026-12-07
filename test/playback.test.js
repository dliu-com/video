const fs = require('fs');
const path = require('path');
const vm = require('vm');
const source = fs.readFileSync(path.join(__dirname, '../web/playback.js'), 'utf8').replace(/^export /gm, '');

function setup({ transport = false, pathname = '/2026120600', referrer = '', ancestors, autoplay = false } = {}) {
  const handlers = {};
  const pageHandlers = {};
  const listen = (target, name, listener) => {
    const previous = target[name];
    target[name] = (...args) => { previous?.(...args); listener(...args); };
  };
  const media = {
    currentTime: 0, playbackRate: 1, duration: 60, paused: true, ended: false, seeking: false, readyState: 4, loop: false,
    volume: 1, muted: false,
    addEventListener: (name, listener) => listen(handlers, name, listener),
    removeEventListener: jest.fn(),
  };
  const page = {
    addEventListener: (name, listener) => listen(pageHandlers, name, listener),
    removeEventListener: jest.fn(),
  };
  const visibility = { ...page, hidden: false, referrer };
  let time = 0;
  const context = {
    setInterval: jest.fn(() => 42), clearInterval: jest.fn(),
    crypto: { getRandomValues: (bytes) => bytes.fill(1) },
    URL, console: { warn: jest.fn() },
    location: { pathname, ancestorOrigins: ancestors }, window: { ...page, dlt: jest.fn() },
    document: visibility, performance: { now: () => time },
  };
  vm.runInNewContext(source, context);
  const report = jest.fn();
  const tracker = transport ? context.trackPlayback(media, { id: '2026120600' }, { autoplay })
    : context.observePlayback(media, report, { now: () => time, page, visibility });
  const advance = (ms, position = ms / 1000 * media.playbackRate) => {
    time += ms;
    media.currentTime += position;
    handlers.timeupdate();
  };
  const play = () => { media.paused = false; handlers.play?.(); handlers.playing(); };
  const pause = () => { media.paused = true; handlers.pause(); };
  return { media, report, tracker, handlers, pageHandlers, context, advance, play, pause };
}

test('opening a video is not a play; playing starts a session and pause flushes elapsed time', () => {
  const { advance, play, pause, report, media } = setup();
  advance(10000, 0);
  expect(report).not.toHaveBeenCalled();
  play();
  advance(1000);
  expect(report.mock.calls).toEqual([[0]]);
  advance(5000);
  pause();
  expect(report.mock.calls).toEqual([[0], [6000]]);
  advance(20000, 0);
  expect(report).toHaveBeenCalledTimes(2);
  expect(media.currentTime).toBe(6);
});

test('buffering and paused time do not count; playing resumes timing', () => {
  const { play, advance, handlers, tracker, report } = setup();
  play();
  advance(2000);
  handlers.waiting();
  advance(30000, 0);
  handlers.playing();
  advance(3000);
  tracker.flush();
  expect(report.mock.calls.at(-1)).toEqual([5000]);
});

test('a stalled download does not stop counting playback that continues from the buffer', () => {
  const { play, advance, handlers, tracker, report } = setup();
  play();
  advance(2000);
  handlers.stalled();
  advance(3000);
  tracker.flush();
  expect(report.mock.calls.at(-1)).toEqual([5000]);
});

test('forward and backward seek jumps do not add watch time', () => {
  const { play, advance, handlers, tracker, report, media } = setup();
  play();
  advance(1000);
  for (const position of [50, 2]) {
    media.seeking = true;
    media.currentTime = position;
    handlers.seeking();
    advance(2000, 0);
    media.seeking = false;
    handlers.seeked();
    advance(1000);
  }
  tracker.flush();
  expect(report.mock.calls.at(-1)).toEqual([3000]);
});

test('double-speed playback counts elapsed watch time, not twice the seconds', () => {
  const { play, advance, handlers, tracker, report, media } = setup();
  play();
  advance(1000);
  media.playbackRate = 2;
  handlers.ratechange();
  advance(10000);
  tracker.flush();
  expect(media.currentTime).toBe(21);
  expect(report.mock.calls.at(-1)).toEqual([11000]);
});

test('looping counts playback across the end, and duplicate flushes send nothing', () => {
  const { play, advance, tracker, report, media } = setup();
  media.loop = true;
  media.currentTime = 59;
  play();
  advance(2000, -58);
  tracker.flush();
  tracker.flush();
  expect(report.mock.calls).toEqual([[0], [2000]]);
});

test('reports periodically and flushes on page exit, then removes listeners and timer', () => {
  const { play, advance, pageHandlers, report, context, media } = setup();
  play();
  advance(1000);
  advance(13000);
  expect(report).toHaveBeenCalledTimes(1);
  advance(1000);
  expect(report.mock.calls.at(-1)).toEqual([15000]);
  advance(2000);
  pageHandlers.pagehide({ persisted: false });
  expect(report.mock.calls.at(-1)).toEqual([17000]);
  expect(context.clearInterval).toHaveBeenCalledWith(42);
  expect(media.removeEventListener).toHaveBeenCalledWith('playing', expect.any(Function));
});

test('the helper gets one stable play plus actual cumulative watch progress and discrete events', () => {
  const { play, pause, advance, context } = setup({ transport: true });
  expect(context.window.dlt).not.toHaveBeenCalled();
  play();
  advance(15000);
  advance(5000);
  pause();
  play();
  advance(1000);
  const calls = context.window.dlt.mock.calls;
  expect(calls.filter(([command]) => command === 'play')).toEqual([['play', {
    type: 'video', id: '2026120600', source: 'watch', origin: '', autoplay: false,
    muted: false, duration: 60, quality: 'original', kbps: 0,
  }]]);
  expect(calls.filter(([command]) => command === 'progress').at(-1)).toEqual(['progress', { pos: 21, w: 21, playing: true }]);
  expect(calls).toContainEqual(['video', { k: 'pause', pos: 20 }]);
});

test.each([
  { referrer: 'https://blog.dliu.com/post?secret=omit', source: 'dliu-embed', origin: 'https://blog.dliu.com' },
  { referrer: 'https://dliu.com/article', source: 'dliu-embed', origin: 'https://dliu.com' },
  { referrer: 'https://www.irish-go.org/post?token=omit', source: 'external-embed', origin: 'https://www.irish-go.org' },
  { referrer: 'https://dliu.com.evil.example/post', source: 'external-embed', origin: 'https://dliu.com.evil.example' },
  { referrer: '', source: 'external-embed', origin: '' },
  { referrer: 'not a URL', source: 'external-embed', origin: '' },
  { referrer: 'https://parent.example/path', ancestors: ['https://blog.dliu.com:8443'], source: 'dliu-embed', origin: 'https://blog.dliu.com:8443' },
])('reports only the embedding origin: $origin', ({ referrer, ancestors, source: expectedSource, origin }) => {
  const { play, context } = setup({ transport: true, pathname: '/embed/2026120600', referrer, ancestors });
  play();
  expect(context.window.dlt.mock.calls[0]).toEqual(['play', expect.objectContaining({ source: expectedSource, origin })]);
  expect(JSON.stringify(context.window.dlt.mock.calls)).not.toMatch(/secret|token|\/post|\/path/);
});

test('autoplay attempts start once, but only actual media progress adds watched seconds', () => {
  const { context, advance, play } = setup({ transport: true, autoplay: true });
  expect(context.window.dlt.mock.calls[0]).toEqual(['play', expect.objectContaining({ autoplay: true })]);
  advance(5000, 0);
  expect(context.window.dlt.mock.calls.filter(([command]) => command === 'progress').at(-1)[1].w).toBe(0);
  play();
  advance(1000);
  expect(context.window.dlt.mock.calls.filter(([command]) => command === 'play')).toHaveLength(1);
});

test('startup and rebuffer QoE exclude paused and seeking time and do not mistake download stalls for buffering', () => {
  const { play, pause, advance, media, handlers, context } = setup({ transport: true });
  media.paused = false;
  handlers.play();
  advance(2000, 0);
  handlers.waiting();
  handlers.playing();
  advance(1000);
  handlers.waiting();
  advance(3000, 0);
  handlers.playing();
  handlers.stalled();
  advance(1000);
  pause();
  advance(20000, 0);
  media.seeking = true;
  handlers.seeking();
  handlers.waiting();
  advance(10000, 0);
  media.seeking = false;
  handlers.seeked();
  play();
  const stats = context.window.dlt.mock.calls.filter(([command]) => command === 'qoe').at(-1)[1];
  expect(stats).toMatchObject({ startup_ms: 2000, buf_n: 1, buf_ms: 3000, err: 0 });
});

test('where supported, startup uses the first video frame rather than the earlier playing event', () => {
  const { media, play, advance, context } = setup({ transport: true });
  let frame;
  media.requestVideoFrameCallback = (callback) => { frame = callback; return 7; };
  play();
  advance(250);
  expect(context.window.dlt.mock.calls.filter(([command]) => command === 'qoe').at(-1)[1]).not.toHaveProperty('startup_ms');
  frame();
  expect(context.window.dlt.mock.calls.filter(([command]) => command === 'qoe').at(-1)[1]).toMatchObject({ startup_ms: 250 });
});

test('seek, playback settings, quality and sanitized error notifications leave play identity unchanged', () => {
  const { context, tracker, media, handlers, play, advance } = setup({ transport: true });
  tracker.quality('720p', 2000000);
  play();
  advance(2000);
  media.seeking = true;
  media.currentTime = 40;
  handlers.seeking();
  media.seeking = false;
  handlers.seeked();
  media.playbackRate = 2;
  handlers.ratechange();
  media.volume = 0.5;
  media.muted = true;
  handlers.volumechange();
  tracker.fullscreen(true);
  media.textTracks = [{ mode: 'showing', language: 'en-GB' }];
  tracker.captions();
  tracker.selectQuality('1080p', 4000000);
  tracker.quality('1080p', 4000000);
  media.error = { code: 2, message: 'https://private.example/path' };
  handlers.error();
  const calls = context.window.dlt.mock.calls;
  for (const values of [
    { k: 'seek', from: 2, to: 40 }, { k: 'rate', val: 2 }, { k: 'volume', val: 50 },
    { k: 'mute', val: 1 }, { k: 'fullscreen', val: 1 }, { k: 'captions', val: 'en-GB' },
    { k: 'quality', val: '1080p', kbps: 4000 }, { k: 'error', val: 'media_err_network' },
  ]) expect(calls).toContainEqual(['video', expect.objectContaining(values)]);
  expect(calls.filter(([command]) => command === 'play')).toHaveLength(1);
  expect(calls.filter(([command]) => command === 'qoe').at(-1)[1]).toMatchObject({ qsw: 1, err: 1 });
  expect(JSON.stringify(calls)).not.toContain('private.example');
});

test('loops report ended then play for replay analysis without a new session or lost elapsed time', () => {
  const { play, media, advance, context } = setup({ transport: true });
  media.currentTime = 59;
  media.loop = true;
  play();
  advance(2000, -58);
  const calls = context.window.dlt.mock.calls;
  expect(calls).toContainEqual(['video', { k: 'ended', pos: 1 }]);
  expect(calls).toContainEqual(['video', { k: 'play', pos: 1 }]);
  expect(calls.filter(([command]) => command === 'progress').at(-1)[1].w).toBe(2);
  expect(calls.filter(([command]) => command === 'play')).toHaveLength(1);
});

test('a blocked or failing helper never interrupts measurement or playback', () => {
  const { play, context } = setup({ transport: true });
  context.window.dlt.mockImplementation(() => { throw new Error('blocked'); });
  expect(play).not.toThrow();
  expect(context.console.warn).toHaveBeenCalledTimes(1);
});

test('BFCache flushes without ending a play; ordinary page exit ends it and removes the tracker', () => {
  const { context, play, advance, pageHandlers } = setup({ transport: true });
  play();
  advance(2000);
  pageHandlers.pagehide({ persisted: true });
  expect(context.window.dlt.mock.calls).not.toContainEqual(['play', null]);
  advance(10000, 0);
  advance(3000);
  pageHandlers.pagehide({ persisted: false });
  expect(context.window.dlt.mock.calls.filter(([command]) => command === 'progress').at(-1)[1].w).toBe(5);
  expect(context.window.dlt.mock.calls.at(-1)).toEqual(['play', null]);
  expect(context.clearInterval).toHaveBeenCalled();
});

test('a frozen page does not accumulate rebuffer time while held in BFCache', () => {
  const { context, play, advance, handlers, pageHandlers } = setup({ transport: true });
  play();
  advance(1000);
  handlers.waiting();
  advance(2000, 0);
  pageHandlers.pagehide({ persisted: true });
  advance(60000, 0);
  handlers.playing();
  expect(context.window.dlt.mock.calls.filter(([command]) => command === 'qoe').at(-1)[1]).toMatchObject({ buf_n: 1, buf_ms: 2000 });
});

test('a page restored from the back-forward cache retains its tracker and excludes frozen time', () => {
  const { play, advance, pageHandlers, context, report, tracker } = setup();
  play();
  advance(2000);
  pageHandlers.pagehide({ persisted: true });
  expect(context.clearInterval).not.toHaveBeenCalled();
  advance(100000, 0);
  advance(3000);
  tracker.flush();
  expect(report.mock.calls.at(-1)).toEqual([5000]);
});

test('both pages load a bounded asynchronous helper without inline scripts, cookies or a legacy sender', () => {
  const loader = fs.readFileSync(path.join(__dirname, '../web/analytics.js'), 'utf8');
  const script = { addEventListener: jest.fn() };
  const context = {
    window: {}, document: { createElement: () => script, head: { append: jest.fn() } },
    console: { warn: jest.fn() },
  };
  vm.runInNewContext(loader, context);
  for (let i = 0; i < 501; i++) context.window.dlt('progress', { pos: i, w: i });
  expect(context.window.dlt.q).toHaveLength(500);
  expect(context.console.warn).toHaveBeenCalledTimes(1);
  expect(script.async).toBe(true);
  const sdk = new URL(script.src);
  expect(sdk.origin + sdk.pathname).toBe('https://traffic.dliu.com/t/s.js');
  expect(sdk.searchParams.get('v')).toBeTruthy();
  for (const file of ['watch.html', 'embed.html']) {
    const html = fs.readFileSync(path.join(__dirname, '../web', file), 'utf8');
    expect(html.indexOf('src="/analytics.js"')).toBeLessThan(html.indexOf('type="module"'));
  }
  expect(source + loader).not.toMatch(/\/t\/v|document\.cookie|localStorage|sendBeacon|fetch\(/);
});
