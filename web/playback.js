const COLLECTOR = 'https://traffic.dliu.com/t/v';
const SESSION_SECONDS = 86400;

function sessionId() {
  return [...crypto.getRandomValues(new Uint8Array(16))].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function sendReport(videoId, sid, sequence, seconds, source) {
  const params = new URLSearchParams({ h: 'video.dliu.com', v: videoId, sid, n: String(sequence), s: String(seconds), src: source });
  const url = `${COLLECTOR}?${params}`;
  try {
    if (navigator.sendBeacon?.(url)) return;
  } catch (error) {
    console.warn('Video analytics beacon could not be queued:', error);
  }
  fetch(url, { method: 'POST', credentials: 'omit', keepalive: true, mode: 'cors' })
    .then((response) => {
      if (!response.ok) throw new Error(`Video analytics report failed (${response.status})`);
    })
    .catch((error) => console.warn('Video analytics report failed:', error));
}

export function trackPlayback(media, video) {
  let sid;
  try {
    sid = sessionId();
  } catch (error) {
    console.warn('Video analytics is unavailable:', error);
    return;
  }
  let sequence = 0;
  let baseSeconds = 0;
  const source = location.pathname.startsWith('/embed/') ? 'embed' : 'watch';
  return observePlayback(media, (milliseconds) => {
    const total = Math.floor(milliseconds / 1000);
    while (total - baseSeconds > SESSION_SECONDS) {
      sendReport(video.id, sid, ++sequence, SESSION_SECONDS, source);
      baseSeconds += SESSION_SECONDS;
      sid = sessionId();
      sequence = 0;
      sendReport(video.id, sid, ++sequence, 0, source);
    }
    sendReport(video.id, sid, ++sequence, total - baseSeconds, source);
  });
}

// Watch time is elapsed playback time, not the distance travelled by the seek bar.
export function observePlayback(media, report, {
  now = () => performance.now(),
  page = window,
  visibility = document,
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
    let progress = media.currentTime - lastTime;
    if (progress < 0 && media.loop && Number.isFinite(media.duration)) {
      progress += media.duration;
    }
    if (running && !media.seeking && lastRate > 0 && progress > 0 &&
        progress <= elapsed * lastRate / 1000 + 0.5) {
      watchedMs += Math.min(elapsed, progress * 1000 / lastRate);
    }
    lastTime = media.currentTime;
    lastNow = stamp;
    lastRate = media.playbackRate;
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
