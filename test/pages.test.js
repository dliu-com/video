const fs = require('fs');
const path = require('path');

const code = fs.readFileSync(path.join(__dirname, '..', 'functions', 'pages.js'), 'utf8');
const handler = new Function(`${code}\nreturn handler;`)();
const uriFor = (uri) => handler({ request: { uri } }).uri;

test('watch recording date is distinct from upload time and owner edits submit it', async () => {
  const vm = require('vm');
  const elements = new Map();
  const element = (id) => {
    if (!elements.has(id)) elements.set(id, {
      value: '', textContent: '', checked: false, currentTime: 0,
      listeners: {}, addEventListener(name, listener) { this.listeners[name] = listener; },
      querySelectorAll: () => [],
    });
    return elements.get(id);
  };
  const data = { id: '2026102700', title: 'Graduation', createdAt: '2026-10-27', recordedOn: '2021-12-06', src: '/v/original.mp4' };
  const api = jest.fn(async (_path, body) => ({ video: { ...data, recordedOn: body.recordedOn } }));
  const context = {
    document: { getElementById: element },
    location: { pathname: '/2026102700', search: '', origin: 'https://video.dliu.com' },
    URLSearchParams, t: (_zh, en) => en, isOwner: () => true,
    formatDate: (date) => date, formatSize: () => '40 MB', fileName: () => 'Graduation.mp4', api,
  };
  const source = fs.readFileSync(path.join(__dirname, '..', 'web/watch.js'), 'utf8')
    .replace(/^import .*;\n/gm, '').replace(/renderNav\(\);\nload\(\)[\s\S]*$/, '');
  vm.runInNewContext(source, context);
  context.showVideo(data);
  expect(element('meta').textContent).toBe('Recorded 2021-12-06 · Uploaded 2026-10-27 · 40 MB');
  vm.runInNewContext('setupConversion = () => {}; setupOwner();', context);
  expect(element('edit-recorded-on').value).toBe('2021-12-06');
  element('edit-recorded-on').value = '2020-02-29';
  await element('edit-form').listeners.submit({ preventDefault() {} });
  expect(api).toHaveBeenCalledWith('/api/videos/update', {
    id: data.id, title: 'Graduation', description: '', recordedOn: '2020-02-29',
  });
  expect(element('meta').textContent).toBe('Recorded 2020-02-29 · Uploaded 2026-10-27 · 40 MB');
  context.showVideo({ ...data, recordedOn: undefined });
  expect(element('meta').textContent).toBe('Uploaded 2026-10-27 · 40 MB');
});

describe('pages CloudFront function', () => {
  test.each([
    ['/watch', '/watch.html'],
    ['/watch/', '/watch.html'],
    ['/upload', '/upload.html'],
    ['/docs', '/docs.html'],
    ['/docs/', '/docs.html'],
    ['/docs/health.md', '/docs/health.md'],
    ['/docs/api.md', '/docs/api.md'],
    ['/docs/api.md', '/docs/api.md'],
    ['/docs/api/unknown', '/docs/api/unknown'],
    ['/2026102700', '/watch.html'],
    ['/2026102700/', '/watch.html'],
    ['/202610270', '/202610270'],
    ['/20261027000', '/20261027000'],
    ['/2026102700.json', '/2026102700.json'],
    ['/embed/2026102700', '/embed.html'],
    ['/embed/2026102700/', '/embed.html'],
    ['/embed/AbC-_123xyz', '/embed/AbC-_123xyz'],
    ['/', '/'],
    ['/style.css', '/style.css'],
    ['/embed/short', '/embed/short'],
    ['/embed/2026102700/extra', '/embed/2026102700/extra'],
    ['/watch.html', '/watch.html'],
    ['/constructor', '/constructor'],
  ])('%s -> %s', (input, expected) => {
    expect(uriFor(input)).toBe(expected);
  });

  test.each([
    ['/docs/api', '/docs#api'], ['/docs/api/', '/docs#api'],
    ['/docs/health', '/docs#health'], ['/docs/health/', '/docs#health'],
  ])('%s -> 301 %s', (uri, location) => {
    expect(handler({ request: { uri } })).toEqual({
      statusCode: 301, statusDescription: 'Moved Permanently', headers: { location: { value: location } },
    });
  });
});
