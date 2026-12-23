import { fetchJSON, sleep, subrequestBudgetExhausted } from "../scraper-shared.js";
import { unavailableCode } from "./unavailable.js";

// One instance per scheduled population, shared by its profile/item workers.
// This is transport scheduling only; all build caching remains in existing D1.
export function createScheduledJSON({
  request = fetchJSON,
  wait = sleep,
  now = Date.now,
  onRetry = () => {},
  onWait = async () => {},
  intervalMs = 500,
  maxCooldownMs = 10 * 60000,
  maxDurationMs = 80 * 60000,
} = {}) {
  const hosts = new Map();
  const metrics = { retries: 0, rateLimits: 0, transportFallbacks: 0 };
  let rateLimitWaitSpent = 0;
  let fatal = null;
  const deadline = now() + maxDurationMs;

  function checkDeadline() {
    if (!fatal && now() >= deadline)
      fatal = Object.assign(
        new Error("Scheduled upstream time limit reached; previous dataset retained."),
        {
          code: "PREFETCH_DEADLINE",
          retryable: false,
        }
      );
    if (fatal) throw fatal;
  }

  async function pause(until) {
    while (now() < until) {
      checkDeadline();
      try {
        await onWait();
      } catch (error) {
        fatal = error;
        throw error;
      }
      checkDeadline();
      const remaining = until - now();
      if (remaining > 0) await wait(Math.min(30000, remaining, deadline - now()));
    }
  }

  async function enter(host) {
    if (!hosts.has(host))
      hosts.set(host, {
        queue: Promise.resolve(),
        next: 0,
        cooldown: 0,
        rateLimitUntil: 0,
        interval: intervalMs,
      });
    const state = hosts.get(host);
    const previous = state.queue;
    let release;
    state.queue = new Promise((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      checkDeadline();
      if (state.blocked) throw state.blocked;
      while (!state.blocked && now() < Math.max(state.next, state.cooldown))
        await pause(Math.max(state.next, state.cooldown));
      if (state.blocked) throw state.blocked;
      checkDeadline();
      state.next = now() + state.interval;
    } finally {
      release();
    }
    return state;
  }

  async function json(
    url,
    headers,
    method,
    body,
    budget,
    logger,
    timeoutMs,
    validate = () => {},
    { fallbackAvailable = false, unavailableFallback = false, retryProfileTimeout = false } = {}
  ) {
    checkDeadline();
    const host = new URL(url).host;
    for (let attempt = 0; ; attempt++) {
      if (budget && !budget.canAfford())
        throw new subrequestBudgetExhausted(budget.used, budget.hardLimit);
      const state = await enter(host);
      try {
        if (attempt === 0 && unavailableFallback) metrics.transportFallbacks++;
        const data = await request(url, headers, method, body, budget, logger, timeoutMs);
        validate(data);
        return data;
      } catch (error) {
        // A certificate failure cannot recover through retries on this host.
        // Keep verification enabled; callers may still use the official proxy.
        if (error.code === "UPSTREAM_TLS") state.blocked = error;
        // Try the alternate transport before spending time retrying an
        // unavailable direct response. Both transports still validate the same
        // official payload; unresolved fallback requests retain bounded retries.
        if (fallbackAvailable && unavailableCode(error)) throw error;
        if (error instanceof subrequestBudgetExhausted || error.retryable === false) throw error;
        const limited = error.status === 429;
        if (limited) {
          metrics.rateLimits++;
          state.interval = Math.max(state.interval, 1000);
        }
        const retryable =
          limited ||
          error.status === 408 ||
          error.status === 404 ||
          error.status >= 500 ||
          (!error.status && error.retryable !== false);
        const attempts = limited ? 4 : 2;
        // A failing profile read blocks the whole population. Give an
        // exhausted proxy timeout one later attempt, retaining other reads.
        // Item details and other failures keep their ordinary retry policy.
        const recoveringProfile =
          retryProfileTimeout && attempt === attempts && error.code === "UPSTREAM_TIMEOUT";
        const delay = Math.max(
          error.retryAfterMs || 0,
          recoveringProfile ? 300000 : limited ? 30000 * 2 ** attempt : 5000 * 3 ** attempt
        );
        const failedAt = now();
        const retryAt = failedAt + delay;
        // Several in-flight requests can see the same rate limit. Charge only
        // the time this response adds to the host's existing 429 cooldown.
        const extraRateLimitWait = limited
          ? Math.max(0, retryAt - Math.max(failedAt, state.rateLimitUntil))
          : 0;
        const rateLimitBudgetExceeded = rateLimitWaitSpent + extraRateLimitWait > maxCooldownMs;
        // Retry-After on a gateway/service error applies to the host too,
        // including the last failed attempt. Queued requests share this pause.
        if (limited || recoveringProfile || error.retryAfterMs > 0)
          state.cooldown = Math.max(state.cooldown, retryAt);
        if (
          !retryable ||
          (attempt >= attempts && !recoveringProfile) ||
          (limited && rateLimitBudgetExceeded)
        ) {
          error.retryExhausted = true;
          if (limited) {
            if (rateLimitBudgetExceeded) error.message += " (rate-limit wait budget exhausted)";
            state.blocked = error;
          }
          throw error;
        }
        // Ordinary per-request retries must not exhaust rate-limit recovery
        // for the remainder of a 2,500+ request population. They remain bounded
        // by two retries per request and the overall job deadline.
        if (limited) {
          state.rateLimitUntil = Math.max(state.rateLimitUntil, retryAt);
          rateLimitWaitSpent += extraRateLimitWait;
        }
        metrics.retries++;
        onRetry({ host, error, delayMs: delay, attempt: attempt + 1 });
        await pause(retryAt);
      }
    }
  }
  return { json, metrics };
}
