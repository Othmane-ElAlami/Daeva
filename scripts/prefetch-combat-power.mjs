import { pathToFileURL } from "node:url";
import { fetchCharacterBuild } from "../src/lib/character-builds.js";
import { classes, createBudget, sleep } from "../src/lib/scraper-shared.js";
import { characterKey, normalizeRegion } from "../src/lib/regions.js";
import { COMBAT_POWER, CP_SOURCE } from "../src/lib/discovery-config.js";
import { createScheduledJSON } from "../src/lib/prefetch/upstream.js";
import { advanceRunnerPlayer, runnerPublicationCheckpoint } from "../src/lib/prefetch/handoff.js";
import {
  MAX_CONSECUTIVE_UNAVAILABLE,
  populationOmissionLimit,
  unavailableCode,
  unavailableStreak,
} from "../src/lib/prefetch/unavailable.js";

// Only official build fetching runs here. The authenticated API owns discovery,
// freshness, leases, cache reuse, completeness checks and final D1 publication.
export async function runCombatPowerPrefetch({
  apiUrl,
  secret,
  cls,
  region,
  request = fetch,
  enrich = fetchCharacterBuild,
  wait = sleep,
  log = console.log,
}) {
  const url = new URL(apiUrl);
  if (
    !secret ||
    !classes.includes(cls) ||
    !normalizeRegion(region) ||
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
  )
    throw new Error("Valid API_URL, ADMIN_SECRET, REGION and PREFETCH_CLASS are required.");
  region = normalizeRegion(region);
  const endpoint = `${apiUrl.replace(/\/$/, "")}/api/prefetch/run`;
  const base = { cls, region, leaderboard: COMBAT_POWER, execution: "runner" };
  const headers = { "Content-Type": "application/json", Authorization: `Bearer ${secret}` };
  // Replaying a lost first response must not wait on a lease we just acquired.
  const runToken = crypto.randomUUID();
  let playerSteps = false;
  let adaptiveOmissions = false;
  let continuation;
  let enrichedBuild;
  let unavailable;
  let previousCount = -1;
  let previousProgress = -1;
  let waiting = 0;
  let requests = 0;
  let enrichedCount = 0;
  let phase = "api";
  let target = null;
  const safeText = (value, limit = 500) =>
    String(value).replaceAll(secret, "[redacted]").replace(/\s+/g, " ").slice(0, limit);
  let lastHeartbeat = Date.now();
  let heartbeat = null;
  async function keepLease() {
    if (heartbeat) return heartbeat;
    if (!continuation?.refreshToken || Date.now() - lastHeartbeat < 60000) return;
    lastHeartbeat = Date.now();
    heartbeat = (async () => {
      try {
        const data = await post({ ...base, continuation, heartbeat: true });
        if (data.heartbeat !== true || data.playerCount !== continuation.processedCount)
          throw new Error("Population lease could not be renewed during upstream backoff.");
      } catch (error) {
        error.code = "LEASE_LOST";
        error.retryable = false;
        throw error;
      }
    })();
    try {
      await heartbeat;
    } finally {
      heartbeat = null;
    }
  }
  const upstream = createScheduledJSON({
    onWait: keepLease,
    onRetry: ({ host, error, delayMs, attempt }) =>
      log(
        `${region}/${cls}: ${safeText(error.message)} from ${host}; retry ${attempt} in ${Math.ceil(delayMs / 1000)}s`
      ),
  });

  async function retryAPI(response, attempt, detail, discoveryTimedOut = false) {
    // Gateway/platform failures can outlast a short 2/4-second retry window,
    // including the final publication after all character work has finished.
    // Broken connections and truncated HTTP-200 bodies need the same recovery
    // window as gateway errors. Replaying still uses the identical checkpoint.
    // A typed discovery timeout gets one later probe after the
    // ordinary retries. The API has released the lease on that response.
    const delayedDiscovery = discoveryTimedOut && attempt === 2;
    const maxDelay = delayedDiscovery ? 240000 : 120000;
    let delay = delayedDiscovery ? maxDelay : 30000 * (attempt + 1);
    const retryAfter = response?.headers.get("retry-after");
    if (retryAfter) {
      const requested = /^\d+$/.test(retryAfter)
        ? Number(retryAfter) * 1000
        : Date.parse(retryAfter) - Date.now();
      if (Number.isFinite(requested)) delay = Math.max(delay, requested);
    }
    // Keep recovery inside the ten-minute population lease. Never retry sooner
    // than requested if the server asks for a longer pause than this job allows.
    if (delay > maxDelay)
      throw new Error(`Prefetch API recovery exceeds the retry wait limit (${detail}).`);
    log(
      `${region}/${cls}: retrying API response (${detail}, attempt ${attempt + 1}/${discoveryTimedOut ? 4 : 3}) in ${Math.ceil(delay / 1000)}s`
    );
    await wait(delay);
  }

  async function post(body) {
    for (let attempt = 0; attempt < 4; attempt++) {
      let response;
      let data;
      let text = "";
      try {
        response = await request(endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          redirect: "error",
          signal: AbortSignal.timeout(60000),
        });
        text = await response.text();
        data = JSON.parse(text);
      } catch (error) {
        const code = text.match(/error code:\s*(\d{4})\b/i)?.[1];
        const status = response ? `HTTP ${response.status}` : "network/timeout";
        const ray = response?.headers.get("cf-ray");
        const type = response?.headers.get("content-type");
        const reason = response
          ? text.replace(/<[^>]*>/g, " ").trim() || "empty or interrupted response"
          : error.message;
        const transportCode = error.cause?.code || error.code;
        const detail = `${status}${code ? `, Cloudflare ${code}` : ""}${
          ray ? `, Ray ${safeText(ray, 80)}` : ""
        }${type ? `, ${safeText(type, 80)}` : ""}${
          transportCode ? `, ${safeText(transportCode, 80)}` : ""
        }: ${safeText(reason, 160)}`;
        if (attempt >= 2 || [400, 401, 403, 404].includes(response?.status))
          throw new Error(
            `Prefetch API returned an unavailable or malformed response (${detail}).`
          );
        await retryAPI(response, attempt, detail);
        continue;
      }
      if (response.status === 202 && data?.inProgress === true) return { waiting: true };
      if (response.status === 503 && data?.code === "PREFETCH_DISABLED") return { disabled: true };
      if (!response.ok) {
        const detail = `HTTP ${response.status}, ${safeText(data?.code || "unknown", 80)}${
          typeof data?.error === "string" ? `: ${safeText(data.error, 300)}` : ""
        }`;
        const discoveryTimedOut =
          response.status === 503 &&
          data?.code === "UPSTREAM_UNAVAILABLE" &&
          data.retryable === true;
        if (
          ([500, 502, 503, 504].includes(response.status) && attempt < 2) ||
          (discoveryTimedOut && attempt === 2)
        ) {
          // Replay only this checkpoint/upload/publication, never discovery or
          // enrichment that has already succeeded.
          await retryAPI(response, attempt, detail, discoveryTimedOut);
          continue;
        }
        throw Object.assign(new Error(`Prefetch API failed (${detail}).`), { code: data?.code });
      }
      const validCheckpoint = body.playerStep
        ? data?.complete === false &&
          !data.continuation &&
          typeof data.playerPrepared === "boolean" &&
          (!body.enrichedBuild || data.playerPrepared) &&
          data.playerCount === body.playerStep.processedCount + Number(data.playerPrepared)
        : data?.complete === true || !!data?.continuation;
      if (
        data?.success !== true ||
        data.class !== cls ||
        data.region !== region ||
        data.leaderboard !== COMBAT_POWER ||
        data.errorCount !== 0 ||
        !Number.isInteger(data.playerCount) ||
        !validCheckpoint
      )
        throw new Error("Prefetch API returned an incomplete or invalid population.");
      return data;
    }
  }

  try {
    // Each new build has its own upload acknowledgement and preparation call.
    // Allow both while retaining a bounded guard for cached waves/omissions.
    while (requests < 320) {
      phase = "api";
      const step =
        playerSteps && !unavailable && !continuation?.phase && continuation?.players?.length
          ? {
              player: continuation.players[0],
              processedCount: continuation.processedCount,
              refreshToken: continuation.refreshToken,
            }
          : null;
      let data = await post(
        step
          ? { ...base, playerStep: step, ...(enrichedBuild ? { enrichedBuild } : {}) }
          : {
              ...base,
              ...(continuation ? { continuation } : { runToken }),
              ...(enrichedBuild ? { enrichedBuild, uploadOnly: true } : {}),
              ...(unavailable ? { unavailable } : {}),
            }
      );
      lastHeartbeat = Date.now();
      if (data.disabled) {
        log(`${region}/${cls}: prefetch disabled`);
        return { skipped: true };
      }
      if (data.waiting) {
        if (++waiting >= 360) throw new Error("Population preparation wait limit reached.");
        await wait(5000);
        continue;
      }
      if (data.playerSteps === true) playerSteps = true;
      // An older Worker may still enforce 25 while the new runner is active.
      if (data.adaptiveOmissions === true) adaptiveOmissions = true;
      if (step) {
        const next = data.playerPrepared
          ? runnerPublicationCheckpoint(advanceRunnerPlayer(continuation), 100)
          : continuation;
        data = {
          ...data,
          continuation: next,
          sourceMeta: next.sourceMeta,
          enrichPlayer: data.playerPrepared ? undefined : step.player,
        };
      }
      requests++;
      log(`${region}/${cls}: ${data.playerCount} builds prepared`);
      if (data.complete === true) {
        if (data.continuation || data.playerCount < 1)
          throw new Error("Prefetch API did not publish a complete population.");
        return {
          complete: true,
          buildCount: data.playerCount,
          enrichedCount,
          requests,
          cacheHit: data.skipped === true,
          upstreamRetries: upstream.metrics.retries,
          rateLimits: upstream.metrics.rateLimits,
          upstreamFallbacks: upstream.metrics.transportFallbacks,
          unavailableCount: data.sourceMeta?.unavailablePlayers?.length || 0,
        };
      }
      const unavailableCount = data.sourceMeta?.unavailablePlayers?.length || 0;
      const progress = data.playerCount + unavailableCount;
      // A cache-only checkpoint can hand off its next uncached player without
      // incrementing the build count. Accept that transition once; an upload or
      // omission must still advance progress before another build is fetched.
      const handoff = data.enrichPlayer && !enrichedBuild && !unavailable;
      if (progress < previousProgress || (progress === previousProgress && !handoff))
        throw new Error("Population preparation made no progress.");
      previousCount = data.playerCount;
      previousProgress = progress;
      continuation = data.continuation;
      enrichedBuild = undefined;
      unavailable = undefined;
      const player = data.enrichPlayer;
      if (!player) continue;
      phase = "enrichment";
      target = player;
      if (
        player.source !== CP_SOURCE ||
        player.region !== region ||
        player.class !== cls ||
        characterKey(player) !== characterKey(continuation.players?.[0] || {})
      )
        throw new Error("Enrichment target does not match the discovered population.");
      // Retry this character once, keeping all previously prepared characters.
      // Missing/mismatched profiles and incomplete item details never get uploaded.
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const result = await enrich(player, null, createBudget(), {
            retryItemDetails: true,
            retryEquipmentChanges: true,
            // Allow for response latency without increasing the per-host
            // request rate enforced by the shared scheduled transport.
            itemConcurrency: 4,
            requestJSON: upstream.json,
          });
          if (!result?.build || result.warnings?.length) {
            const warnings = result?.warnings || [];
            const failures = result?.itemFailures || [];
            // Surface the transport error that prevents backfill, even if
            // several earlier missing items would otherwise fill the log.
            const blocker = failures.findIndex((failure) => !unavailableCode(failure));
            const details =
              blocker >= 0
                ? [warnings[blocker], ...warnings.filter((_, index) => index !== blocker)]
                : warnings;
            const error = new Error(
              `Official build details are incomplete: ${safeText(details.slice(0, 3).join("; ") || "missing build")}`
            );
            error.code =
              failures.length && blocker < 0 ? "ITEM_UNAVAILABLE" : "ITEM_DETAILS_INCOMPLETE";
            error.retryable = false;
            throw error;
          }
          if (result.equipmentRefreshed)
            log(
              `${region}/${cls}: refreshed changed equipment for ${safeText(player.characterName || player.characterId)} (rank ${player.rank})`
            );
          enrichedBuild = result.build;
          break;
        } catch (error) {
          const code = unavailableCode(error);
          if (code && (attempt || error.retryable === false || error.retryExhausted)) {
            const omissionLimit = populationOmissionLimit(data.playerCount, adaptiveOmissions);
            const streak = unavailableStreak(continuation);
            if (unavailableCount >= omissionLimit || streak >= MAX_CONSECUTIVE_UNAVAILABLE)
              throw new Error(
                `Too many unavailable profiles: ${
                  unavailableCount >= omissionLimit
                    ? `population omission limit ${omissionLimit} reached`
                    : `consecutive omission limit ${MAX_CONSECUTIVE_UNAVAILABLE} reached`
                } (${unavailableCount} omitted, ${streak} consecutive); previous dataset retained.`
              );
            unavailable = { code, reason: safeText(error.message) };
            log(
              `${region}/${cls}: omitting unavailable ${safeText(player.characterName || player.characterId)} (rank ${player.rank}, ${code}); trying the next CP rank`
            );
            break;
          }
          // Item retries already retained the successful details; do not fetch
          // an entire character again for an unresolved item failure.
          if (
            attempt ||
            error.retryable === false ||
            error.retryExhausted ||
            ["ITEM_DETAILS_INCOMPLETE", "EQUIPMENT_REFRESH_FAILED"].includes(error.code)
          )
            throw error;
          await wait(2000);
        }
      }
      if (enrichedBuild) enrichedCount++;
    }
    throw new Error("Population preparation batch limit reached.");
  } catch (error) {
    const context = `${region}/${cls} ${phase} at ${Math.max(previousCount, 0)} builds${target ? ` (${target.characterName || target.characterId}, rank ${target.rank})` : ""}`;
    const problem = new Error(
      safeText(
        `${context}: ${error.message}${
          error.officialFailure ? ` (official: ${error.officialFailure.message})` : ""
        }`
      )
    );
    // Release the existing population lease without touching its last-good data.
    if (continuation?.refreshToken && error.code !== "LEASE_LOST") {
      try {
        const response = await request(endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify({
            ...base,
            continuation,
            failed: true,
            failure: { phase, message: problem.message },
          }),
          redirect: "error",
          signal: AbortSignal.timeout(30000),
        });
        await response.body?.cancel();
      } catch {
        // If the API is unreachable, the bounded lease still expires normally.
      }
    }
    throw problem;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await runCombatPowerPrefetch({
      apiUrl: process.env.API_URL,
      secret: process.env.ADMIN_SECRET,
      cls: process.env.PREFETCH_CLASS,
      region: process.env.REGION,
    });
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
