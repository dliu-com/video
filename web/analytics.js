// Queue without delaying playback; Traffic owns transport, cookies and event limits.
(() => {
  let warned = false;
  window.dlt = window.dlt || function () {
    const queue = window.dlt.q = window.dlt.q || [];
    if (queue.length < 500) queue.push(arguments);
    else if (!warned) {
      warned = true;
      console.warn('Video analytics queue is full; reporting is unavailable.');
    }
  };
  const script = document.createElement('script');
  script.async = true;
  // A returning browser may still have the pre-cutover helper cached for an hour.
  script.src = 'https://traffic.dliu.com/t/s.js?v=26c9034';
  script.addEventListener('error', () => console.warn('Traffic analytics could not load; video playback remains available.'));
  document.head.append(script);
})();
