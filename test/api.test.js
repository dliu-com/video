const auth = require('../lambda/api/auth');
const { createHandler } = require('../lambda/api/index');
const { ukDate } = require('../lambda/api/videos');
const { createFakeS3 } = require('./fake-s3');

const SITE = 'https://video.dliu.com';
const NOW = Date.UTC(2026, 9, 27, 12, 0, 0);
const JPEG = { contentType: 'image/jpeg' };
const config = { tenantId: 't', clientId: 'c', clientSecret: 'secret', allowedDomain: 'example.com' };

process.env.SITE_URL = SITE;
process.env.VIDEO_BUCKET = 'video-bucket';
process.env.AWS_REGION = 'eu-west-1';
process.env.AWS_ACCESS_KEY_ID = 'AKIDEXAMPLE';
process.env.AWS_SECRET_ACCESS_KEY = 'secret';
process.env.MAX_UPLOAD_BYTES = String(10 * 1024 ** 3);

const session = auth.sign({ typ: 'session', user: 'me@example.com', name: 'Me', exp: Math.floor(NOW / 1000) + 7 * 86400 }, auth.sessionKey(config));

function setup({ now = () => NOW } = {}) {
  const s3 = createFakeS3();
  const invalidated = [];
  const handler = createHandler({ loadConfig: async () => config, s3, now, invalidate: async (paths) => { invalidated.push(...paths); } });
  const call = (method, path, { body, signedIn = true, origin = SITE, query } = {}) => handler({
    rawPath: path,
    requestContext: { http: { method } },
    queryStringParameters: query,
    headers: { ...(origin ? { origin } : {}) },
    cookies: signedIn ? [`${auth.SESSION_COOKIE}=${session}`] : [],
    body: body === undefined ? undefined : JSON.stringify(body),
  }).then((r) => ({ ...r, json: r.body ? JSON.parse(r.body) : undefined }));
  return { s3, call, invalidated };
}

async function upload(call, s3, overrides = {}) {
  const created = await call('POST', '/api/uploads', {
    body: { title: '  My trip  ', description: 'Line 1\nLine 2', contentType: 'video/mp4', size: 40 * 1024 * 1024, duration: 61.5, width: 1920, height: 1080, poster: true, ...overrides },
  });
  expect(created.statusCode).toBe(200);
  const plan = created.json;
  if (plan.posterUrl) s3.put(new URL(plan.posterUrl).pathname.slice(1), 'jpeg-bytes', JPEG);
  const parts = Array.from({ length: plan.partCount }, (_, i) => ({ partNumber: i + 1, etag: `"${'a'.repeat(32)}"` }));
  const done = await call('POST', '/api/uploads/complete', { body: { id: plan.id, uploadId: plan.uploadId, parts } });
  expect(done.statusCode).toBe(200);
  return { plan, video: done.json.video };
}

describe('API', () => {
  test('owner endpoints need a session, and clear the owner hint when it is missing', async () => {
    const { call } = setup();
    const result = await call('GET', '/api/videos', { signedIn: false });
    expect(result.statusCode).toBe(401);
    expect(result.cookies.some((c) => c.startsWith(`${auth.OWNER_HINT_COOKIE}=;`))).toBe(true);
  });

  test('POSTs from another origin are refused', async () => {
    const { call } = setup();
    expect((await call('POST', '/api/uploads', { body: {}, origin: 'https://evil.example' })).statusCode).toBe(403);
    expect((await call('POST', '/api/uploads', { body: {}, origin: '' })).statusCode).toBe(403);
  });

  test('unknown methods and paths', async () => {
    const { call } = setup();
    expect((await call('PUT', '/api/videos')).statusCode).toBe(405);
    expect((await call('GET', '/api/nope')).statusCode).toBe(404);
  });

  test('upload plan: multipart with 16 MiB parts, a pending record and a poster URL', async () => {
    const { call, s3 } = setup();
    const result = await call('POST', '/api/uploads', { body: { title: 'x', contentType: 'video/mp4', size: 40 * 1024 * 1024, poster: true } });
    expect(result.statusCode).toBe(200);
    const plan = result.json;
    expect(plan.id).toBe('2026102700');
    expect(plan.partSize).toBe(16 * 1024 * 1024);
    expect(plan.partCount).toBe(3);
    expect(new URL(plan.posterUrl).pathname).toMatch(new RegExp(`^/t/${plan.id}-[A-Za-z0-9_-]{8}\\.jpg$`));
    const create = s3.calls.find((c) => c.name === 'CreateMultipartUploadCommand').input;
    expect(create).toMatchObject({ Key: `v/${plan.id}.mp4`, ContentType: 'video/mp4', StorageClass: 'INTELLIGENT_TIERING' });
    expect(s3.json(`pending/${plan.id}.json`).uploadId).toBe(plan.uploadId);

    const parts = await call('POST', '/api/uploads/parts', { body: { id: plan.id, uploadId: plan.uploadId, parts: [1, 2, 3] } });
    expect(Object.keys(parts.json.urls)).toEqual(['1', '2', '3']);
    const url = new URL(parts.json.urls[2]);
    expect(url.host).toBe('video-bucket.s3.eu-west-1.amazonaws.com');
    expect(url.searchParams.get('partNumber')).toBe('2');
    expect(url.searchParams.get('uploadId')).toBe(plan.uploadId);

    expect((await call('POST', '/api/uploads/parts', { body: { id: plan.id, uploadId: plan.uploadId, parts: [4] } })).statusCode).toBe(400);
    expect((await call('POST', '/api/uploads/parts', { body: { id: plan.id, uploadId: 'other', parts: [1] } })).statusCode).toBe(404);
  });

  test('part size grows so a large file stays within 10,000 parts', async () => {
    const { call } = setup();
    const size = 9 * 1024 ** 3 + 5;
    const plan = (await call('POST', '/api/uploads', { body: { title: 'big', contentType: 'video/mp4', size } })).json;
    expect(plan.partCount).toBeLessThanOrEqual(10000);
    expect(plan.partSize * plan.partCount).toBeGreaterThanOrEqual(size);
  });

  test.each([
    [{ title: '', contentType: 'video/mp4', size: 10 }, 'title is required'],
    [{ title: 'a', contentType: 'video/x-matroska', size: 10 }, 'Unsupported file type'],
    [{ title: 'a', contentType: 'video/mp4', size: 11 * 1024 ** 3 }, 'size is not valid'],
    [{ title: 'a'.repeat(201), contentType: 'video/mp4', size: 10 }, 'longer than 200'],
  ])('rejects bad upload %#', async (body, message) => {
    const { call } = setup();
    const result = await call('POST', '/api/uploads', { body });
    expect(result.statusCode).toBe(400);
    expect(result.json.error).toContain(message);
  });

  test('completing an upload publishes it', async () => {
    const { call, s3 } = setup();
    const { plan, video } = await upload(call, s3);
    expect(video).toMatchObject({
      id: plan.id, title: 'My trip', description: 'Line 1\nLine 2', duration: 61.5, width: 1920, height: 1080,
      src: `/v/${plan.id}.mp4`, size: 1234,
    });
    expect(video.poster).toMatch(new RegExp(`^/t/${plan.id}-`));
    expect(s3.objects.has(`pending/${plan.id}.json`)).toBe(false);
    expect(s3.json(`data/videos/${plan.id}.json`)).toEqual(video);
    const catalog = s3.json('data/catalog.json');
    expect(catalog.videos).toHaveLength(1);
    expect(catalog.videos[0]).not.toHaveProperty('description');
    expect(s3.objects.get('data/catalog.json').cacheControl).toBe('no-cache');
    expect((await call('GET', '/api/videos')).json.videos.map((v) => v.id)).toEqual([plan.id]);
  });

  test('a missing poster upload leaves the video without one', async () => {
    const { call, s3 } = setup();
    const created = (await call('POST', '/api/uploads', { body: { title: 'x', contentType: 'video/webm', size: 5, poster: true } })).json;
    const done = await call('POST', '/api/uploads/complete', { body: { id: created.id, uploadId: created.uploadId, parts: [{ partNumber: 1, etag: '"abc"' }] } });
    expect(done.json.video.poster).toBeNull();
    expect(done.json.video.src).toBe(`/v/${created.id}.webm`);
    expect(s3.objects.has('meta/index.json')).toBe(true);
  });

  test('complete needs every part, in order', async () => {
    const { call } = setup();
    const plan = (await call('POST', '/api/uploads', { body: { title: 'x', contentType: 'video/mp4', size: 40 * 1024 * 1024 } })).json;
    const send = (parts) => call('POST', '/api/uploads/complete', { body: { id: plan.id, uploadId: plan.uploadId, parts } });
    expect((await send([{ partNumber: 1, etag: '"a"' }])).statusCode).toBe(400);
    expect((await send([1, 1, 3].map((n) => ({ partNumber: n, etag: '"a"' })))).statusCode).toBe(400);
    expect((await send([1, 2, 3].map((n) => ({ partNumber: n, etag: '<bad>' })))).statusCode).toBe(400);
  });

  test('abort removes the upload, its record and its poster', async () => {
    const { call, s3 } = setup();
    const plan = (await call('POST', '/api/uploads', { body: { title: 'x', contentType: 'video/mp4', size: 10, poster: true } })).json;
    const posterKey = new URL(plan.posterUrl).pathname.slice(1);
    s3.put(posterKey, 'jpeg', JPEG);
    expect((await call('POST', '/api/uploads/abort', { body: { id: plan.id, uploadId: plan.uploadId } })).statusCode).toBe(200);
    expect(s3.uploads.size).toBe(0);
    expect(s3.objects.has(`pending/${plan.id}.json`)).toBe(false);
    expect(s3.objects.has(posterKey)).toBe(false);
  });

  test('update edits details', async () => {
    const { call, s3 } = setup();
    const { video } = await upload(call, s3);
    const result = await call('POST', '/api/videos/update', { body: { id: video.id, title: 'New' } });
    expect(result.json.video).toMatchObject({ title: 'New', description: 'Line 1\nLine 2' });
    expect(s3.json(`data/videos/${video.id}.json`).title).toBe('New');
    expect(s3.json('data/catalog.json').videos[0].title).toBe('New');
    expect((await call('POST', '/api/videos/update', { body: { id: video.id, title: ' ' } })).statusCode).toBe(400);
    expect((await call('POST', '/api/videos/update', { body: { id: '2020010100', title: 'x' } })).statusCode).toBe(404);
    expect((await call('POST', '/api/videos/update', { body: { id: '../../x', title: 'x' } })).statusCode).toBe(400);
  });

  test('a new poster replaces the old one', async () => {
    const { call, s3 } = setup();
    const { video } = await upload(call, s3);
    const oldKey = video.poster.slice(1);
    const poster = (await call('POST', '/api/videos/poster', { body: { id: video.id } })).json;
    expect((await call('POST', '/api/videos/update', { body: { id: video.id, posterVersion: poster.version } })).statusCode).toBe(400);
    s3.put(new URL(poster.url).pathname.slice(1), 'new-jpeg', JPEG);
    const result = await call('POST', '/api/videos/update', { body: { id: video.id, posterVersion: poster.version } });
    expect(result.json.video.poster).toBe(`/t/${video.id}-${poster.version}.jpg`);
    expect(s3.objects.has(oldKey)).toBe(false);
  });

  test('recording dates publish separately from upload time, survive replacement and can be cleared', async () => {
    const { call, s3 } = setup();
    const { video } = await upload(call, s3, { recordedOn: '2021-12-06' });
    expect(video.recordedOn).toBe('2021-12-06');
    expect(s3.json(`data/videos/${video.id}.json`).recordedOn).toBe('2021-12-06');
    expect(s3.json('data/catalog.json').videos[0].recordedOn).toBe('2021-12-06');
    const edited = await call('POST', '/api/videos/update', { body: { id: video.id, recordedOn: '2020-02-29' } });
    expect(edited.json.video).toMatchObject({ recordedOn: '2020-02-29', createdAt: video.createdAt, src: video.src });
    expect((await call('GET', '/api/videos')).json.videos[0].recordedOn).toBe('2020-02-29');
    const replaced = (await upload(call, s3, { replace: video.id, recordedOn: '2022-01-01' })).video;
    expect(replaced).toMatchObject({ recordedOn: '2020-02-29', createdAt: video.createdAt });
    for (const recordedOn of ['', null]) {
      await call('POST', '/api/videos/update', { body: { id: video.id, recordedOn: '2021-12-06' } });
      const cleared = await call('POST', '/api/videos/update', { body: { id: video.id, recordedOn } });
      expect(cleared.json.video.recordedOn).toBeNull();
      expect(s3.json('data/catalog.json').videos[0].recordedOn).toBeNull();
    }
  });

  test.each(['2021-02-29', '2021-04-31', '2021-13-01', '2021-12-00', '0000-01-01', '6/dec/2021', '2021-12-06T00:00:00Z', 20211206])(
    'invalid recording date %p is refused before metadata changes', async (recordedOn) => {
      const { call, s3 } = setup();
      const start = await call('POST', '/api/uploads', { body: { title: 'x', contentType: 'video/mp4', size: 10, recordedOn } });
      expect(start.statusCode).toBe(400);
      expect(s3.objects.size).toBe(0);
      const { video } = await upload(call, s3);
      const before = s3.json('meta/index.json');
      const edit = await call('POST', '/api/videos/update', { body: { id: video.id, recordedOn } });
      expect(edit.statusCode).toBe(400);
      expect(edit.json.error).toContain('recordedOn');
      expect(s3.json('meta/index.json')).toEqual(before);
    },
  );

  test('poster upload URLs only accept a JPEG, and a poster stored with another type is refused and deleted', async () => {
    const { call, s3 } = setup();
    const { video, plan } = await upload(call, s3);
    for (const url of [plan.posterUrl, (await call('POST', '/api/videos/poster', { body: { id: video.id } })).json.url]) {
      expect(new URL(url).searchParams.get('X-Amz-SignedHeaders')).toBe('content-type;host');
    }
    const poster = (await call('POST', '/api/videos/poster', { body: { id: video.id } })).json;
    const key = new URL(poster.url).pathname.slice(1);
    s3.put(key, '<script>alert(1)</script>', { contentType: 'text/html' });
    expect((await call('POST', '/api/videos/update', { body: { id: video.id, posterVersion: poster.version } })).statusCode).toBe(400);
    expect(s3.objects.has(key)).toBe(false);
  });

  test('a finished upload larger than the limit is refused and deleted', async () => {
    const { call, s3 } = setup();
    const created = (await call('POST', '/api/uploads', { body: { title: 'x', contentType: 'video/mp4', size: 10 } })).json;
    s3.completedSize = 10 * 1024 ** 3 + 1;
    const done = await call('POST', '/api/uploads/complete', { body: { id: created.id, uploadId: created.uploadId, parts: [{ partNumber: 1, etag: '"abc"' }] } });
    s3.completedSize = 0;
    expect(done.statusCode).toBe(400);
    expect(s3.objects.has(`v/${created.id}.mp4`)).toBe(false);
    expect(s3.objects.has(`pending/${created.id}.json`)).toBe(false);
    expect(s3.objects.has('meta/index.json') ? s3.json('meta/index.json').videos : []).toEqual([]);
  });

  test('replacing a video keeps its ID and details, serves the new file at a new key and deletes the old one', async () => {
    const { call, s3, invalidated } = setup({ now: () => NOW + 86400000 });
    const { video } = await upload(call, s3);
    await call('POST', '/api/videos/update', { body: { id: video.id, title: 'Edited' } });
    const { plan, video: replaced } = await upload(call, s3, { replace: video.id, title: undefined, description: undefined, contentType: 'video/webm', duration: 30, width: 1280, height: 720 });
    expect(plan.id).toBe(video.id);
    expect(replaced).toMatchObject({ id: video.id, title: 'Edited', description: 'Line 1\nLine 2', createdAt: video.createdAt, duration: 30, width: 1280, contentType: 'video/webm' });
    expect(replaced.src).toMatch(new RegExp(`^/v/${video.id}-[A-Za-z0-9_-]{8}\\.webm$`));
    expect(replaced.poster).not.toBe(video.poster);
    expect(s3.objects.has(replaced.src.slice(1))).toBe(true);
    expect(s3.calls.filter((c) => c.name === 'CreateMultipartUploadCommand').pop().input).toMatchObject({ Key: replaced.src.slice(1), CacheControl: 'public, max-age=31536000, immutable' });
    expect(s3.objects.has(video.src.slice(1))).toBe(false);
    expect(s3.objects.has(video.poster.slice(1))).toBe(false);
    expect(s3.objects.has(`pending/${video.id}.json`)).toBe(false);
    expect(s3.json(`data/videos/${video.id}.json`).src).toBe(replaced.src);
    expect(s3.json('data/catalog.json').videos.map((v) => v.id)).toEqual([video.id]);
    expect(invalidated).toEqual([video.src, `/data/videos/${video.id}.json`]);

    // Replacing again, keeping the thumbnail; deleting then removes the current file.
    const again = (await upload(call, s3, { replace: video.id, poster: false })).video;
    expect(again.poster).toBe(replaced.poster);
    expect(s3.objects.has(replaced.src.slice(1))).toBe(false);
    expect((await call('POST', '/api/videos/delete', { body: { id: video.id } })).statusCode).toBe(200);
    expect(s3.objects.has(again.src.slice(1))).toBe(false);
    expect(invalidated).toContain(again.src);
  });

  test('replace needs an existing video; a new replacement supersedes an unfinished one', async () => {
    const { call, s3 } = setup();
    const body = { contentType: 'video/mp4', size: 10, poster: true };
    expect((await call('POST', '/api/uploads', { body: { ...body, replace: '2020010100' } })).statusCode).toBe(404);
    expect((await call('POST', '/api/uploads', { body: { ...body, replace: '../x' } })).statusCode).toBe(400);
    const { video } = await upload(call, s3);
    const first = (await call('POST', '/api/uploads', { body: { ...body, replace: video.id } })).json;
    const firstPoster = new URL(first.posterUrl).pathname.slice(1);
    s3.put(firstPoster, 'jpeg', JPEG);
    const second = (await call('POST', '/api/uploads', { body: { ...body, replace: video.id } })).json;
    expect(s3.uploads.has(first.uploadId)).toBe(false);
    expect(s3.objects.has(firstPoster)).toBe(false);
    const parts = [{ partNumber: 1, etag: `"${'a'.repeat(32)}"` }];
    expect((await call('POST', '/api/uploads/complete', { body: { id: video.id, uploadId: first.uploadId, parts } })).statusCode).toBe(404);
    // Aborting a replacement leaves the video as it was.
    expect((await call('POST', '/api/uploads/abort', { body: { id: video.id, uploadId: second.uploadId } })).statusCode).toBe(200);
    expect(s3.json(`data/videos/${video.id}.json`).src).toBe(video.src);
    expect(s3.objects.has(video.src.slice(1))).toBe(true);
    // A new upload never takes a published video's number.
    expect((await call('POST', '/api/uploads', { body: { ...body, title: 'x' } })).json.id).not.toBe(video.id);
  });

  test('a video deleted while its replacement uploads stays deleted', async () => {
    const { call, s3 } = setup();
    const { video } = await upload(call, s3);
    const plan = (await call('POST', '/api/uploads', { body: { contentType: 'video/mp4', size: 10, replace: video.id } })).json;
    await call('POST', '/api/videos/delete', { body: { id: video.id } });
    const parts = [{ partNumber: 1, etag: `"${'a'.repeat(32)}"` }];
    expect((await call('POST', '/api/uploads/complete', { body: { id: video.id, uploadId: plan.uploadId, parts } })).statusCode).toBe(404);
    expect([...s3.objects.keys()].filter((k) => k.startsWith('v/') || k.startsWith('pending/'))).toEqual([]);
    expect(s3.objects.has(`data/videos/${video.id}.json`)).toBe(false);
  });

  test('delete removes files, details and catalog entry, and invalidates the CDN', async () => {
    const { call, s3, invalidated } = setup();
    const { video } = await upload(call, s3);
    const kept = (await upload(call, s3)).video;
    expect((await call('POST', '/api/videos/delete', { body: { id: video.id } })).statusCode).toBe(200);
    expect(s3.objects.has(video.src.slice(1))).toBe(false);
    expect(s3.objects.has(video.poster.slice(1))).toBe(false);
    expect(s3.objects.has(`data/videos/${video.id}.json`)).toBe(false);
    expect(s3.json('data/catalog.json').videos.map((v) => v.id)).toEqual([kept.id]);
    expect(invalidated).toEqual([video.src, `/t/${video.id}-*`, `/data/videos/${video.id}.json`]);
    expect((await call('POST', '/api/videos/delete', { body: { id: video.id } })).statusCode).toBe(404);
  });

  test('owner writes are logged with the action, ID and user', async () => {
    const { call, s3 } = setup();
    const { video } = await upload(call, s3);
    const spy = jest.spyOn(console, 'info').mockImplementation(() => {});
    try {
      await call('POST', '/api/videos/delete', { body: { id: video.id } });
      const logged = spy.mock.calls.map(([line]) => JSON.parse(line)).filter((entry) => entry.message === 'Owner action');
      expect(logged).toEqual([{ message: 'Owner action', action: 'remove', id: video.id, by: 'me@example.com', via: 'site' }]);
    } finally {
      spy.mockRestore();
    }
  });

  test('IDs are the UK upload date plus a number for that day', async () => {
    expect(ukDate(Date.UTC(2026, 9, 27, 23, 30))).toBe('20261027'); // GMT
    expect(ukDate(Date.UTC(2026, 6, 1, 23, 30))).toBe('20260702'); // BST: already the next day in the UK
    expect(ukDate(Date.UTC(2026, 11, 31, 23, 59))).toBe('20261231');
    let clock = NOW;
    const { call, s3 } = setup({ now: () => clock });
    const ids = [];
    for (let i = 0; i < 3; i += 1) ids.push((await upload(call, s3)).video.id);
    expect(ids).toEqual(['2026102700', '2026102701', '2026102702']);
    clock = Date.UTC(2026, 9, 28, 9, 0);
    expect((await upload(call, s3)).video.id).toBe('2026102800');
    expect(s3.json('data/catalog.json').videos.map((v) => v.id)).toEqual(['2026102800', '2026102702', '2026102701', '2026102700']);
  });

  test("a deleted video's number is never given out again; a cancelled upload's number is", async () => {
    const { call, s3 } = setup();
    const first = (await upload(call, s3)).video;
    const second = (await upload(call, s3)).video;
    await call('POST', '/api/videos/delete', { body: { id: second.id } });
    await call('POST', '/api/videos/delete', { body: { id: first.id } });
    expect(s3.json('meta/index.json').last).toEqual({ 20261027: 1 });
    const cancelled = (await call('POST', '/api/uploads', { body: { title: 'x', contentType: 'video/mp4', size: 10 } })).json;
    expect(cancelled.id).toBe('2026102702');
    await call('POST', '/api/uploads/abort', { body: { id: cancelled.id, uploadId: cancelled.uploadId } });
    expect((await upload(call, s3)).video.id).toBe('2026102702');
  });

  test('uploads started together get different numbers', async () => {
    const { call, s3 } = setup();
    const start = () => call('POST', '/api/uploads', { body: { title: 'x', contentType: 'video/mp4', size: 10 } });
    const plans = (await Promise.all([start(), start(), start()])).map((r) => r.json);
    expect(plans.map((p) => p.id).sort()).toEqual(['2026102700', '2026102701', '2026102702']);
    for (const plan of plans) expect(s3.json(`pending/${plan.id}.json`).uploadId).toBe(plan.uploadId);
  });

  test('at most 100 videos a day', async () => {
    const { call, s3 } = setup();
    s3.put('meta/index.json', JSON.stringify({ videos: [], last: { 20261027: 98 } }));
    expect((await call('POST', '/api/uploads', { body: { title: 'x', contentType: 'video/mp4', size: 10 } })).json.id).toBe('2026102799');
    const full = await call('POST', '/api/uploads', { body: { title: 'x', contentType: 'video/mp4', size: 10 } });
    expect(full.statusCode).toBe(400);
    expect(full.json.error).toMatch(/No video numbers left/);
  });

  test('a failed multipart start frees the number', async () => {
    const { call, s3 } = setup();
    const realSend = s3.send;
    s3.send = async (command) => {
      if (command.constructor.name === 'CreateMultipartUploadCommand') throw new Error('S3 down');
      return realSend(command);
    };
    expect((await call('POST', '/api/uploads', { body: { title: 'x', contentType: 'video/mp4', size: 10 } })).statusCode).toBe(500);
    expect([...s3.objects.keys()].filter((k) => k.startsWith('pending/'))).toEqual([]);
  });

  test('the index write retries when another request changed it first', async () => {
    const { call, s3 } = setup();
    await upload(call, s3);
    const realSend = s3.send;
    let raced = false;
    s3.send = async (command) => {
      if (!raced && command.constructor.name === 'PutObjectCommand' && command.input.Key === 'meta/index.json') {
        raced = true;
        s3.put('meta/index.json', JSON.stringify({ videos: s3.json('meta/index.json').videos }));
      }
      return realSend(command);
    };
    await upload(call, s3);
    expect(raced).toBe(true);
    expect(s3.json('meta/index.json').videos).toHaveLength(2);
  });

  test('login keeps a safe return path', async () => {
    const { call } = setup();
    const result = await call('GET', '/auth/login', { signedIn: false, query: { return: '/upload' } });
    expect(result.statusCode).toBe(302);
    expect(new URL(result.headers.location).host).toBe('login.microsoftonline.com');
    for (const bad of ['//evil.com', 'https://evil.com', '/\\evil.com', '/a"b']) expect(auth.safeReturnPath(bad)).toBe('/');
    expect(auth.safeReturnPath('/2026102700?t=5')).toBe('/2026102700?t=5');
  });
});
