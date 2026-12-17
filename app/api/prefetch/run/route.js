// ─────────────────────────────────────────────────────────────────────────────
// POST /api/prefetch/run — Trigger a Single Prefetch Job
// ─────────────────────────────────────────────────────────────────────────────
// Fetches the top 100 players for one class×leaderboard combination from
// upstream APIs and stores the aggregated result in the D1 prefetch_cache.
//
// This endpoint is called by a GitHub Actions cron workflow every six hours,
// once per supported region/class in CP mode (24 jobs). It can also be triggered
// manually for testing or cache warming.
//
// Authentication: Bearer token (ADMIN_SECRET) required.
// ─────────────────────────────────────────────────────────────────────────────

import { getRequestContext } from "@cloudflare/next-on-pages";
import { validateAdminRequest, unauthorizedResponse } from "@/lib/admin-auth";
import { getPrefetchCache, setPrefetchCache } from "@/lib/prefetch/cache";
import { loadConfig } from "@/lib/prefetch/config";
import { runPrefetchJob } from "@/lib/prefetch/runner";
import { classes, leaderboardTypes } from "@/lib/scraper-shared";
import { COMBAT_POWER, CP_SOURCE, isHistoricalOnly } from "@/lib/discovery-config";
import { characterKey, normalizeRegion } from "@/lib/regions";
import { BUILD_FRESH_MS, isFreshBuild, loadCachedBuilds } from "@/lib/character-builds";
import { validateContinuation } from "@/lib/analyzer";
import { saveMetaSnapshot } from "@/lib/meta-snapshots";
import { inspectPopulation, populationTarget } from "@/lib/prefetch/population";
import { claimRefresh, renewRunnerRefresh, updateRefresh } from "@/lib/prefetch/refresh";
import {
  validRunnerBuild,
  acceptRunnerBuild,
  validRunnerToken,
  validPlayerStep,
  storeRunnerBuild,
  runnerPublicationCheckpoint,
  validUnavailablePlayer,
  omitUnavailablePlayer,
} from "@/lib/prefetch/handoff";

export const runtime = "edge";

function failureMessage(message, secret) {
  let detail =
    typeof message === "string" && message
      ? message
      : "Upstream preparation failed; previous dataset retained.";
  if (secret) detail = detail.replaceAll(String(secret), "[redacted]");
  return detail.replace(/\s+/g, " ").slice(0, 500);
}

export async function POST(request) {
  const { env } = getRequestContext();

  const { authorized } = await validateAdminRequest(request, env);
  if (!authorized) return unauthorizedResponse();

  const config = loadConfig(env);
  if (!config.enabled) {
    return Response.json(
      {
        error: "Prefetch system is disabled via PREFETCH_ENABLED=false",
        code: "PREFETCH_DISABLED",
      },
      { status: 503 }
    );
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const { cls, leaderboard } = body || {};

  if (!cls || !classes.includes(cls)) {
    return Response.json(
      { error: `Invalid class: ${cls}. Expected one of: ${classes.join(", ")}` },
      { status: 400 }
    );
  }
  if (!leaderboard || !Object.hasOwn(leaderboardTypes, leaderboard)) {
    return Response.json(
      {
        error: `Invalid leaderboard: ${leaderboard}. Expected one of: ${Object.keys(leaderboardTypes).join(", ")}`,
      },
      { status: 400 }
    );
  }
  if (isHistoricalOnly(leaderboard, config.sourceMode))
    return Response.json(
      { error: "Mode-specific prefetch is unavailable in Combat Power mode." },
      { status: 503 }
    );
  const region = leaderboard === COMBAT_POWER ? normalizeRegion(body.region || "GLOBAL") : "all";
  if (!region) return Response.json({ error: "Invalid region." }, { status: 400 });
  const analysisConfig = {
    cls,
    lbType: leaderboard,
    region,
    limit: 100,
    serverId: "all",
    race: "all",
    runeFilter: "all",
  };
  if (body.continuation && !validateContinuation(body.continuation, analysisConfig))
    return Response.json({ error: "Invalid continuation population." }, { status: 400 });
  const external = body.execution === "runner";
  if (external && (leaderboard !== COMBAT_POWER || !env.DB))
    return Response.json(
      { error: "Runner execution requires a Combat Power D1 population." },
      { status: 400 }
    );
  const step = body.playerStep;
  if (
    body.runToken !== undefined &&
    (!external || body.continuation || step || !validRunnerToken(body.runToken))
  )
    return Response.json({ error: "Invalid scheduled run token." }, { status: 400 });
  if (
    step !== undefined &&
    (!external ||
      body.continuation ||
      body.failed ||
      body.heartbeat ||
      body.unavailable ||
      body.uploadOnly ||
      !validPlayerStep(step, analysisConfig))
  )
    return Response.json({ error: "Invalid scheduled player step." }, { status: 400 });
  if (
    body.enrichedBuild &&
    (!external ||
      !validRunnerBuild(
        body.enrichedBuild,
        step ? { players: [step.player], processedCount: step.processedCount } : body.continuation,
        analysisConfig
      ))
  )
    return Response.json(
      { error: "Enriched build does not match the pending population." },
      { status: 400 }
    );
  if (
    body.uploadOnly &&
    (body.uploadOnly !== true ||
      !body.enrichedBuild ||
      body.failed ||
      body.heartbeat ||
      body.unavailable)
  )
    return Response.json(
      { error: "An upload checkpoint requires only its enriched build." },
      { status: 400 }
    );
  if (body.failed && (!external || !body.continuation))
    return Response.json(
      { error: "A runner failure requires its pending continuation." },
      { status: 400 }
    );
  if (
    body.unavailable &&
    (!external ||
      !body.continuation?.refreshToken ||
      body.failed ||
      body.enrichedBuild ||
      body.heartbeat ||
      !validUnavailablePlayer(body.unavailable, body.continuation))
  )
    return Response.json(
      { error: "Invalid or excessive unavailable-profile report." },
      { status: 400 }
    );
  if (
    body.heartbeat &&
    (!external || !body.continuation?.refreshToken || body.failed || body.enrichedBuild)
  )
    return Response.json(
      { error: "A runner heartbeat requires its pending lease only." },
      { status: 400 }
    );

  const startTime = Date.now();
  let refreshToken = null;

  try {
    if (step) {
      if (
        !(await renewRunnerRefresh(env.DB, analysisConfig, step.refreshToken, step.processedCount))
      )
        return Response.json(
          { error: "Scheduled population lease is no longer active.", code: "LEASE_LOST" },
          { status: 409 }
        );
      refreshToken = step.refreshToken;
      let playerPrepared;
      if (body.enrichedBuild) {
        await storeRunnerBuild(env.DB, body.enrichedBuild);
        playerPrepared = true;
      } else {
        const cached = await loadCachedBuilds(env.DB, [step.player], {
          normalize: true,
          maxAgeMs: BUILD_FRESH_MS,
        });
        playerPrepared = isFreshBuild(cached.get(characterKey(step.player)));
      }
      // Discovery and publication still validate the whole population. These
      // frequent requests only parse one identity and acknowledge one build.
      return Response.json({
        success: true,
        complete: false,
        class: cls,
        leaderboard,
        region,
        playerPrepared,
        playerCount: step.processedCount + Number(playerPrepared),
        errorCount: 0,
      });
    }
    if (!body.continuation) {
      const cached = await getPrefetchCache(env.DB, cls, leaderboard, false, region, {
        metadataOnly: leaderboard === COMBAT_POWER,
      });
      const complete =
        leaderboard !== COMBAT_POWER ||
        (cached?.source === CP_SOURCE &&
          cached.data?.population?.valid === true &&
          cached.data.population.complete === true &&
          cached.data.sourceMeta?.buildHealth !== "partial" &&
          cached.buildCount >= populationTarget(cached.data)) ||
        // Full-build responses, when supplied, require the same validation.
        inspectPopulation(cached, cls, leaderboard, region).complete;
      // A small interactive sample must not suppress the scheduled top-100 job.
      if (cached && complete && Date.now() - cached.fetchedAt < config.minRefreshMinutes * 60000)
        return Response.json({
          success: true,
          complete: true,
          skipped: true,
          reason: "Recently refreshed",
          class: cls,
          leaderboard,
          region,
          playerCount: cached.buildCount ?? cached.builds.length,
          errorCount: 0,
          durationMs: Date.now() - startTime,
        });
    }
    const lease = await claimRefresh(
      env.DB,
      analysisConfig,
      body.continuation?.refreshToken || body.runToken,
      "scheduled"
    );
    if (!lease.acquired)
      return Response.json(
        { success: false, inProgress: true, class: cls, leaderboard, region, retryAfterMs: 5000 },
        { status: 202 }
      );
    refreshToken = lease.token;
    if (body.heartbeat) {
      await updateRefresh(env.DB, analysisConfig, refreshToken, "running", {
        buildCount: body.continuation.processedCount,
      });
      return Response.json({
        success: true,
        heartbeat: true,
        complete: false,
        class: cls,
        leaderboard,
        region,
        playerCount: body.continuation.processedCount,
        errorCount: 0,
        continuation: body.continuation,
      });
    }
    if (body.failed) {
      const failure = body.failure;
      let reason =
        ["api", "enrichment"].includes(failure?.phase) && typeof failure.message === "string"
          ? failure.message
          : "Scheduled official build enrichment failed; previous dataset retained.";
      reason = failureMessage(reason, env.ADMIN_SECRET);
      await updateRefresh(env.DB, analysisConfig, refreshToken, "failed", {
        buildCount: body.continuation.processedCount,
        error: reason,
      });
      return Response.json({ success: false, code: "ENRICHMENT_FAILED" }, { status: 502 });
    }
    const continuation = body.enrichedBuild
      ? await acceptRunnerBuild(env.DB, body.enrichedBuild, body.continuation)
      : body.unavailable
        ? omitUnavailablePlayer(body.unavailable, body.continuation)
        : body.continuation;
    if (body.uploadOnly === true) {
      // Acknowledging one validated upload must not also read/normalize the
      // next cached players. Keep those CPU costs in a separate invocation.
      // Opt in so older scheduled runners retain their original batch budget.
      await updateRefresh(env.DB, analysisConfig, refreshToken, "running", {
        buildCount: continuation.processedCount,
      });
      return Response.json({
        success: true,
        complete: false,
        class: cls,
        leaderboard,
        region,
        continuation: {
          ...runnerPublicationCheckpoint(continuation, analysisConfig.limit),
          refreshToken,
        },
        playerCount: continuation.processedCount,
        errorCount: 0,
        budgetUsed: 0,
        durationMs: Date.now() - startTime,
        errors: [],
        sourceMeta: continuation.sourceMeta,
      });
    }
    const result = await runPrefetchJob(cls, leaderboard, env.DB, {
      region,
      sourceMode: config.sourceMode,
      continuation,
      execution: external ? "runner" : undefined,
      env,
    });

    const errorCount = Math.max(result.errors.length, result.sourceMeta?.errorCount || 0);
    const population = inspectPopulation(
      {
        data: result.stats || { sourceMeta: result.sourceMeta },
        builds: result.builds,
        source: leaderboard === COMBAT_POWER ? CP_SOURCE : result.sourceMeta?.source,
      },
      cls,
      leaderboard,
      region
    );
    if (
      leaderboard === COMBAT_POWER &&
      (errorCount ||
        result.sourceMeta?.buildHealth === "partial" ||
        (!result.continuation && !population.complete))
    ) {
      await updateRefresh(env.DB, analysisConfig, refreshToken, "failed", {
        buildCount: result.continuation?.processedCount ?? population.buildCount,
        error: "Incomplete population; previous dataset retained.",
      });
      return Response.json(
        {
          success: false,
          complete: false,
          code: "INCOMPLETE_POPULATION",
          class: cls,
          leaderboard,
          region,
          playerCount: result.continuation?.processedCount ?? population.buildCount,
          expectedCount: population.expectedCount,
          errorCount,
          errors: result.errors.slice(0, 10),
          retryable: errorCount > 0,
          error:
            "Prefetch did not prepare a complete population. The previous dataset is retained.",
        },
        { status: 502 }
      );
    }
    if (result.continuation) {
      await updateRefresh(env.DB, analysisConfig, refreshToken, "running", {
        buildCount: result.continuation.processedCount,
      });
    }
    if (!result.continuation && result.stats && result.builds.length > 0) {
      const ttlMs = config.cacheTtlMinutes * 60_000;
      await setPrefetchCache(
        env.DB,
        cls,
        leaderboard,
        result.stats,
        result.builds,
        ttlMs,
        leaderboard === COMBAT_POWER ? CP_SOURCE : result.sourceMeta?.source || "prefetch",
        region,
        { preparedBy: "scheduled" }
      );
      await saveMetaSnapshot(env.DB, { cls, lbType: leaderboard, region }, result.stats);
      await updateRefresh(env.DB, analysisConfig, refreshToken, "complete", {
        buildCount: result.builds.length,
      });
    }

    return Response.json({
      success: true,
      complete: !result.continuation && result.builds.length > 0,
      class: cls,
      leaderboard,
      region,
      continuation: result.continuation
        ? { ...result.continuation, ...(refreshToken ? { refreshToken } : {}) }
        : null,
      playerCount: result.playerCount ?? result.builds.length,
      errorCount,
      budgetUsed: result.budgetUsed,
      durationMs: Date.now() - startTime,
      errors: result.errors.slice(0, 10),
      sourceMeta: result.sourceMeta,
      ...(body.runToken && result.continuation
        ? { playerSteps: true, adaptiveOmissions: true }
        : {}),
      ...(result.enrichPlayer ? { enrichPlayer: result.enrichPlayer } : {}),
    });
  } catch (err) {
    const isUpstreamFailure = err.name === "AllProvidersFailedError";
    const discoveryTimedOut = external && isUpstreamFailure && err.cause?.code === "TIMEOUT";
    const reason = failureMessage(err.message, env.ADMIN_SECRET);
    await updateRefresh(env.DB, analysisConfig, refreshToken, "failed", {
      error: reason,
      ...(body.continuation ? { buildCount: body.continuation.processedCount } : {}),
    }).catch(() => {});
    return Response.json(
      {
        success: false,
        class: cls,
        leaderboard,
        region,
        code: isUpstreamFailure ? "UPSTREAM_UNAVAILABLE" : "PREFETCH_FAILED",
        ...(discoveryTimedOut ? { retryable: true } : {}),
        error: reason,
        durationMs: Date.now() - startTime,
      },
      { status: isUpstreamFailure ? 503 : 500 }
    );
  }
}
