export function playbackSource(pathname = location.pathname, ancestors = location.ancestorOrigins, referrer = document.referrer) {
  if (!pathname.startsWith('/embed/')) return { source: 'watch', origin: '' };
  let origin = '';
  try {
    const url = new URL(ancestors?.[0] || referrer);
    if (url.protocol === 'https:') origin = url.origin;
  } catch {
    // An absent or referrer-policy-redacted origin stays unknown.
  }
  const hostname = origin ? new URL(origin).hostname : '';
  return {
    source: hostname === 'dliu.com' || hostname.endsWith('.dliu.com') ? 'dliu-embed' : 'external-embed',
    origin,
  };
}

export function trackPlayback(media, video, { autoplay = false } = {}) {
  let started = false;
  let disposed = false;
  let warned = false;
  let requestedAt;
  let firstFrame = false;
  let frameRequest;
  let startupMs;
  let bufferingAt;
  let bufferCount = 0;
  let bufferMs = 0;
  let switches = 0;
  let errors = 0;
  let quality = video.hls ? 'auto' : 'original';
  let actualQuality;
  let kbps = 0;
  let position = media.currentTime;
  let seekFrom;
  let lastMuted = media.muted;
  let lastVolume = Math.round(media.volume * 100);
  let lastFullscreen = false;
  let lastCaptions = 'off';
  const now = () => performance.now();
  const pos = () => Number.isFinite(media.currentTime) ? Math.max(0, media.currentTime) : 0;
  const emit = (command, data) => {
    if (!started || disposed) return;
    try {
      if (typeof window.dlt !== 'function') throw new Error('Traffic helper is unavailable');
      window.dlt(command, data);
    } catch (error) {
      if (!warned) console.warn('Video analytics is unavailable:', error);
      warned = true;
    }
  };
  const event = (k, values = {}) => emit('video', { k, pos: pos(), ...values });
  const qoe = () => emit('qoe', {
    ...(startupMs === undefined ? {} : { startup_ms: startupMs }),
    buf_n: bufferCount, buf_ms: Math.round(bufferMs + (bufferingAt === undefined ? 0 : now() - bufferingAt)),
    qsw: switches, kbps, quality, err: errors,
  });
  const finishBuffer = () => {
    if (bufferingAt === undefined) return;
    bufferMs += Math.max(0, now() - bufferingAt);
    bufferingAt = undefined;
    qoe();
  };
  const frame = () => {
    if (firstFrame || disposed) return;
    firstFrame = true;
    startupMs = Math.max(0, Math.round(now() - requestedAt));
    qoe();
  };
  const request = () => {
    if (started || disposed) return;
    started = true;
    requestedAt = now();
    emit('play', {
      type: 'video', id: video.id, ...playbackSource(), autoplay, muted: media.muted,
      duration: Number.isFinite(media.duration) ? media.duration : video.duration || 0, quality, kbps,
    });
    if (media.requestVideoFrameCallback) frameRequest = media.requestVideoFrameCallback(frame);
  };
  const watcher = observePlayback(media, () => {}, {
    onSample: ({ milliseconds, playing, looped }) => {
      if (looped && started) { event('ended'); event('play'); }
      if (!media.seeking) position = pos();
      qoe();
      emit('progress', { pos: pos(), w: milliseconds / 1000, playing });
    },
  });
  const sample = () => watcher.flush();
  const playing = () => {
    request();
    if (!media.requestVideoFrameCallback) frame();
    finishBuffer();
    sample();
    event('play');
  };
  const pause = () => { finishBuffer(); sample(); event('pause'); };
  const waiting = () => {
    if (firstFrame && !media.paused && !media.seeking && !media.ended && bufferingAt === undefined) {
      bufferingAt = now();
      bufferCount += 1;
      qoe();
    }
  };
  const seeking = () => {
    if (seekFrom === undefined) seekFrom = position;
    finishBuffer();
    sample();
  };
  const seeked = () => {
    sample();
    if (seekFrom !== undefined) event('seek', { from: seekFrom, to: pos() });
    seekFrom = undefined;
  };
  const captions = () => {
    const showing = [...(media.textTracks || [])].find((track) => track.mode === 'showing');
    const language = showing?.language || 'und';
    const value = showing ? (/^[a-zA-Z]{2,8}(?:-[a-zA-Z0-9]{1,8})*$/.test(language) && language.length <= 20 ? language : 'und') : 'off';
    if (value !== lastCaptions) { lastCaptions = value; event('captions', { val: value }); }
  };
  const fullscreen = (active) => {
    if (active !== lastFullscreen) { lastFullscreen = active; event('fullscreen', { val: active ? 1 : 0 }); }
  };
  const fullscreenChange = () => fullscreen(Boolean(document.fullscreenElement?.contains(media) || media.webkitDisplayingFullscreen));
  const error = (code) => { errors += 1; finishBuffer(); qoe(); event('error', { val: code }); };
  const listeners = {
    play: request, playing, pause, waiting, seeking, seeked,
    ended: () => { finishBuffer(); sample(); event('ended'); },
    ratechange: () => event('rate', { val: media.playbackRate }),
    volumechange: () => {
      const volume = Math.round(media.volume * 100);
      if (volume !== lastVolume) { lastVolume = volume; event('volume', { val: volume }); }
      if (media.muted !== lastMuted) { lastMuted = media.muted; event('mute', { val: media.muted ? 1 : 0 }); }
    },
    error: () => error(['media_err_unknown', 'media_err_aborted', 'media_err_network', 'media_err_decode', 'media_err_src'][media.error?.code || 0] || 'media_err_unknown'),
    webkitbeginfullscreen: () => fullscreen(true), webkitendfullscreen: () => fullscreen(false),
  };
  for (const [name, listener] of Object.entries(listeners)) media.addEventListener(name, listener);
  document.addEventListener('fullscreenchange', fullscreenChange);
  media.textTracks?.addEventListener('change', captions);
  const dispose = () => {
    if (disposed) return;
    finishBuffer();
    watcher.dispose();
    emit('play', null);
    disposed = true;
    if (frameRequest !== undefined) media.cancelVideoFrameCallback?.(frameRequest);
    for (const [name, listener] of Object.entries(listeners)) media.removeEventListener(name, listener);
    document.removeEventListener('fullscreenchange', fullscreenChange);
    media.textTracks?.removeEventListener('change', captions);
    window.removeEventListener('pagehide', leaving);
  };
  const leaving = (event) => { if (event.persisted) finishBuffer(); else dispose(); };
  window.addEventListener('pagehide', leaving);
  if (autoplay) request();
  return {
    dispose, flush: sample, fullscreen, captions, error,
    selectQuality: (value, bitrate = 0) => event('quality', { val: value, kbps: Math.round(bitrate / 1000) }),
    quality: (value, bitrate = 0) => {
      const nextKbps = Math.round(bitrate / 1000);
      if (actualQuality === value && kbps === nextKbps) return;
      if (started && actualQuality !== undefined) switches += 1;
      quality = actualQuality = value;
      kbps = nextKbps;
      qoe();
      event('quality', { val: value, kbps });
    },
  };
}

// Watch time is elapsed playback time, not the distance travelled by the seek bar.
export function observePlayback(media, report, {
  now = () => performance.now(),
  page = window,
  visibility = document,
  onSample = () => {},
} = {}) {
  let running = false;
  let watchedMs = 0;
  let lastTime = media.currentTime;
  let lastNow = now();
  let lastRate = media.playbackRate;
  let reportedMs = 0;
  let reportedAt = lastNow;
  let started = false;

  function sample() {
    const stamp = now();
    const elapsed = Math.max(0, stamp - lastNow);
    const lastTimeBeforeSample = lastTime;
    let progress = media.currentTime - lastTime;
    if (progress < 0 && media.loop && Number.isFinite(media.duration)) {
      progress += media.duration;
    }
    const advancing = running && !media.seeking && lastRate > 0 && progress > 0 &&
      progress <= elapsed * lastRate / 1000 + 0.5;
    if (advancing) {
      watchedMs += Math.min(elapsed, progress * 1000 / lastRate);
    }
    lastTime = media.currentTime;
    lastNow = stamp;
    lastRate = media.playbackRate;
    onSample({
      milliseconds: watchedMs, position: lastTime,
      playing: advancing && !media.paused && !media.ended,
      looped: advancing && progress > 0 && media.loop && media.currentTime < lastTimeBeforeSample,
    });
  }

  function flush() {
    sample();
    const total = Math.floor(watchedMs);
    if (total <= reportedMs) return;
    report(total);
    reportedMs = total;
    reportedAt = now();
  }

  const start = () => {
    sample();
    running = true;
    if (!started) {
      started = true;
      report(0);
      reportedAt = now();
    }
  };
  const stop = () => { flush(); running = false; };
  const seek = () => { sample(); running = false; };
  const sought = () => { sample(); running = !media.paused && !media.ended && media.readyState >= 3; };
  const tick = () => {
    sample();
    if (started && now() - reportedAt >= 15000) flush();
  };
  const listeners = {
    playing: start, pause: stop, waiting: stop, stalled: sample, ended: stop,
    emptied: stop, error: stop, seeking: seek, seeked: sought,
    ratechange: sample, timeupdate: tick,
  };
  for (const [event, listener] of Object.entries(listeners)) media.addEventListener(event, listener);
  const timer = setInterval(tick, 1000);
  const hidden = () => { if (visibility.hidden) flush(); };
  visibility.addEventListener('visibilitychange', hidden);

  function dispose() {
    flush();
    clearInterval(timer);
    for (const [event, listener] of Object.entries(listeners)) media.removeEventListener(event, listener);
    visibility.removeEventListener('visibilitychange', hidden);
    page.removeEventListener('pagehide', leaving);
  }
  const leaving = (event) => { if (event.persisted) flush(); else dispose(); };
  page.addEventListener('pagehide', leaving);
  return { flush, dispose };
}
