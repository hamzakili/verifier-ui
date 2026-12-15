/**
 * Account-level request limiter for one provider (shared by every job and request that uses that
 * provider's API key). It only queues requests: it never rejects them, never ties a request to a
 * job, and never makes one job wait for another job's emails. Calls start in FIFO order, with at
 * most `maxConcurrent` in flight and at most `perSecond` starts in any rolling second.
 *
 * The limits are configuration, not provider-published figures: set them to what your provider
 * plan allows (MILLIONVERIFIER_MAX_CONCURRENT_REQUESTS / ..._REQUESTS_PER_SECOND, same for NEVERBOUNCE_).
 */
export function createRateLimiter({ maxConcurrent = 10, perSecond = 20, now = () => Date.now() } = {}) {
  const queue = [];
  const starts = []; // timestamps of recent starts (rolling 1 s window)
  let active = 0;
  let timer = null;
  const stats = { started: 0, queuedMax: 0 };

  function pump() {
    timer = null;
    while (queue.length && active < maxConcurrent) {
      const t = now();
      while (starts.length && t - starts[0] >= 1000) starts.shift();
      if (perSecond > 0 && starts.length >= perSecond) {
        // Kept referenced on purpose: queued calls must start even if nothing else keeps the
        // process alive (the timer only exists while work is queued).
        timer = setTimeout(pump, Math.max(1, 1000 - (t - starts[0])));
        return;
      }
      const { fn, resolve, reject } = queue.shift();
      starts.push(t);
      active += 1;
      stats.started += 1;
      Promise.resolve()
        .then(fn)
        .then(resolve, reject)
        .finally(() => {
          active -= 1;
          if (!timer) pump();
        });
    }
  }

  return {
    /** Run fn() when a slot is free; resolves/rejects with fn's result. */
    schedule(fn) {
      return new Promise((resolve, reject) => {
        queue.push({ fn, resolve, reject });
        stats.queuedMax = Math.max(stats.queuedMax, queue.length);
        if (!timer) pump();
      });
    },
    stats: () => ({ ...stats, active, queued: queue.length, maxConcurrent, perSecond }),
  };
}

// Which adapter / client methods are uploads and which only watch an existing provider job.
const SUBMIT_METHODS = new Set(['createJob']);
const MONITOR_METHODS = new Set(['jobStatus', 'jobResults', 'startJob']);

/**
 * Wrap every method of a provider adapter so its API calls go through the account limiter.
 * Optional lanes add their own caps on top (nested inside the account limiter, never instead of it):
 *   lanes.submit  — uploads (createJob): a few large requests, never allowed to crowd out monitoring
 *   lanes.monitor — status / results / start of existing provider jobs
 * A call waits for its lane first and then for the account limiter; the account limiter never waits
 * on a lane, so the nesting cannot deadlock.
 */
export function withRateLimit(adapter, limiter, lanes = {}) {
  if (!adapter || !limiter) return adapter;
  const wrapped = {};
  for (const [k, v] of Object.entries(adapter)) {
    if (typeof v !== 'function' || k === 'reset') {
      wrapped[k] = v;
      continue;
    }
    const lane = SUBMIT_METHODS.has(k) ? lanes.submit : MONITOR_METHODS.has(k) ? lanes.monitor : null;
    const viaAccount = (args) => limiter.schedule(() => v.apply(adapter, args));
    wrapped[k] = lane ? (...args) => lane.schedule(() => viaAccount(args)) : (...args) => viaAccount(args);
  }
  return wrapped;
}
