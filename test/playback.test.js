const fs = require('fs');
const path = require('path');
const vm = require('vm');
const source = fs.readFileSync(path.join(__dirname, '../web/playback.js'), 'utf8').replace(/^export /gm, '');

function setup({ transport = false, pathname = '/2026120600' } = {}) {
  const handlers = {};
  const pageHandlers = {};
  const media = {
    currentTime: 0, playbackRate: 1, duration: 60, paused: true, ended: false, seeking: false, readyState: 4, loop: false,
    addEventListener: (name, listener) => { handlers[name] = listener; },
    removeEventListener: jest.fn(),
  };
  const page = {
    addEventListener: (name, listener) => { pageHandlers[name] = listener; },
    removeEventListener: jest.fn(),
  };
  const visibility = { ...page, hidden: false };
  let time = 0;
  const context = {
    setInterval: jest.fn(() => 42), clearInterval: jest.fn(),
    crypto: { getRandomValues: (bytes) => bytes.fill(1) },
    URLSearchParams, navigator: { sendBeacon: jest.fn(() => true) },
    fetch: jest.fn(async () => ({ ok: true })), console: { warn: jest.fn() },
    location: { pathname }, window: page, document: visibility, performance: { now: () => time },
  };
  vm.runInNewContext(source, context);
  const report = jest.fn();
  const tracker = transport ? context.trackPlayback(media, { id: '2026120600' })
    : context.observePlayback(media, report, { now: () => time, page, visibility });
  const advance = (ms, position = ms / 1000 * media.playbackRate) => {
    time += ms;
    media.currentTime += position;
    handlers.timeupdate();
  };
  const play = () => { media.paused = false; handlers.playing(); };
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

test.each(['/2026120600', '/embed/2026120600'])('sends the traffic contract from %s without reporting an idle player', (pathname) => {
  const { play, pause, advance, context } = setup({ transport: true, pathname });
  expect(context.navigator.sendBeacon).not.toHaveBeenCalled();
  play();
  advance(15000);
  advance(5000);
  pause();
  const params = context.navigator.sendBeacon.mock.calls.map(([url]) => {
    const parsed = new URL(url);
    expect(parsed.origin + parsed.pathname).toBe('https://traffic.dliu.com/t/v');
    return Object.fromEntries(parsed.searchParams);
  });
  expect(params).toEqual([0, 15, 20].map((seconds, index) => ({
    h: 'video.dliu.com', v: '2026120600', sid: '01'.repeat(16),
    n: String(index + 1), s: String(seconds), src: pathname.startsWith('/embed/') ? 'embed' : 'watch',
  })));
});

test('a browser that cannot queue a beacon uses a credential-free keepalive POST', async () => {
  const { play, context } = setup({ transport: true });
  context.navigator.sendBeacon.mockReturnValue(false);
  play();
  await Promise.resolve();
  expect(context.fetch).toHaveBeenCalledWith(expect.stringContaining('https://traffic.dliu.com/t/v?'), {
    method: 'POST', credentials: 'omit', keepalive: true, mode: 'cors',
  });
  expect(context.console.warn).not.toHaveBeenCalled();
});

test('a rejected fallback report surfaces a warning rather than pretending success', async () => {
  const { play, context } = setup({ transport: true });
  context.navigator.sendBeacon.mockReturnValue(false);
  context.fetch.mockResolvedValue({ ok: false, status: 503 });
  play();
  await new Promise(setImmediate);
  expect(context.console.warn).toHaveBeenCalledWith('Video analytics report failed:', expect.objectContaining({
    message: 'Video analytics report failed (503)',
  }));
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
