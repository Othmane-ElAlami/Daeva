import { readFileSync } from "node:fs";
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { memoryD1 } from "./helpers/d1.js";
import {
  getCachedPlayer,
  getCachedPlayers,
  setCachedPlayer,
  setNormalizedCachedBuild,
} from "../src/lib/db.js";
import { characterKey } from "../src/lib/regions.js";
import {
  getPrefetchCache,
  setPrefetchCache,
  getAllPrefetchEntries,
} from "../src/lib/prefetch/cache.js";
import { populationKey, discoveryConfig } from "../src/lib/discovery-config.js";
import { parseCombatPowerResponse } from "../src/lib/providers/leaderboard/shugo-combat-power.js";
import { getLeaderboard } from "../src/lib/providers/leaderboard/index.js";
import { analyze, analysisIdentity } from "../src/lib/analyzer.js";
import {
  loadCachedBuild,
  loadCachedBuilds,
  fetchCharacterBuild,
  BUILD_FRESH_MS,
} from "../src/lib/character-builds.js";
import { claimRefresh, updateRefresh } from "../src/lib/prefetch/refresh.js";
import { runPrefetchJob } from "../src/lib/prefetch/runner.js";
import {
  extractBuild,
  buildPlayerMetadata,
  aggregate,
  createBudget,
  createWorkerBudget,
  UpstreamTimeoutError,
} from "../src/lib/scraper-shared.js";
import {
  resultLabel,
  canQuickBuild,
  quickBuild,
  sourceHealthText,
  stigmaUsagePercent,
  groupEquipmentSlots,
} from "../src/lib/analyzer-presentation.js";

vi.mock("@cloudflare/next-on-pages", () => ({ getRequestContext: vi.fn() }));
import { getRequestContext } from "@cloudflare/next-on-pages";
import { POST } from "../app/api/scrape/route.js";
import { POST as prefetchPOST } from "../app/api/prefetch/run/route.js";
import { GET as prefetchStatus } from "../app/api/prefetch/status/route.js";
import { runCombatPowerPrefetch } from "../scripts/prefetch-combat-power.mjs";
import { createScheduledJSON } from "../src/lib/prefetch/upstream.js";

const fixture = (name) =>
  JSON.parse(readFileSync(new URL(`./fixtures/shugo-combat-power/${name}.json`, import.meta.url)));
const config = {
  cls: "chanter",
  lbType: "combat-power",
  sourceMode: "combat-power",
  limit: 10,
  region: "GLOBAL",
  serverId: "all",
  race: "all",
  runeFilter: "all",
};
const players = parseCombatPowerResponse(fixture("global"), config).rankings;
const equip = fixture("global-equipment");
equip.equipment.equipmentList = equip.equipment.equipmentList.slice(0, 1);
equip.profile = fixture("global-info").profile;
const details = [{ ...fixture("global-item"), slotPos: 1 }];
const sampleBuild = extractBuild({ ...players[0], _equip: equip }, {}, details, 3353, 222360);
let db;
beforeEach(() => {
  db = memoryD1();
  getRequestContext.mockReturnValue({ env: { DB: db, LEADERBOARD_SOURCE_MODE: "combat-power" } });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  db.sqlite.close();
});

async function events(body) {
  const response = await POST(
    new Request("http://test/api/scrape", {
      method: "POST",
      headers: { "Content-Type": "application/json", "cf-connecting-ip": "test" },
      body: JSON.stringify({ ...config, ...body }),
    })
  );
  const text = await response.text();
  if (response.status !== 200) return { response, body: JSON.parse(text) };
  return {
    response,
    events: text
      .split("\n\n")
      .filter(Boolean)
      .map((part) => JSON.parse(part.slice(6))),
  };
}

function mockOfficialPipeline() {
  const fetch = vi.fn(async (input) => {
    const url = new URL(input);
    if (url.pathname === "/api/leaderboard/combat-power") return Response.json(fixture("global"));
    if (url.pathname.endsWith("/character/equipment")) return Response.json(equip);
    if (url.pathname.endsWith("/character/info")) {
      const info = fixture("global-info");
      info.profile.characterId = url.searchParams.get("characterId");
      info.profile.serverId = Number(url.searchParams.get("serverId"));
      return Response.json(info);
    }
    if (url.pathname.endsWith("/character/equipment/item"))
      return Response.json(fixture("global-item"));
    throw new Error(`Unexpected upstream: ${url}`);
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

describe("CP cache identity and SQL behavior", () => {
  it("filters expired player rows in SQL before transferring/parsing them during runner preparation", async () => {
    const fetchedAt = Date.now() - 7 * 3600000;
    for (const player of players.slice(0, 2))
      await setCachedPlayer(
        db,
        player.characterId,
        player.serverId,
        player.region,
        equip,
        details,
        3353,
        { ...sampleBuild, ...buildPlayerMetadata(player), buildFetchedAt: fetchedAt },
        fetchedAt
      );
    await db
      .prepare("UPDATE player_cache SET character_id = ? WHERE character_id = ?")
      .bind(players[1].characterId, `GLOBAL:${players[1].characterId}`)
      .run();
    const prepare = db.prepare.bind(db);
    let rowsRead = 0;
    vi.spyOn(db, "prepare").mockImplementation((sql) => {
      const statement = prepare(sql);
      if (sql.includes("FROM player_cache")) {
        const all = statement.all.bind(statement);
        statement.all = async () => {
          const result = await all();
          rowsRead += result.results.length;
          return result;
        };
      }
      return statement;
    });
    const candidates = players.slice(0, 2);
    const fresh = await loadCachedBuilds(db, candidates, {
      normalize: true,
      maxAgeMs: BUILD_FRESH_MS,
    });
    expect([...fresh.values()]).toEqual([null, null]);
    expect(rowsRead).toBe(0);
    const retained = await loadCachedBuilds(db, candidates);
    expect([...retained.values()].every((build) => build.buildFetchedAt === fetchedAt)).toBe(true);
  });
  it("stores a large complete CP population losslessly and keeps encoded cache counts and guards accurate", async () => {
    const equipment = fixture("tw-equipment");
    equipment.equipment.equipmentList = equipment.equipment.equipmentList.slice(0, 22);
    const item = fixture("global-item");
    const details = equipment.equipment.equipmentList.map((entry) => ({
      ...item,
      id: entry.id,
      name: entry.name,
      slotPos: entry.slotPos,
    }));
    const player = parseCombatPowerResponse(fixture("tw"), {
      region: "TW",
      cls: "chanter",
    }).rankings[0];
    const base = extractBuild({ ...player, _equip: equipment }, {}, details, 3353, 1111968);
    const builds = Array.from({ length: 100 }, (_, index) => ({
      ...base,
      characterId: `large-sample-${index}`,
      rank: index + 1,
    }));
    const stats = { ...aggregate(builds), sourceMeta: { total: 100 } };
    const saved = await setPrefetchCache(
      db,
      "chanter",
      "combat-power",
      stats,
      builds,
      100000,
      "Shugo Combat Power",
      "TW"
    );
    expect(saved).toMatchObject({ stored: true, complete: true, buildCount: 100 });
    const row = db.sqlite.prepare("SELECT data, builds FROM prefetch_cache").get();
    expect(Buffer.byteLength(JSON.stringify(builds))).toBeGreaterThan(2_000_000);
    expect(Buffer.byteLength(row.data) + Buffer.byteLength(row.builds)).toBeLessThan(2_000_000);
    expect(JSON.parse(row.builds).encoding).toBe("object-table-v1");
    expect((await getPrefetchCache(db, "chanter", "combat-power", true, "TW")).builds).toEqual(
      builds
    );
    expect(
      await getPrefetchCache(db, "chanter", "combat-power", true, "TW", { metadataOnly: true })
    ).toMatchObject({ buildCount: 100, data: { population: { complete: true } } });
    expect((await getAllPrefetchEntries(db))[0]).toMatchObject({ buildCount: 100, complete: true });
    const sample = await setPrefetchCache(
      db,
      "chanter",
      "combat-power",
      stats,
      builds.slice(0, 1),
      100000,
      "Shugo Combat Power",
      "TW"
    );
    expect(sample.stored).toBe(false);
    expect(db.sqlite.prepare("SELECT builds FROM prefetch_cache").get().builds).toBe(row.builds);
  });
  it("separates Global/KR/TW even for identical character/server IDs", async () => {
    for (const region of ["GLOBAL", "KR", "TW"])
      await setCachedPlayer(db, "same-id", 1001, region, { region }, details, 1);
    for (const region of ["GLOBAL", "KR", "TW"])
      expect((await getCachedPlayer(db, "same-id", 1001, region)).equipData.region).toBe(region);
    const identities = ["GLOBAL", "KR", "TW"].map((region) => ({
      characterId: "same-id",
      serverId: 1001,
      region,
    }));
    const batch = await getCachedPlayers(db, identities);
    for (const player of identities)
      expect(batch.get(characterKey(player)).equipData.region).toBe(player.region);
    expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM player_cache").get().n).toBe(3);
  });
  it("reuses legacy character data only for its stored region", async () => {
    await db
      .prepare("INSERT INTO player_cache VALUES (?, ?, ?, ?, ?, ?, ?)")
      .bind("old-id", "1001", "KR", JSON.stringify(equip), JSON.stringify(details), 1, Date.now())
      .run();
    expect(await getCachedPlayer(db, "old-id", 1001, "TW")).toBeNull();
    expect(await getCachedPlayer(db, "old-id", 1001, "KR")).not.toBeNull();
    const identities = ["KR", "TW"].map((region) => ({
      characterId: "old-id",
      serverId: 1001,
      region,
    }));
    const batch = await getCachedPlayers(db, identities);
    expect(batch.get(characterKey(identities[0]))).not.toBeNull();
    expect(batch.get(characterKey(identities[1]))).toBeNull();
  });
  it("applies the 24-hour TTL to bulk reads without reviving an expired scoped row from legacy data", async () => {
    const player = { characterId: "expired", serverId: 1001, region: "GLOBAL" };
    await setCachedPlayer(
      db,
      player.characterId,
      player.serverId,
      player.region,
      equip,
      details,
      3353
    );
    db.sqlite
      .prepare("UPDATE player_cache SET fetched_at = ?")
      .run(Date.now() - 25 * 60 * 60 * 1000);
    await db
      .prepare("INSERT INTO player_cache VALUES (?, ?, ?, ?, ?, ?, ?)")
      .bind(
        "expired",
        "1001",
        "GLOBAL",
        JSON.stringify(equip),
        JSON.stringify(details),
        3353,
        Date.now()
      )
      .run();
    expect((await getCachedPlayers(db, [player])).get(characterKey(player))).toBeNull();
    expect(
      await getCachedPlayer(db, player.characterId, player.serverId, player.region)
    ).toBeNull();
  });
  it("upgrades raw caches to compact builds without changing official data or freshness", async () => {
    const player = players[0];
    await setCachedPlayer(
      db,
      player.characterId,
      player.serverId,
      player.region,
      equip,
      details,
      3353
    );
    const fetchedAt = Date.now() - 3600000;
    db.sqlite.prepare("UPDATE player_cache SET fetched_at = ?").run(fetchedAt);
    const upgraded = (await loadCachedBuilds(db, [player], { normalize: true })).get(
      characterKey(player)
    );
    expect(upgraded.buildFetchedAt).toBe(fetchedAt);
    const compact = (await getCachedPlayers(db, [player])).get(characterKey(player));
    expect(compact).toMatchObject({
      equipData: null,
      equipDetails: null,
      buildData: upgraded,
      fetchedAt,
    });
    const raw = await getCachedPlayer(db, player.characterId, player.serverId, player.region);
    expect(raw.equipData.equipment).toEqual(equip.equipment);
    expect(raw.equipData.skill).toEqual(equip.skill);
    expect(raw.equipDetails).toEqual(details);
    expect(await loadCachedBuild(db, player)).toEqual(upgraded);
    db.sqlite.prepare("UPDATE player_cache SET fetched_at = ?").run(Date.now() - 25 * 3600000);
    expect((await loadCachedBuilds(db, [player])).get(characterKey(player))).toBeNull();
  });
  it("does not overwrite a newer character snapshot during a lazy cache upgrade", async () => {
    const player = players[0];
    await setCachedPlayer(
      db,
      player.characterId,
      player.serverId,
      player.region,
      equip,
      details,
      3353
    );
    const row = (await getCachedPlayers(db, [player])).get(characterKey(player));
    db.sqlite.prepare("UPDATE player_cache SET fetched_at = ?").run(row.fetchedAt + 1);
    await setNormalizedCachedBuild(db, row.cacheId, player.serverId, sampleBuild, row.fetchedAt);
    const current = (await getCachedPlayers(db, [player])).get(characterKey(player));
    expect(current.buildData).toBeNull();
    expect(current.fetchedAt).toBe(row.fetchedAt + 1);
  });
  it("rebases discovery metadata on compact builds while preserving official build details", async () => {
    const player = players[0];
    await setCachedPlayer(
      db,
      player.characterId,
      player.serverId,
      player.region,
      equip,
      details,
      3353,
      sampleBuild
    );
    const updated = { ...player, rank: 9, characterName: "Renamed", combatPower: 300001 };
    const cached = (await loadCachedBuilds(db, [updated])).get(characterKey(updated));
    expect(cached).toMatchObject({
      name: "Renamed",
      rank: 9,
      leaderboardCombatPower: 300001,
      combatPower: 222360,
      activeSkills: sampleBuild.activeSkills,
      equipItems: sampleBuild.equipItems,
    });
    const legacy = {
      ...player,
      source: "Official AION 2",
      rank: 3,
      combatPower: null,
      gearScore: null,
    };
    expect(await loadCachedBuild(db, legacy)).toMatchObject({
      source: "Official AION 2",
      rank: 3,
      leaderboardCombatPower: null,
      leaderboardGearScore: null,
      combatPower: 222360,
    });
    const otherRegion = { ...player, region: "TW" };
    expect((await loadCachedBuilds(db, [otherRegion])).get(characterKey(otherRegion))).toBeNull();
  });
  it.each([{ characterId: "wrong-character" }, { region: "TW" }, { stigmaSkills: null }])(
    "rejects an invalid compact build instead of losing data on resume: %s",
    async (invalid) => {
      const player = players[0];
      await setCachedPlayer(
        db,
        player.characterId,
        player.serverId,
        player.region,
        equip,
        details,
        3353,
        { ...sampleBuild, ...invalid }
      );
      expect((await loadCachedBuilds(db, [player])).get(characterKey(player))).toBeNull();
      expect(await loadCachedBuild(db, player)).toBeNull();
    }
  );
  it("stores all region/source/type populations without overwriting legacy caches", async () => {
    await setPrefetchCache(db, "chanter", "nightmare", {}, [sampleBuild], 1000);
    for (const region of ["GLOBAL", "KR", "TW"])
      await setPrefetchCache(
        db,
        "chanter",
        "combat-power",
        {},
        [{ ...sampleBuild, region }],
        1000,
        "Shugo Combat Power",
        region
      );
    expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM prefetch_cache").get().n).toBe(4);
    expect((await getPrefetchCache(db, "chanter", "nightmare")).builds).toHaveLength(1);
    expect(
      new Set([
        populationKey("nightmare", "GLOBAL"),
        ...["GLOBAL", "KR", "TW"].map((region) => populationKey("combat-power", region)),
      ]).size
    ).toBe(4);
  });
  it("recomputes five-stigma combinations from a cached full build without fetching it again", async () => {
    const stigmaSkills = ["A", "B", "C", "D", "E", "F", "G"].map((name, index) => ({
      name,
      level: 7 - index,
      equipped: true,
    }));
    const build = { ...sampleBuild, stigmaSkills };
    const saved = await setPrefetchCache(
      db,
      "chanter",
      "combat-power",
      {
        ...aggregate([build]),
        equippedStigmaCombos: { "A + B + C + D + E": 1 },
        sourceMeta: { total: 1 },
      },
      [build],
      60000,
      "Shugo Combat Power",
      "GLOBAL"
    );
    expect(saved).toMatchObject({ stored: true, complete: true });
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);

    const done = (await events({ limit: 1 })).events.find((event) => event.type === "done");
    expect(done.sourceMeta).toMatchObject({ source: "Cache", populationComplete: true });
    expect(done.stats.equippedStigmaCombos).toEqual({ "A + B + C + D + E + F": 1 });
    expect(done.builds[0].stigmaSkills).toEqual(stigmaSkills);
    expect(fetch).not.toHaveBeenCalled();
  });
  it("never promotes older-than-seven-day full-build snapshots", async () => {
    await setPrefetchCache(
      db,
      "chanter",
      "combat-power",
      {},
      [sampleBuild],
      1000,
      "Shugo Combat Power",
      "GLOBAL"
    );
    db.sqlite.prepare("UPDATE prefetch_cache SET fetched_at = ?").run(Date.now() - 8 * 86400000);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json(fixture("forbidden"), { status: 403 }))
    );
    await expect(getLeaderboard({ ...config, db }, createBudget())).rejects.toMatchObject({
      name: "AllProvidersFailedError",
    });
  });
  it("rejects malformed CP build snapshots as provider failures", async () => {
    await setPrefetchCache(
      db,
      "chanter",
      "combat-power",
      {},
      [{ ...sampleBuild, leaderboardCombatPower: null }],
      1000,
      "Shugo Combat Power",
      "GLOBAL"
    );
    await expect(
      getLeaderboard({ ...config, db, forceProvider: "Cache" }, createBudget())
    ).rejects.toMatchObject({ name: "ProviderError", source: "Cache" });
  });
});

describe("provider failures and historical populations", () => {
  beforeEach(() =>
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json(fixture("forbidden"), { status: 403 }))
    )
  );
  it.each([false, true])(
    "provider failure uses matching %s stale/fresh full-build cache and emits builds",
    async (stale) => {
      await setPrefetchCache(
        db,
        "chanter",
        "combat-power",
        {},
        [sampleBuild],
        stale ? -1 : 100000,
        "Shugo Combat Power",
        "GLOBAL"
      );
      const result = await events({ limit: 1 });
      const done = result.events.find((event) => event.type === "done");
      expect(done.builds).toHaveLength(1);
      expect(done.sourceMeta.source).toBe("Cache");
      expect(done.sourceMeta.health).toBe(stale ? "stale" : "complete");
      expect(done.stats.leaderboardType).toBe("combat-power");
      expect(canQuickBuild(done.stats, done.builds)).toBe(true);
      // Fresh healthy samples satisfy a matching small request directly. Stale
      // incomplete samples remain a fallback after live discovery fails.
      expect(global.fetch.mock.calls).toHaveLength(stale ? 1 : 0);
      if (stale) expect(global.fetch.mock.calls[0][0]).toContain("/leaderboard/combat-power?");
    }
  );
  async function seedSnapshot(type) {
    await db
      .prepare("INSERT INTO meta_snapshots VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(
        "chanter",
        type,
        17,
        '[{"name":"Recovery","count":17,"avgLv":10,"pct":100}]',
        "[]",
        "[]",
        "[]",
        1234567890000
      )
      .run();
  }
  it("provider exhaustion falls back to CP history only", async () => {
    await seedSnapshot(populationKey("combat-power", "GLOBAL"));
    await seedSnapshot("nightmare");
    const result = await events();
    const done = result.events.find((event) => event.type === "done");
    expect(done.stats).toMatchObject({
      isHistorical: true,
      leaderboardType: "combat-power",
      region: "GLOBAL",
      updatedAt: 1234567890000,
    });
    expect(done.builds).toEqual([]);
    expect(canQuickBuild(done.stats, done.builds)).toBe(false);
  });
  it("never substitutes a Nightmare aggregate for a failed CP request", async () => {
    await seedSnapshot("nightmare");
    const result = await events();
    expect(result.events.some((event) => event.type === "done")).toBe(false);
    expect(result.events.find((event) => event.type === "error").message).toMatch(/unavailable/);
  });
  it("historical Nightmare retains its original metadata and skips all live discovery", async () => {
    await seedSnapshot("nightmare");
    const result = await events({ lbType: "nightmare", region: "all" });
    const done = result.events.find((event) => event.type === "done");
    expect(done).toMatchObject({
      leaderboardType: "nightmare",
      sourceMeta: { basis: "Nightmare", source: "Historical Snapshot" },
    });
    expect(resultLabel(done.leaderboardType, done.stats.isHistorical)).toBe(
      "Historical Nightmare Snapshot"
    );
    expect(global.fetch).not.toHaveBeenCalled();
    expect(db.sqlite.prepare("SELECT leaderboard FROM meta_snapshots").all()).toEqual([
      { leaderboard: "nightmare" },
    ]);
  });
  it("rejects cross-region continuations and all-region CP pooling", async () => {
    expect((await events({ region: "all" })).response.status).toBe(400);
    expect(
      (
        await events({
          continuation: {
            players: players.slice(0, 1),
            sourceMeta: { leaderboardType: "nightmare" },
          },
        })
      ).response.status
    ).toBe(400);
  });
});

describe("official build enrichment, ranking and continuation", () => {
  it.each([
    ["KR", "https://api-search.plaync.com/aion2/search/v2/character"],
    ["TW", "https://tw.ncsoft.com/aion2/api/search/character"],
    ["GLOBAL", "https://api-search.plaync.com/aion2global/search/v2/character"],
  ])(
    "verifies a missing %s character before requesting stale proxy equipment",
    async (region, searchUrl) => {
      const [player] = parseCombatPowerResponse(fixture(region.toLowerCase()), {
        ...config,
        region,
      }).rankings;
      const fetch = vi.fn(async (input) => {
        const url = new URL(input);
        if (
          url.pathname.endsWith("/character/info") ||
          url.pathname.endsWith("/character/equipment")
        )
          return new Response("missing", { status: 404 });
        expect(url.origin + url.pathname).toBe(searchUrl);
        expect(url.searchParams.get("serverId")).toBe(String(player.serverId));
        expect(url.searchParams.get("keyword")).toBe(player.characterName);
        expect(url.searchParams.get("pcId")).toBe("33,34,35,36");
        const race = player.faction === "elyos" ? 1 : 2;
        expect(url.searchParams.get("race")).toBe(String(race));
        if (region === "GLOBAL") {
          expect(url.searchParams.get("region")).toBe(player.subRegion);
          expect(url.searchParams.get("localeInfo")).toBe("en-US");
        }
        // The same name can now belong to a different character.
        const list =
          region === "KR"
            ? []
            : [
                {
                  characterId: "different%3D",
                  serverId: player.serverId,
                  race,
                  pcId: 34,
                  region: player.subRegion,
                },
              ];
        return Response.json({
          list,
          pagination: { page: 1, size: 100, endPage: 1, total: list.length },
        });
      });
      vi.stubGlobal("fetch", fetch);
      let time = 0;
      const transport = createScheduledJSON({
        now: () => time,
        wait: async (ms) => {
          time += ms;
        },
      });
      await expect(
        fetchCharacterBuild(player, db, createBudget(), { requestJSON: transport.json })
      ).rejects.toMatchObject({ code: "PROFILE_NOT_FOUND", retryable: false });
      expect(fetch).toHaveBeenCalledTimes(3);
      expect(transport.metrics.transportFallbacks).toBe(0);
      expect(await getCachedPlayer(db, player.characterId, player.serverId, region)).toBeNull();
    }
  );

  it.each(["present", "too many pages", "wrong server", "wrong class", "malformed", "unavailable"])(
    "retains proxy recovery when the official character search returns %s",
    async (scenario) => {
      const region = "KR";
      const [ranked] = parseCombatPowerResponse(fixture("kr"), { ...config, region }).rankings;
      const player = { ...ranked, characterId: "ranked+id/=" };
      const equipment = fixture("kr-equipment");
      equipment.equipment.equipmentList = equipment.equipment.equipmentList.slice(0, 1);
      const [item] = equipment.equipment.equipmentList;
      const info = fixture("kr-info");
      info.profile.characterId = player.characterId;
      const fetch = vi.fn(async (input) => {
        let url = new URL(input);
        if (url.hostname === "api-search.plaync.com") {
          if (scenario === "unavailable") return new Response("outage", { status: 503 });
          if (scenario === "malformed") return Response.json({});
          const row = {
            characterId: scenario === "present" ? encodeURIComponent(player.characterId) : "other",
            serverId: scenario === "wrong server" ? 2001 : player.serverId,
            race: 2,
            pcId: scenario === "wrong class" ? 25 : 36,
          };
          const tooManyPages = scenario === "too many pages";
          return Response.json({
            list: tooManyPages
              ? Array.from({ length: 100 }, (_, index) => ({
                  ...row,
                  characterId: `other-${index}`,
                }))
              : [row],
            pagination: {
              page: 1,
              size: 100,
              endPage: tooManyPages ? 6 : 1,
              total: tooManyPages ? 501 : 1,
            },
          });
        }
        const proxied = url.pathname === "/api/proxy";
        if (proxied) url = new URL(url.searchParams.get("url"));
        if (url.pathname.endsWith("/character/info"))
          return proxied ? Response.json(info) : new Response("missing", { status: 404 });
        if (url.pathname.endsWith("/character/equipment"))
          return proxied ? Response.json(equipment) : new Response("missing", { status: 404 });
        expect(url.pathname).toBe("/api/character/equipment/item");
        return Response.json({ ...fixture("global-item"), id: item.id, name: item.name });
      });
      vi.stubGlobal("fetch", fetch);
      const result = await fetchCharacterBuild(player, db, createBudget());
      expect(result.warnings).toEqual([]);
      expect(result.build).toMatchObject({ characterId: player.characterId, region });
      expect(
        fetch.mock.calls.filter(([url]) => new URL(url).pathname === "/api/proxy")
      ).toHaveLength(2);
      expect((await loadCachedBuild(db, player)).equipItems).toHaveLength(1);
    }
  );

  it.each(["missing", "present", "unstable"])(
    "checks later search pages before omitting a %s Korean character",
    async (scenario) => {
      const [ranked] = parseCombatPowerResponse(fixture("kr"), {
        ...config,
        region: "KR",
      }).rankings;
      const player = { ...ranked, characterName: "고", characterId: "ranked+id/=" };
      const equipment = fixture("kr-equipment");
      equipment.equipment.equipmentList = equipment.equipment.equipmentList.slice(0, 1);
      const [item] = equipment.equipment.equipmentList;
      const info = fixture("kr-info");
      info.profile.characterId = player.characterId;
      const pages = [];
      const fetch = vi.fn(async (input) => {
        let url = new URL(input);
        if (url.hostname === "api-search.plaync.com") {
          const page = Number(url.searchParams.get("page"));
          pages.push(page);
          const row = { serverId: player.serverId, race: 2, pcId: 36 };
          const list =
            page === 1
              ? Array.from({ length: 100 }, (_, index) => ({
                  ...row,
                  characterId: `other-${index}`,
                }))
              : [
                  {
                    ...row,
                    characterId:
                      scenario === "present" ? encodeURIComponent(player.characterId) : "other-100",
                  },
                ];
          const total = scenario === "unstable" && page === 2 ? 102 : 101;
          return Response.json({ list, pagination: { page, size: 100, total, endPage: 2 } });
        }
        const proxied = url.pathname === "/api/proxy";
        if (proxied) url = new URL(url.searchParams.get("url"));
        if (url.pathname.endsWith("/character/info"))
          return proxied ? Response.json(info) : new Response("missing", { status: 404 });
        if (url.pathname.endsWith("/character/equipment"))
          return proxied ? Response.json(equipment) : new Response("missing", { status: 404 });
        expect(url.pathname).toBe("/api/character/equipment/item");
        return Response.json({ ...fixture("global-item"), id: item.id, name: item.name });
      });
      vi.stubGlobal("fetch", fetch);
      const result = fetchCharacterBuild(player, db, createBudget());
      if (scenario === "missing") {
        await expect(result).rejects.toMatchObject({ code: "PROFILE_NOT_FOUND", retryable: false });
        expect(fetch).toHaveBeenCalledTimes(4);
      } else {
        await expect(result).resolves.toMatchObject({
          warnings: [],
          build: { characterId: player.characterId },
        });
      }
      expect(pages).toEqual([1, 2]);
    }
  );

  it.each(["timeout", "server-error"])(
    "stops unused slots after exhausted %s item recovery and preserves the last good build",
    async (failure) => {
      const equipment = fixture("global-equipment");
      equipment.equipment.equipmentList = equipment.equipment.equipmentList.slice(0, 6);
      const [good, failed] = equipment.equipment.equipmentList;
      const fetchedAt = Date.now() - 7 * 3600000;
      await setCachedPlayer(
        db,
        players[0].characterId,
        players[0].serverId,
        "GLOBAL",
        equip,
        details,
        3353,
        sampleBuild,
        fetchedAt
      );
      let equipmentReads = 0;
      let goodReads = 0;
      const slots = new Set();
      const requestJSON = vi.fn(async (input) => {
        let url = new URL(input);
        if (url.pathname === "/api/proxy") url = new URL(url.searchParams.get("url"));
        if (url.pathname.endsWith("/info")) return fixture("global-info");
        if (url.pathname.endsWith("/equipment")) {
          equipmentReads++;
          return equipment;
        }
        const slot = Number(url.searchParams.get("slotPos"));
        slots.add(slot);
        if (slot === good.slotPos) {
          goodReads++;
          return { ...fixture("global-item"), id: good.id };
        }
        if (slot !== failed.slotPos) throw new Error("Unused item must not be fetched");
        throw Object.assign(
          failure === "timeout" ? new UpstreamTimeoutError(20000) : new Error("HTTP 502"),
          { retryExhausted: true, ...(failure === "server-error" ? { status: 502 } : {}) }
        );
      });
      const result = await fetchCharacterBuild(players[0], db, createBudget(), {
        requestJSON,
        retryItemDetails: true,
        retryEquipmentChanges: true,
        itemConcurrency: 1,
      });
      expect([...slots]).toEqual([good.slotPos, failed.slotPos]);
      expect(goodReads).toBe(1);
      expect(equipmentReads).toBe(1);
      expect(result.warnings).toHaveLength(1);
      expect(result.resumable).toBe(false);
      expect(
        (await getCachedPlayer(db, players[0].characterId, players[0].serverId, "GLOBAL")).fetchedAt
      ).toBe(fetchedAt);
    }
  );
  it.each([false, true])(
    "stops new item work after a confirmed miss and settles the in-flight request (timeout: %s)",
    async (timeout) => {
      const equipment = fixture("global-equipment");
      equipment.equipment.equipmentList = equipment.equipment.equipmentList.slice(0, 6);
      const [missing, inFlight] = equipment.equipment.equipmentList;
      const itemSlots = new Set();
      let equipmentReads = 0;
      const requestJSON = vi.fn(async (input) => {
        let url = new URL(input);
        if (url.pathname === "/api/proxy") url = new URL(url.searchParams.get("url"));
        if (url.pathname.endsWith("/info")) return fixture("global-info");
        if (url.pathname.endsWith("/equipment")) {
          equipmentReads++;
          return equipment;
        }
        const slot = Number(url.searchParams.get("slotPos"));
        itemSlots.add(slot);
        if (slot === missing.slotPos)
          throw Object.assign(new Error("HTTP 404"), { status: 404, retryExhausted: true });
        if (slot !== inFlight.slotPos) throw new Error("Later slots must not be requested");
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (timeout) throw Object.assign(new UpstreamTimeoutError(20000), { retryExhausted: true });
        return { ...fixture("global-item"), id: inFlight.id };
      });
      const result = await fetchCharacterBuild(players[0], db, createBudget(), {
        requestJSON,
        retryItemDetails: true,
        retryEquipmentChanges: true,
        itemConcurrency: 2,
      });
      expect([...itemSlots]).toEqual([missing.slotPos, inFlight.slotPos]);
      expect(equipmentReads).toBe(timeout ? 1 : 2);
      expect(result.itemFailures[0]).toMatchObject({ status: 404 });
      if (timeout) expect(result.itemFailures[1]).toBeInstanceOf(UpstreamTimeoutError);
      else expect(result.warnings).toHaveLength(1);
      expect(
        await getCachedPlayer(db, players[0].characterId, players[0].serverId, "GLOBAL")
      ).toBeNull();
    }
  );
  it.each(["timeout", "server-error", "network", "persistent-timeout"])(
    "retains successful item details during bounded recovery after exhausted %s retries",
    async (failure) => {
      const equipment = fixture("global-equipment");
      const [goodItem] = equipment.equipment.equipmentList;
      const failedItem = equipment.equipment.equipmentList.find((item) => item.id === 210330118);
      expect(failedItem).toBeDefined();
      equipment.equipment.equipmentList = [goodItem, failedItem];
      const fetchedAt = Date.now() - 7 * 3600000;
      await setCachedPlayer(
        db,
        players[0].characterId,
        players[0].serverId,
        "GLOBAL",
        equip,
        details,
        3353,
        sampleBuild,
        fetchedAt
      );
      let equipmentReads = 0,
        infoReads = 0,
        goodReads = 0,
        directFailures = 0,
        proxyFailures = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input) => {
          let url = new URL(input);
          const proxy = url.pathname === "/api/proxy";
          if (proxy) url = new URL(url.searchParams.get("url"));
          if (url.pathname.endsWith("/info")) {
            infoReads++;
            return Response.json(fixture("global-info"));
          }
          if (url.pathname.endsWith("/equipment")) {
            equipmentReads++;
            return Response.json(equipment);
          }
          if (url.searchParams.get("id") === String(goodItem.id)) {
            goodReads++;
            return Response.json({ ...fixture("global-item"), id: goodItem.id });
          }
          if (!proxy) {
            directFailures++;
            return new Response("missing", { status: 404 });
          }
          proxyFailures++;
          if (proxyFailures < 3) return new Response("missing", { status: 404 });
          if (proxyFailures === 3 || failure === "persistent-timeout") {
            if (failure === "server-error") return new Response("unavailable", { status: 503 });
            if (failure === "network") throw new TypeError("fetch failed");
            throw new DOMException("Request aborted", "AbortError");
          }
          return Response.json({ ...fixture("global-item"), id: failedItem.id });
        })
      );
      let time = 0;
      const transport = createScheduledJSON({
        now: () => time,
        wait: async (ms) => {
          time += ms;
        },
      });
      const result = await fetchCharacterBuild(players[0], db, createBudget(), {
        requestJSON: transport.json,
        retryItemDetails: true,
        retryEquipmentChanges: true,
      });
      expect(directFailures).toBe(2);
      expect(proxyFailures).toBe(failure === "persistent-timeout" ? 6 : 4);
      expect(infoReads).toBe(1);
      expect(goodReads).toBe(1);
      const cached = await getCachedPlayer(
        db,
        players[0].characterId,
        players[0].serverId,
        "GLOBAL"
      );
      if (failure === "persistent-timeout") {
        expect(result.warnings).toHaveLength(1);
        expect(result.itemFailures[0]).toBeInstanceOf(UpstreamTimeoutError);
        expect(result.itemFailures[0]).toMatchObject({
          code: "UPSTREAM_TIMEOUT",
          retryExhausted: true,
        });
        expect(equipmentReads).toBe(1);
        expect(cached.fetchedAt).toBe(fetchedAt);
      } else {
        expect(result.warnings).toEqual([]);
        expect(result.build.equipItems).toHaveLength(2);
        expect(equipmentReads).toBe(1);
        expect(cached.fetchedAt).toBeGreaterThan(fetchedAt);
      }
    }
  );
  it.each([401, 429, "PREFETCH_DEADLINE"])(
    "does not restart item recovery after a terminal %s failure",
    async (failure) => {
      let itemReads = 0;
      const requestJSON = vi.fn(async (input) => {
        let url = new URL(input);
        const proxy = url.pathname === "/api/proxy";
        if (proxy) url = new URL(url.searchParams.get("url"));
        if (url.pathname.endsWith("/info")) return fixture("global-info");
        if (url.pathname.endsWith("/equipment")) return equip;
        itemReads++;
        // A timeout on the alternate transport cannot hide an exhausted
        // authentication/rate-limit failure on the official transport.
        if (proxy) throw Object.assign(new UpstreamTimeoutError(20000), { retryExhausted: true });
        throw Object.assign(
          new Error(String(failure)),
          typeof failure === "number"
            ? { status: failure, retryExhausted: true }
            : { code: failure, retryable: false }
        );
      });
      const result = await fetchCharacterBuild(players[0], db, createBudget(), {
        requestJSON,
        retryItemDetails: true,
      });
      expect(itemReads).toBe(typeof failure === "number" ? 2 : 1);
      expect(result.warnings).toHaveLength(1);
      expect(
        await getCachedPlayer(db, players[0].characterId, players[0].serverId, "GLOBAL")
      ).toBeNull();
    }
  );
  it.each(["timeout", "rate-limit", "deadline"])(
    "does not hide an equipment recheck %s behind earlier missing-item errors",
    async (failure) => {
      const fetchedAt = Date.now() - 7 * 3600000;
      await setCachedPlayer(
        db,
        players[0].characterId,
        players[0].serverId,
        "GLOBAL",
        equip,
        details,
        3353,
        sampleBuild,
        fetchedAt
      );
      let equipmentReads = 0;
      const requestJSON = vi.fn(async (input) => {
        let url = new URL(input);
        if (url.pathname === "/api/proxy") url = new URL(url.searchParams.get("url"));
        if (url.pathname.endsWith("/info")) return fixture("global-info");
        if (url.pathname.endsWith("/equipment")) {
          if (++equipmentReads === 1) return equip;
          if (failure === "timeout") throw new UpstreamTimeoutError(20000);
          throw Object.assign(
            new Error(failure),
            failure === "rate-limit"
              ? { status: 429, retryExhausted: true }
              : { code: "PREFETCH_DEADLINE", retryable: false }
          );
        }
        throw Object.assign(new Error("HTTP 404"), { status: 404, retryExhausted: true });
      });
      await expect(
        fetchCharacterBuild(players[0], db, createBudget(), {
          requestJSON,
          retryItemDetails: true,
          retryEquipmentChanges: true,
        })
      ).rejects.toMatchObject(
        failure === "timeout"
          ? { code: "UPSTREAM_TIMEOUT" }
          : failure === "rate-limit"
            ? { status: 429 }
            : { code: "PREFETCH_DEADLINE" }
      );
      expect(
        (await getCachedPlayer(db, players[0].characterId, players[0].serverId, "GLOBAL")).fetchedAt
      ).toBe(fetchedAt);
    }
  );
  it.each(["equipment-ok", "rate-limit"])(
    "settles profile/equipment work and prioritizes hard failures (%s)",
    async (failure) => {
      let finishEquipment;
      const equipmentReady = new Promise((resolve) => {
        finishEquipment = resolve;
      });
      let infoCalls = 0;
      const requestJSON = vi.fn(async (input) => {
        let url = new URL(input);
        if (url.pathname === "/api/proxy") url = new URL(url.searchParams.get("url"));
        if (url.pathname.endsWith("/info")) {
          infoCalls++;
          const info = fixture("global-info");
          info.profile.characterId = "wrong-character";
          return info;
        }
        await equipmentReady;
        if (failure === "rate-limit")
          throw Object.assign(new Error("HTTP 429"), { status: 429, retryExhausted: true });
        return fixture("global-equipment");
      });
      let settled = false;
      const result = fetchCharacterBuild(players[0], db, createBudget(), { requestJSON }).then(
        (build) => {
          settled = true;
          return { build };
        },
        (error) => {
          settled = true;
          return { error };
        }
      );
      try {
        await vi.waitFor(() => expect(infoCalls).toBe(2));
        expect(settled).toBe(false);
      } finally {
        finishEquipment();
      }
      const { error } = await result;
      expect(error).toMatchObject(
        failure === "rate-limit" ? { status: 429 } : { code: "PROFILE_IDENTITY_MISMATCH" }
      );
      expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM player_cache").get().n).toBe(0);
      expect(requestJSON).toHaveBeenCalledTimes(failure === "rate-limit" ? 4 : 3);
    }
  );
  it("recovers a rate-limited item without refetching the profile or successful items", async () => {
    const equipment = fixture("global-equipment");
    equipment.equipment.equipmentList = equipment.equipment.equipmentList.slice(0, 2);
    const counts = new Map();
    const request = vi.fn(async (input) => {
      let url = new URL(input);
      if (url.pathname === "/api/proxy") url = new URL(url.searchParams.get("url"));
      counts.set(url.pathname, (counts.get(url.pathname) || 0) + 1);
      if (url.pathname.endsWith("/character/info")) return Response.json(fixture("global-info"));
      if (url.pathname.endsWith("/character/equipment")) return Response.json(equipment);
      const id = url.searchParams.get("id");
      counts.set(id, (counts.get(id) || 0) + 1);
      if (id === String(equipment.equipment.equipmentList[0].id) && counts.get(id) === 1)
        return new Response("limited", { status: 429, headers: { "Retry-After": "45" } });
      if (id === String(equipment.equipment.equipmentList[0].id) && counts.get(id) === 2)
        return new Response("temporarily unavailable", { status: 404 });
      const item = equipment.equipment.equipmentList.find((item) => String(item.id) === id);
      return Response.json({ ...fixture("global-item"), id: item.id, name: item.name });
    });
    vi.stubGlobal("fetch", request);
    let time = 0;
    const transport = createScheduledJSON({
      now: () => time,
      wait: async (ms) => {
        time += ms;
      },
    });
    const result = await fetchCharacterBuild(players[0], db, createBudget(), {
      requestJSON: transport.json,
      retryItemDetails: true,
      retryEquipmentChanges: true,
    });
    expect(result.warnings).toEqual([]);
    expect(result.build.equipItems).toHaveLength(2);
    expect(counts.get("/api/character/equipment")).toBe(1);
    expect(counts.get("/api/character/info")).toBe(1);
    expect(counts.get(String(equipment.equipment.equipmentList[0].id))).toBe(3);
    expect(counts.get(String(equipment.equipment.equipmentList[1].id))).toBe(1);
    expect(transport.metrics.rateLimits).toBe(1);
    expect(transport.metrics.transportFallbacks).toBe(1);
    expect((await loadCachedBuild(db, players[0])).equipItems).toHaveLength(2);
  });
  it.each([2, 4])(
    "enriches a full build through immediate fallbacks with %i item workers",
    async (itemConcurrency) => {
      const equipment = fixture("global-equipment");
      const direct = new Map();
      const proxy = new Map();
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input) => {
          let url = new URL(input);
          const proxied = url.pathname === "/api/proxy";
          if (proxied) url = new URL(url.searchParams.get("url"));
          if (url.pathname.endsWith("/character/info"))
            return Response.json(fixture("global-info"));
          if (url.pathname.endsWith("/character/equipment")) return Response.json(equipment);
          const id = url.searchParams.get("id");
          const counts = proxied ? proxy : direct;
          const key = `${id}:${url.searchParams.get("slotPos")}`;
          counts.set(key, (counts.get(key) || 0) + 1);
          if (!proxied) return new Response("unavailable", { status: 404 });
          const item = equipment.equipment.equipmentList.find((entry) => String(entry.id) === id);
          return Response.json({ ...fixture("global-item"), id: item.id, name: item.name });
        })
      );
      let time = 0;
      const waits = [];
      const transport = createScheduledJSON({
        now: () => time,
        wait: async (ms) => {
          waits.push(ms);
          time += ms;
        },
      });
      const result = await fetchCharacterBuild(players[0], db, createBudget(), {
        requestJSON: transport.json,
        retryItemDetails: true,
        retryEquipmentChanges: true,
        itemConcurrency,
      });
      expect(result.warnings).toEqual([]);
      expect(result.build).toMatchObject({
        characterId: players[0].characterId,
        serverId: players[0].serverId,
        region: "GLOBAL",
      });
      expect(result.build.equipItems).toHaveLength(25);
      expect(result.build.activeSkills).toHaveLength(12);
      expect(result.build.stigmaSkills).toHaveLength(13);
      expect(direct.size).toBe(25);
      expect([...direct.values(), ...proxy.values()]).toEqual(Array(50).fill(1));
      expect(transport.metrics).toEqual({ retries: 0, rateLimits: 0, transportFallbacks: 25 });
      expect(waits.every((ms) => ms <= 500)).toBe(true);
      expect((await loadCachedBuild(db, players[0])).equipItems).toHaveLength(25);
    }
  );
  it("renews a scheduled continuation lease without discovery, enrichment or cache publication", async () => {
    await setPrefetchCache(
      db,
      "chanter",
      "combat-power",
      { sourceMeta: { total: 1 } },
      [sampleBuild],
      -1,
      "Shugo Combat Power",
      "GLOBAL"
    );
    const before = await getPrefetchCache(db, "chanter", "combat-power", true, "GLOBAL");
    const upstream = vi.fn(async () => Response.json(fixture("global")));
    vi.stubGlobal("fetch", upstream);
    getRequestContext.mockReturnValue({
      env: { DB: db, ADMIN_SECRET: "heartbeat-test", LEADERBOARD_SOURCE_MODE: "combat-power" },
    });
    const base = {
      cls: "chanter",
      leaderboard: "combat-power",
      region: "GLOBAL",
      execution: "runner",
    };
    const post = (body) =>
      prefetchPOST(
        new Request("http://localhost/api/prefetch/run", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: "Bearer heartbeat-test" },
          body: JSON.stringify(body),
        })
      );
    const prepared = await (await post(base)).json();
    const lease = (await getPrefetchCache(db, "chanter", "combat-power", true, "GLOBAL")).data
      .refresh;
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 120000);
    try {
      const response = await post({
        ...base,
        continuation: prepared.continuation,
        heartbeat: true,
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        heartbeat: true,
        complete: false,
        playerCount: 0,
      });
      const retained = await getPrefetchCache(db, "chanter", "combat-power", true, "GLOBAL");
      expect(retained.builds).toEqual(before.builds);
      expect(retained.fetchedAt).toBe(before.fetchedAt);
      expect(retained.expiresAt).toBe(before.expiresAt);
      expect(retained.data.refresh.leaseExpiresAt).toBeGreaterThan(lease.leaseExpiresAt);
      expect(upstream).toHaveBeenCalledOnce();
      expect(
        (
          await post({
            ...base,
            continuation: { ...prepared.continuation, refreshToken: "wrong-owner" },
            heartbeat: true,
          })
        ).status
      ).toBe(202);
      expect((await post({ ...base, heartbeat: true })).status).toBe(400);
    } finally {
      clock.mockRestore();
    }
  });
  it.each(["item-level", "combat-power", "equipment"])(
    "recovers an invalid direct %s response through the validated proxy",
    async (failure) => {
      const upstream = mockOfficialPipeline();
      const fetch = vi.fn(async (input, options) => {
        const url = new URL(input);
        if (url.pathname === "/api/proxy") return upstream(url.searchParams.get("url"), options);
        const data = await (await upstream(input, options)).json();
        if (url.pathname.endsWith("/character/info")) {
          if (failure === "item-level")
            for (const stat of data.stat.statList) if (stat.type === "ItemLevel") stat.value = 0;
          if (failure === "combat-power") data.profile.combatPower = null;
        }
        if (failure === "equipment" && url.pathname.endsWith("/character/equipment"))
          data.equipment.equipmentList = [];
        return Response.json(data);
      });
      vi.stubGlobal("fetch", fetch);
      const result = await fetchCharacterBuild(players[0], db, createBudget());
      expect(result.warnings).toEqual([]);
      expect(result.build.gearScore).toBe(3353);
      expect(result.build.combatPower).toBe(222360);
      expect(result.build.equipItems).toHaveLength(1);
      expect(
        fetch.mock.calls.filter(([url]) => new URL(url).pathname === "/api/proxy")
      ).toHaveLength(1);
      expect(
        fetch.mock.calls.filter(([url]) =>
          new URL(url).pathname.endsWith("/character/equipment/item")
        )
      ).toHaveLength(1);
      expect((await loadCachedBuild(db, players[0])).gearScore).toBe(3353);
    }
  );
  it("rejects mismatched profile IDs on both transports without caching a build", async () => {
    const upstream = mockOfficialPipeline();
    const fetch = vi.fn(async (input, options) => {
      let url = new URL(input);
      if (url.pathname === "/api/proxy") url = new URL(url.searchParams.get("url"));
      const data = await (await upstream(url.toString(), options)).json();
      if (url.pathname.endsWith("/character/info")) data.profile.characterId = "wrong-character";
      return Response.json(data);
    });
    vi.stubGlobal("fetch", fetch);
    await expect(fetchCharacterBuild(players[0], db, createBudget())).rejects.toThrow(
      "Official profile identifiers do not match discovery."
    );
    expect(fetch.mock.calls.filter(([url]) => new URL(url).pathname === "/api/proxy")).toHaveLength(
      1
    );
    expect(
      await getCachedPlayer(db, players[0].characterId, players[0].serverId, "GLOBAL")
    ).toBeNull();
  });
  it("preserves the last cached build when both profile transports have unavailable stats", async () => {
    const fetchedAt = Date.now() - 7 * 3600000;
    await setCachedPlayer(
      db,
      players[0].characterId,
      players[0].serverId,
      "GLOBAL",
      equip,
      details,
      3353,
      sampleBuild,
      fetchedAt
    );
    const upstream = mockOfficialPipeline();
    const fetch = vi.fn(async (input, options) => {
      let url = new URL(input);
      if (url.pathname === "/api/proxy") url = new URL(url.searchParams.get("url"));
      const data = await (await upstream(url.toString(), options)).json();
      if (url.pathname.endsWith("/character/info"))
        for (const stat of data.stat.statList) if (stat.type === "ItemLevel") stat.value = 0;
      return Response.json(data);
    });
    vi.stubGlobal("fetch", fetch);
    await expect(fetchCharacterBuild(players[0], db, createBudget())).rejects.toThrow(
      "Official character stats are unavailable."
    );
    expect(fetch.mock.calls.filter(([url]) => new URL(url).pathname === "/api/proxy")).toHaveLength(
      1
    );
    const retained = await getCachedPlayer(
      db,
      players[0].characterId,
      players[0].serverId,
      "GLOBAL"
    );
    expect(retained.fetchedAt).toBe(fetchedAt);
    expect(retained.itemLevel).toBe(3353);
  });
  it.each(["proxy", "retry"])(
    "recovers a bad item response via %s without refetching successful items",
    async (recovery) => {
      const equipment = fixture("global-equipment");
      equipment.equipment.equipmentList = equipment.equipment.equipmentList.slice(0, 2);
      const counts = new Map();
      const upstream = vi.fn(async (input) => {
        let url = new URL(input);
        if (url.pathname === "/api/proxy") url = new URL(url.searchParams.get("url"));
        if (url.pathname.endsWith("/character/info")) return Response.json(fixture("global-info"));
        if (url.pathname.endsWith("/character/equipment")) return Response.json(equipment);
        const id = url.searchParams.get("id");
        counts.set(id, (counts.get(id) || 0) + 1);
        if (
          id === String(equipment.equipment.equipmentList[0].id) &&
          counts.get(id) <= (recovery === "proxy" ? 1 : 2)
        )
          return Response.json({});
        const item = equipment.equipment.equipmentList.find((item) => String(item.id) === id);
        return Response.json({ ...fixture("global-item"), id: item.id, name: item.name });
      });
      vi.stubGlobal("fetch", upstream);
      const result = await fetchCharacterBuild(players[0], db, createBudget(), {
        retryItemDetails: true,
      });
      expect(result.warnings).toEqual([]);
      expect(result.build.equipItems).toHaveLength(2);
      expect(counts.get(String(equipment.equipment.equipmentList[0].id))).toBe(
        recovery === "proxy" ? 2 : 3
      );
      expect(counts.get(String(equipment.equipment.equipmentList[1].id))).toBe(1);
      expect(
        upstream.mock.calls.filter(([url]) => String(url).includes("/character/equipment?"))
      ).toHaveLength(1);
      expect((await loadCachedBuild(db, players[0])).equipItems).toHaveLength(2);
    }
  );
  it.each([true, false])(
    "rebuilds changed equipment once without mixing snapshots (replacement complete: %s)",
    async (complete) => {
      const fetchedAt = Date.now() - 7 * 3600000;
      await setCachedPlayer(
        db,
        players[0].characterId,
        players[0].serverId,
        "GLOBAL",
        equip,
        details,
        3353,
        sampleBuild,
        fetchedAt
      );
      let equipmentReads = 0;
      let infoReads = 0;
      const oldItem = {
        id: 810150001,
        name: "Chalice of Vigor",
        grade: "Rare",
        slotPos: 41,
        slotPosName: "Arcana1",
        enchantLevel: 1,
        exceedLevel: 0,
      };
      const currentItem = { ...oldItem, id: 810140001, grade: "Legend" };
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input) => {
          let url = new URL(input);
          if (url.pathname === "/api/proxy") url = new URL(url.searchParams.get("url"));
          if (url.pathname.endsWith("/character/equipment")) {
            const data = structuredClone(equip);
            data.equipment.equipmentList = [++equipmentReads === 1 ? oldItem : currentItem];
            if (equipmentReads > 1)
              for (const skill of data.skill.skillList) skill.name = `Current ${skill.name}`;
            return Response.json(data);
          }
          if (url.pathname.endsWith("/character/info")) {
            const data = fixture("global-info");
            if (++infoReads > 1) {
              data.profile.combatPower = 250000;
              for (const stat of data.stat.statList)
                if (stat.type === "ItemLevel") stat.value = 3500;
            }
            return Response.json(data);
          }
          if (complete && url.searchParams.get("id") === String(currentItem.id))
            return Response.json({
              ...currentItem,
              categoryName: "Chalice",
              mainStats: [{ id: "Time", name: "Time [Siel]", value: "16", extra: "1" }],
            });
          return Response.json({});
        })
      );
      const result = await fetchCharacterBuild(players[0], db, createBudget(), {
        retryItemDetails: true,
        retryEquipmentChanges: true,
      });
      expect(result.equipmentRefreshed).toBe(true);
      expect(equipmentReads).toBe(3);
      expect(infoReads).toBe(2);
      expect(result.build.combatPower).toBe(250000);
      expect(result.build.gearScore).toBe(3500);
      expect(result.build.leaderboardCombatPower).toBe(players[0].combatPower);
      expect(result.build.rank).toBe(players[0].rank);
      expect(result.build.activeSkills.every((skill) => skill.name.startsWith("Current "))).toBe(
        true
      );
      expect(result.build.equipItems[0].grade).toBe("Legend");
      const cached = await getCachedPlayer(
        db,
        players[0].characterId,
        players[0].serverId,
        "GLOBAL"
      );
      if (complete) {
        expect(result.warnings).toEqual([]);
        expect(cached.equipDetails[0].id).toBe(currentItem.id);
        expect(cached.fetchedAt).toBeGreaterThan(fetchedAt);
      } else {
        expect(result.warnings).toHaveLength(1);
        expect(cached.fetchedAt).toBe(fetchedAt);
      }
    }
  );
  it("reports an unresolved item and preserves the existing player cache", async () => {
    const fetchedAt = Date.now() - 7 * 3600000;
    await setCachedPlayer(
      db,
      players[0].characterId,
      players[0].serverId,
      "GLOBAL",
      equip,
      details,
      3353,
      sampleBuild,
      fetchedAt
    );
    const fetch = mockOfficialPipeline();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input, options) => {
        if (String(input).includes("equipment/item") || String(input).includes("equipment%2Fitem"))
          return Response.json({});
        return fetch(input, options);
      })
    );
    const result = await fetchCharacterBuild(players[0], db, createBudget(), {
      retryItemDetails: true,
      retryEquipmentChanges: true,
    });
    expect(result.warnings[0]).toContain(
      `id ${equip.equipment.equipmentList[0].id}, slot ${equip.equipment.equipmentList[0].slotPos}`
    );
    expect(result.warnings[0]).toContain("Malformed official item details");
    expect(result.equipmentRefreshed).toBeUndefined();
    expect(
      fetch.mock.calls.filter(([url]) => new URL(url).pathname.endsWith("/character/equipment"))
    ).toHaveLength(2);
    expect((await getCachedPlayers(db, [players[0]])).get(characterKey(players[0])).fetchedAt).toBe(
      fetchedAt
    );
  });
  it("recovers from Shugo timeouts at startup, during enrichment and on the next page", async () => {
    vi.useFakeTimers();
    const outageMs = 6 * 60000;
    const record = fixture("global");
    const upstream = mockOfficialPipeline();
    const discoveryStarts = [[], []];
    const proxyStarts = [];
    const aborted = (signal) =>
      new Promise((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), { once: true })
      );
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input, options) => {
        let url = new URL(input);
        if (url.pathname === "/api/leaderboard/combat-power") {
          const page = Number(url.searchParams.get("page"));
          const starts = discoveryStarts[page - 1];
          starts.push(Date.now());
          if (Date.now() - starts[0] >= outageMs)
            return Response.json({
              ...record,
              page,
              limit: 1,
              entries: [record.entries[page - 1]],
              total: 2,
              totalPages: 2,
              hasMore: page === 1,
            });
          // The last ordinary attempt gets headers but times out reading JSON.
          if (starts.length === 3)
            return {
              ok: true,
              headers: new Headers({ "Content-Type": "application/json" }),
              json: () => aborted(options.signal),
            };
          return aborted(options.signal);
        }
        const proxy = url.pathname === "/api/proxy";
        if (proxy) url = new URL(url.searchParams.get("url"));
        if (
          url.pathname.endsWith("/character/info") &&
          url.searchParams.get("characterId") === record.entries[0].characterId
        ) {
          if (!proxy) return new Response("Missing", { status: 404 });
          proxyStarts.push(Date.now());
          if (Date.now() - proxyStarts[0] < outageMs) return aborted(options.signal);
        }
        return upstream(url.toString(), options);
      })
    );
    await setPrefetchCache(
      db,
      "chanter",
      "combat-power",
      { sourceMeta: { total: 1 } },
      [sampleBuild],
      -1,
      "Shugo Combat Power",
      "GLOBAL"
    );
    const before = await getPrefetchCache(db, "chanter", "combat-power", true, "GLOBAL");
    getRequestContext.mockReturnValue({
      env: { DB: db, ADMIN_SECRET: "runner-test", LEADERBOARD_SOURCE_MODE: "combat-power" },
    });
    const tokens = [];
    const heartbeats = [];
    const pagingRequests = [];
    const recovery = runCombatPowerPrefetch({
      apiUrl: "http://localhost",
      secret: "runner-test",
      cls: "chanter",
      region: "GLOBAL",
      request: (url, init) => {
        const body = JSON.parse(init.body);
        if (body.runToken) tokens.push(body.runToken);
        if (body.heartbeat) heartbeats.push(body.continuation.refreshToken);
        if (
          !body.heartbeat &&
          body.continuation?.sourceMeta.hasMore &&
          !body.continuation.players.length
        )
          pagingRequests.push(init.body);
        return prefetchPOST(new Request(url, init));
      },
      log: () => {},
    });
    const completed = expect(recovery).resolves.toMatchObject({
      complete: true,
      buildCount: 2,
      enrichedCount: 2,
      unavailableCount: 0,
    });
    await vi.advanceTimersByTimeAsync(360000);
    const retained = await getPrefetchCache(db, "chanter", "combat-power", true, "GLOBAL");
    expect(retained.builds).toEqual(before.builds);
    expect(retained.fetchedAt).toBe(before.fetchedAt);
    expect(retained.data.refresh.error).toContain("timed out after 15000ms");
    await vi.advanceTimersByTimeAsync(500000);
    const stalledOnPageTwo = await getPrefetchCache(db, "chanter", "combat-power", true, "GLOBAL");
    expect(stalledOnPageTwo.builds).toEqual(before.builds);
    expect(stalledOnPageTwo.fetchedAt).toBe(before.fetchedAt);
    expect(stalledOnPageTwo.data.refresh).toMatchObject({
      buildCount: 1,
      error: expect.stringContaining("Combat Power page 2 failed"),
    });
    await vi.advanceTimersByTimeAsync(400000);
    await completed;
    for (const starts of discoveryStarts)
      expect(starts.map((time) => time - starts[0])).toEqual([0, 45000, 120000, 375000]);
    expect(tokens).toEqual(Array(4).fill(tokens[0]));
    expect(pagingRequests).toEqual(Array(4).fill(pagingRequests[0]));
    expect(proxyStarts).toHaveLength(4);
    expect(proxyStarts[3] - proxyStarts[0]).toBeGreaterThanOrEqual(outageMs);
    expect(heartbeats.length).toBeGreaterThan(1);
    expect(heartbeats.every((token) => token === tokens[0])).toBe(true);
    expect(upstream.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
      "/api/character/equipment",
      "/api/character/info",
      "/api/character/equipment/item",
      "/api/character/equipment",
      "/api/character/info",
      "/api/character/equipment/item",
    ]);
    const published = await getPrefetchCache(db, "chanter", "combat-power", false, "GLOBAL");
    expect(published.data.population).toMatchObject({ complete: true, preparedBy: "scheduled" });
    expect(published.fetchedAt).toBeGreaterThan(before.fetchedAt);
  });
  it.each([
    "complete",
    "duplicate",
    "unavailable",
    "mixed-cache",
    "publication-retry",
    "legacy-runner",
  ])(
    "runner prefetch uploads 100 complete unique builds and reuses the population (%s)",
    async (scenario) => {
      const duplicate = scenario === "duplicate";
      const unavailable = scenario === "unavailable";
      // Reproduce the late KR Ranger failure: 99 complete builds, 25 earlier
      // misses, then one more missing profile before the final complete build.
      const omittedRanks = new Set(
        unavailable ? [...Array.from({ length: 25 }, (_, index) => (index + 1) * 4), 125] : []
      );
      const cachedCount = scenario === "mixed-cache" ? 5 : 0;
      const discovery = fixture("global");
      discovery.entries = Array.from({ length: 100 + omittedRanks.size }, (_, index) => ({
        ...discovery.entries[0],
        characterId: `runner-${index}`,
        rank: index + 1,
        combatPower: 300000 - index,
        profileImg: discovery.entries[0].profileImg.replace(
          "charKey=1000",
          `charKey=${1000 + index}`
        ),
      }));
      if (duplicate) {
        discovery.entries.splice(1, 0, { ...discovery.entries[0], characterId: "runner-`0" });
        discovery.entries.forEach((entry, index) => (entry.rank = index + 1));
      }
      const entries = discovery.entries;
      Object.assign(discovery, {
        total: entries.length,
        limit: 100,
        totalPages: duplicate || unavailable ? 2 : 1,
        hasMore: duplicate || unavailable,
      });
      const upstream = vi.fn(async (url) => {
        expect(url).toContain("/api/leaderboard/combat-power?");
        const page = Number(new URL(url).searchParams.get("page"));
        return Response.json({
          ...discovery,
          page,
          hasMore: page === 1 && (duplicate || unavailable),
          entries: entries.slice((page - 1) * 100, page * 100),
        });
      });
      vi.stubGlobal("fetch", upstream);
      getRequestContext.mockReturnValue({
        env: { DB: db, ADMIN_SECRET: "runner-test", LEADERBOARD_SOURCE_MODE: "combat-power" },
      });
      const fetchedAt = Date.now() - 60000;
      for (const player of cachedCount
        ? parseCombatPowerResponse(discovery, config).rankings.slice(0, cachedCount)
        : [])
        await setCachedPlayer(
          db,
          player.characterId,
          player.serverId,
          player.region,
          {
            _daevaBuildVersion: 1,
            _daevaBuild: {
              ...sampleBuild,
              ...buildPlayerMetadata(player),
              buildFetchedAt: fetchedAt,
            },
          },
          [],
          sampleBuild.gearScore,
          null,
          fetchedAt
        );
      const enrich = vi.fn(async (player) => {
        if (omittedRanks.has(player.rank))
          return {
            warnings: ["Item detail returned HTTP 404 from both transports"],
            itemFailures: [{ status: 404, officialFailure: { status: 404 } }],
          };
        return {
          build: { ...sampleBuild, ...buildPlayerMetadata(player), buildFetchedAt: fetchedAt },
          warnings: [],
        };
      });
      const publicationRequests = [];
      const startTokens = [];
      const playerReplies = [];
      let lostUpload = false;
      const wait = vi.fn(async () => {});
      const options = {
        apiUrl: "http://localhost",
        secret: "runner-test",
        cls: "chanter",
        region: "GLOBAL",
        request: async (url, init) => {
          const body = JSON.parse(init.body);
          if (scenario === "legacy-runner") {
            delete body.uploadOnly;
            delete body.runToken;
            init = { ...init, body: JSON.stringify(body) };
          }
          if (scenario === "publication-retry" && body.continuation?.phase === "publish") {
            publicationRequests.push(init.body);
            if (publicationRequests.length < 3)
              return new Response("Service Unavailable", { status: 503 });
          }
          const response = await prefetchPOST(new Request(url, init));
          if (scenario === "complete" && body.runToken) {
            startTokens.push(body.runToken);
            if (startTokens.length === 1)
              return new Response((await response.text()).slice(0, 100));
          }
          if (body.playerStep) {
            expect(body.continuation).toBeUndefined();
            const reply = await response.clone().text();
            playerReplies.push(Buffer.byteLength(reply));
            expect(JSON.parse(reply).continuation).toBeUndefined();
            if (scenario === "complete" && body.enrichedBuild && !lostUpload) {
              lostUpload = true;
              await response.body.cancel();
              return new Response("Worker exceeded resource limits", { status: 503 });
            }
          }
          return response;
        },
        enrich,
        wait,
        log: () => {},
      };
      expect(await runCombatPowerPrefetch(options)).toMatchObject({
        complete: true,
        buildCount: 100,
        enrichedCount: 100 - cachedCount,
        requests: scenario === "legacy-runner" ? 102 : cachedCount ? 196 : 201 + omittedRanks.size,
        unavailableCount: omittedRanks.size,
      });
      expect(enrich).toHaveBeenCalledTimes(100 + omittedRanks.size - cachedCount);
      if (scenario === "complete") {
        expect(startTokens).toHaveLength(2);
        expect(startTokens[1]).toBe(startTokens[0]);
        expect(lostUpload).toBe(true);
        expect(wait.mock.calls.map(([ms]) => ms)).toEqual([30000, 30000]);
        expect(playerReplies).toHaveLength(200);
        expect(Math.max(...playerReplies)).toBeLessThan(256);
      }
      if (scenario === "legacy-runner") expect(playerReplies).toHaveLength(0);
      if (scenario === "publication-retry") {
        expect(publicationRequests).toEqual(Array(3).fill(publicationRequests[0]));
        expect(wait.mock.calls.map(([ms]) => ms)).toEqual([30000, 60000]);
        expect(upstream).toHaveBeenCalledOnce();
      }
      const cached = await getPrefetchCache(db, "chanter", "combat-power", false, "GLOBAL");
      expect(cached.data.population).toMatchObject({
        complete: true,
        buildCount: 100,
        preparedBy: "scheduled",
      });
      expect(cached.builds[0].buildFetchedAt).toBe(fetchedAt);
      expect(cached.builds.map((build) => build.rank)).toEqual(
        entries
          .filter((entry) => !omittedRanks.has(entry.rank) && entry.characterId !== "runner-`0")
          .map((entry) => entry.rank)
      );
      expect(cached.data.sourceMeta.discoveryDuplicatesIgnored).toBe(duplicate ? 1 : 0);
      expect((await getAllPrefetchEntries(db))[0].discoveryDuplicatesIgnored).toBe(
        duplicate ? 1 : 0
      );
      expect(canQuickBuild(cached.data, cached.builds)).toBe(true);
      if (unavailable) {
        expect(cached.data.sourceMeta.unavailablePlayers.map((player) => player.rank)).toEqual([
          ...omittedRanks,
        ]);
        expect(cached.data.sourceMeta.unavailablePlayers.at(-1)).toMatchObject({
          rank: 125,
          code: "ITEM_UNAVAILABLE",
          preparedBuildCount: 99,
        });
        expect(sourceHealthText(cached.data.sourceMeta)).toContain(
          "26 unavailable profiles omitted"
        );
        expect((await getAllPrefetchEntries(db))[0].unavailableCount).toBe(26);
        expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM player_cache").get().n).toBe(100);
      }
      enrich.mockClear();
      expect(await runCombatPowerPrefetch(options)).toMatchObject({
        complete: true,
        buildCount: 100,
        enrichedCount: 0,
        requests: 1,
      });
      expect(enrich).not.toHaveBeenCalled();
      const result = await events({ limit: 100 });
      expect(result.events.find((event) => event.type === "done")).toMatchObject({
        count: 100,
        sourceMeta: { source: "Cache" },
      });
      expect(upstream).toHaveBeenCalledTimes(
        duplicate || unavailable || scenario === "complete" ? 2 : 1
      );
    }
  );
  it.each(["outage", "rate-limit", "deadline"])(
    "preserves the last full dataset instead of backfilling through a %s",
    async (failure) => {
      await setPrefetchCache(
        db,
        "chanter",
        "combat-power",
        { sourceMeta: { total: 1 } },
        [sampleBuild],
        -1,
        "Shugo Combat Power",
        "GLOBAL"
      );
      const before = await getPrefetchCache(db, "chanter", "combat-power", true, "GLOBAL");
      const discovery = fixture("global");
      discovery.entries = Array.from({ length: 100 }, (_, index) => ({
        ...discovery.entries[0],
        characterId: `unavailable-${index}`,
        rank: index + 1,
      }));
      Object.assign(discovery, { total: 100, totalPages: 1, hasMore: false, limit: 100 });
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => Response.json(discovery))
      );
      getRequestContext.mockReturnValue({
        env: {
          DB: db,
          ADMIN_SECRET: "runner-test",
          LEADERBOARD_SOURCE_MODE: "combat-power",
        },
      });
      const enrich = vi.fn(async () => {
        const error = new Error(
          failure === "outage"
            ? "Official profile unavailable"
            : failure === "deadline"
              ? "Scheduled upstream time limit reached"
              : "HTTP 429"
        );
        Object.assign(
          error,
          failure === "outage"
            ? { code: "PROFILE_UNAVAILABLE", retryExhausted: true }
            : failure === "deadline"
              ? { code: "PREFETCH_DEADLINE", retryable: false }
              : { status: 429, retryExhausted: true }
        );
        throw error;
      });
      await expect(
        runCombatPowerPrefetch({
          apiUrl: "http://localhost",
          secret: "runner-test",
          cls: "chanter",
          region: "GLOBAL",
          request: (url, init) => prefetchPOST(new Request(url, init)),
          enrich,
          wait: async () => {},
          log: () => {},
        })
      ).rejects.toThrow(
        failure === "outage"
          ? "Too many unavailable"
          : failure === "deadline"
            ? "time limit reached"
            : "HTTP 429"
      );
      expect(enrich).toHaveBeenCalledTimes(failure === "outage" ? 6 : 1);
      const after = await getPrefetchCache(db, "chanter", "combat-power", true, "GLOBAL");
      expect(after.builds).toEqual(before.builds);
      expect(after.fetchedAt).toBe(before.fetchedAt);
      expect(after.expiresAt).toBe(before.expiresAt);
      expect(after.data.refresh).toMatchObject({ status: "failed", leaseExpiresAt: 0 });
    }
  );
  it.each(["legacy", "player-step"])("isolates the %s upload", async (protocol) => {
    const allPlayers = Array.from({ length: 100 }, (_, index) => ({
      ...players[0],
      characterId: `bounded-upload-${index}`,
      rank: index + 1,
      combatPower: 300000 - index,
    }));
    const fullConfig = { ...config, limit: 100 };
    const sourceMeta = {
      source: "Shugo Combat Power",
      leaderboardType: "combat-power",
      region: "GLOBAL",
      total: 100,
      hasMore: false,
    };
    const priorBuilds = allPlayers.map((player) => ({
      ...sampleBuild,
      ...buildPlayerMetadata(player),
    }));
    await setPrefetchCache(
      db,
      "chanter",
      "combat-power",
      { sourceMeta },
      priorBuilds,
      -1,
      "Shugo Combat Power",
      "GLOBAL"
    );
    const before = await getPrefetchCache(db, "chanter", "combat-power", true, "GLOBAL");
    const fetchedAt = Date.now() - 60000;
    // These five raw caches require normalization. The upload must do none;
    // each subsequent preparation invocation may normalize only one.
    for (const player of allPlayers.slice(70, 75))
      await setCachedPlayer(
        db,
        player.characterId,
        player.serverId,
        player.region,
        equip,
        details,
        3353,
        null,
        fetchedAt
      );
    const lease = await claimRefresh(db, fullConfig, null, "scheduled");
    const continuation = {
      identity: analysisIdentity(fullConfig),
      sourceMeta,
      players: allPlayers.slice(69),
      processedPlayers: allPlayers.slice(0, 69),
      processedCount: 69,
      refreshToken: lease.token,
    };
    const build = { ...priorBuilds[69], buildFetchedAt: fetchedAt };
    getRequestContext.mockReturnValue({
      env: { DB: db, ADMIN_SECRET: "runner-test", LEADERBOARD_SOURCE_MODE: "combat-power" },
    });
    const upstream = vi.fn(async () => {
      throw new Error("No upstream work belongs in an upload checkpoint");
    });
    vi.stubGlobal("fetch", upstream);
    const sql = vi.spyOn(db, "prepare");
    const post = (body) =>
      prefetchPOST(
        new Request("http://test/api/prefetch/run", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: "Bearer runner-test" },
          body: JSON.stringify({
            cls: "chanter",
            leaderboard: "combat-power",
            region: "GLOBAL",
            execution: "runner",
            ...body,
          }),
        })
      );
    const step = { player: allPlayers[69], processedCount: 69, refreshToken: lease.token };
    const upload =
      protocol === "player-step"
        ? { playerStep: step, enrichedBuild: build }
        : { continuation, enrichedBuild: build, uploadOnly: true };
    if (protocol === "player-step") {
      expect(
        (await post({ ...upload, playerStep: { ...step, refreshToken: crypto.randomUUID() } }))
          .status
      ).toBe(409);
      expect(
        (
          await post({
            ...upload,
            playerStep: { ...step, player: { ...step.player, region: "TW" } },
          })
        ).status
      ).toBe(400);
      expect(await getCachedPlayer(db, build.characterId, build.serverId, "GLOBAL")).toBeNull();
      sql.mockClear();
    }
    const first = await (await post(upload)).json();
    const replay = await (await post(upload)).json();
    expect(first).toMatchObject({
      success: true,
      complete: false,
      playerCount: 70,
      errorCount: 0,
    });
    expect(first.enrichPlayer).toBeUndefined();
    expect(replay.continuation).toEqual(first.continuation);
    if (protocol === "player-step") {
      expect(first.playerPrepared).toBe(true);
      expect(first.continuation).toBeUndefined();
      expect(replay).toEqual(first);
    } else expect(first.continuation.processedPlayers).toEqual(allPlayers.slice(0, 70));
    expect(
      sql.mock.calls.some(([query]) => /FROM player_cache|UPDATE player_cache/.test(query))
    ).toBe(false);
    expect(upstream).not.toHaveBeenCalled();
    const retained = await getPrefetchCache(db, "chanter", "combat-power", true, "GLOBAL");
    expect(retained.builds).toEqual(before.builds);
    expect(retained.fetchedAt).toBe(before.fetchedAt);
    expect(retained.expiresAt).toBe(before.expiresAt);
    expect(
      (await getCachedPlayer(db, build.characterId, build.serverId, build.region)).fetchedAt
    ).toBe(fetchedAt);
    const prepare =
      protocol === "player-step"
        ? { playerStep: { ...step, player: allPlayers[70], processedCount: 70 } }
        : { continuation: first.continuation };
    const next = await (await post(prepare)).json();
    expect(next).toMatchObject({ success: true, complete: false, playerCount: 71 });
    if (protocol === "player-step") {
      expect(next.playerPrepared).toBe(true);
      db.sqlite.exec(
        "UPDATE prefetch_cache SET data = json_set(data, '$.refresh.leaseExpiresAt', 0)"
      );
      expect((await post(prepare)).status).toBe(409);
    } else expect(next.continuation.processedPlayers).toEqual(allPlayers.slice(0, 71));
    expect(upstream).not.toHaveBeenCalled();
    expect(
      (await getCachedPlayer(db, allPlayers[70].characterId, allPlayers[70].serverId, "GLOBAL"))
        .equipData._daevaBuildVersion
    ).toBe(1);
    expect(
      (await getCachedPlayer(db, allPlayers[71].characterId, allPlayers[71].serverId, "GLOBAL"))
        .equipData._daevaBuildVersion
    ).toBeUndefined();
  });
  it.each(["region", "identity", "timestamp", "details"])(
    "rejects an invalid runner upload (%s) before writing any character cache",
    async (invalid) => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => Response.json(fixture("global")))
      );
      getRequestContext.mockReturnValue({
        env: { DB: db, ADMIN_SECRET: "runner-test", LEADERBOARD_SOURCE_MODE: "combat-power" },
      });
      const base = {
        cls: "chanter",
        leaderboard: "combat-power",
        region: "GLOBAL",
        execution: "runner",
      };
      const post = (body) =>
        prefetchPOST(
          new Request("http://localhost/api/prefetch/run", {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: "Bearer runner-test" },
            body: JSON.stringify(body),
          })
        );
      const prepared = await (await post(base)).json();
      const build = {
        ...sampleBuild,
        ...buildPlayerMetadata(prepared.enrichPlayer),
        buildFetchedAt: Date.now(),
      };
      if (invalid === "region") build.region = "TW";
      if (invalid === "identity") build.characterId = "other-character";
      if (invalid === "timestamp") build.buildFetchedAt -= 11 * 60000;
      if (invalid === "details") build.arcanas = null;
      expect(
        (await post({ ...base, continuation: prepared.continuation, enrichedBuild: build })).status
      ).toBe(400);
      expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM player_cache").get().count).toBe(0);
    }
  );
  it("rejects unauthenticated, conflicting and excessive profile omission reports", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json(fixture("global")))
    );
    getRequestContext.mockReturnValue({
      env: {
        DB: db,
        ADMIN_SECRET: "runner-test",
        LEADERBOARD_SOURCE_MODE: "combat-power",
      },
    });
    const base = {
      cls: "chanter",
      region: "GLOBAL",
      leaderboard: "combat-power",
      execution: "runner",
    };
    const post = (body, secret = "runner-test") =>
      prefetchPOST(
        new Request("http://localhost/api/prefetch/run", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` },
          body: JSON.stringify({ ...base, ...body }),
        })
      );
    const { continuation } = await (await post({})).json();
    const unavailable = { code: "PROFILE_NOT_FOUND", reason: "HTTP 404" };
    expect((await post({ continuation, unavailable }, "wrong-secret")).status).toBe(401);
    expect((await post({ continuation, unavailable, heartbeat: true })).status).toBe(400);
    expect(
      (await post({ continuation, unavailable: { code: "HTTP_429", reason: "limited" } })).status
    ).toBe(400);
    expect(
      (await post({ continuation: { ...continuation, refreshToken: undefined }, unavailable }))
        .status
    ).toBe(400);
    const omitted = Array.from({ length: 25 }, (_, index) => ({
      ...players[0],
      characterId: `omitted-${index}`,
      code: "PROFILE_NOT_FOUND",
      preparedBuildCount: index,
    }));
    expect(
      (
        await post({
          continuation: {
            ...continuation,
            sourceMeta: { ...continuation.sourceMeta, unavailablePlayers: omitted },
          },
          unavailable,
        })
      ).status
    ).toBe(400);
    expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM player_cache").get().n).toBe(0);
  });
  it("exhausted publication recovery preserves the full snapshot and all prepared character builds", async () => {
    const discovery = fixture("global");
    discovery.entries = Array.from({ length: 100 }, (_, index) => ({
      ...discovery.entries[0],
      characterId: `prepared-${index}`,
      rank: index + 1,
      combatPower: 300000 - index,
      profileImg: discovery.entries[0].profileImg.replace(
        "charKey=1000",
        `charKey=${1000 + index}`
      ),
    }));
    Object.assign(discovery, { total: 100, totalPages: 1, limit: 100, hasMore: false });
    const preparedPlayers = parseCombatPowerResponse(discovery, config).rankings;
    const priorBuilds = preparedPlayers.map((player, index) => ({
      ...sampleBuild,
      ...buildPlayerMetadata(player),
      characterId: `previous-${index}`,
    }));
    await setPrefetchCache(
      db,
      "chanter",
      "combat-power",
      { sourceMeta: { total: 100 } },
      priorBuilds,
      -1,
      "Shugo Combat Power",
      "GLOBAL"
    );
    const before = await getPrefetchCache(db, "chanter", "combat-power", true, "GLOBAL");
    const fetchedAt = Date.now() - 60000;
    for (const player of preparedPlayers)
      await setCachedPlayer(
        db,
        player.characterId,
        player.serverId,
        player.region,
        {
          _daevaBuildVersion: 1,
          _daevaBuild: {
            ...sampleBuild,
            ...buildPlayerMetadata(player),
            buildFetchedAt: fetchedAt,
          },
        },
        [],
        sampleBuild.gearScore,
        null,
        fetchedAt
      );
    const upstream = vi.fn(async () => Response.json(discovery));
    vi.stubGlobal("fetch", upstream);
    getRequestContext.mockReturnValue({
      env: { DB: db, ADMIN_SECRET: "runner-test", LEADERBOARD_SOURCE_MODE: "combat-power" },
    });
    const publications = [];
    const enrich = vi.fn();
    await expect(
      runCombatPowerPrefetch({
        apiUrl: "http://localhost",
        secret: "runner-test",
        cls: "chanter",
        region: "GLOBAL",
        request: (url, init) => {
          const body = JSON.parse(init.body);
          if (!body.failed && body.continuation?.phase === "publish") {
            publications.push(init.body);
            return new Response("Service Unavailable", { status: 503 });
          }
          return prefetchPOST(new Request(url, init));
        },
        enrich,
        wait: async () => {},
        log: () => {},
      })
    ).rejects.toThrow("api at 100 builds");
    expect(publications).toEqual(Array(3).fill(publications[0]));
    expect(enrich).not.toHaveBeenCalled();
    expect(upstream).toHaveBeenCalledOnce();
    const after = await getPrefetchCache(db, "chanter", "combat-power", true, "GLOBAL");
    expect(after.builds).toEqual(before.builds);
    expect(after.fetchedAt).toBe(before.fetchedAt);
    expect(after.expiresAt).toBe(before.expiresAt);
    expect(after.data.refresh).toMatchObject({
      status: "failed",
      leaseExpiresAt: 0,
      buildCount: 100,
    });
    expect(after.data.refresh.error).toContain("HTTP 503");
    expect((await loadCachedBuilds(db, preparedPlayers)).size).toBe(100);
  });
  it("runner build failure releases the lease and preserves the last complete dataset", async () => {
    await setPrefetchCache(
      db,
      "chanter",
      "combat-power",
      { sourceMeta: { total: 1 } },
      [sampleBuild],
      -1,
      "Shugo Combat Power",
      "GLOBAL"
    );
    const before = await getPrefetchCache(db, "chanter", "combat-power", true, "GLOBAL");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json(fixture("global")))
    );
    getRequestContext.mockReturnValue({
      env: { DB: db, ADMIN_SECRET: "runner-test", LEADERBOARD_SOURCE_MODE: "combat-power" },
    });
    const enrich = vi.fn(async () => {
      throw new Error("Official profile identifiers do not match discovery. runner-test");
    });
    await expect(
      runCombatPowerPrefetch({
        apiUrl: "http://localhost",
        secret: "runner-test",
        cls: "chanter",
        region: "GLOBAL",
        request: (url, init) => prefetchPOST(new Request(url, init)),
        enrich,
        wait: async () => {},
        log: () => {},
      })
    ).rejects.toThrow("identifiers do not match");
    expect(enrich).toHaveBeenCalledTimes(2);
    const after = await getPrefetchCache(db, "chanter", "combat-power", true, "GLOBAL");
    expect(after.builds).toEqual(before.builds);
    expect(after.fetchedAt).toBe(before.fetchedAt);
    expect(after.expiresAt).toBe(before.expiresAt);
    expect(after.data.refresh).toMatchObject({ status: "failed", leaseExpiresAt: 0 });
    expect(after.data.refresh.error).toContain("enrichment");
    expect(after.data.refresh.error).toContain("[redacted]");
    expect(after.data.refresh.error).not.toContain("runner-test");
  });
  it("completes 100 fully enriched builds without exceeding Free D1/fetch limits in any batch", async () => {
    const response = fixture("global");
    response.entries = Array.from({ length: 100 }, (_, index) => ({
      ...response.entries[index % response.entries.length],
      characterId: `sample-top100-${index}`,
      rank: index + 1,
      combatPower: 300000 - index,
    }));
    Object.assign(response, { limit: 100, total: 100, totalPages: 1, hasMore: false });
    const fullEquipment = fixture("global-equipment");
    const fetch = vi.fn(async (input) => {
      const url = new URL(input);
      if (url.pathname === "/api/leaderboard/combat-power") return Response.json(response);
      if (url.pathname.endsWith("/character/equipment")) return Response.json(fullEquipment);
      if (url.pathname.endsWith("/character/info")) {
        const info = fixture("global-info");
        info.profile.characterId = url.searchParams.get("characterId");
        info.profile.serverId = Number(url.searchParams.get("serverId"));
        return Response.json(info);
      }
      if (url.pathname.endsWith("/character/equipment/item")) {
        const item = fullEquipment.equipment.equipmentList.find(
          (entry) => String(entry.id) === url.searchParams.get("id")
        );
        return Response.json({ ...fixture("global-item"), id: item.id, name: item.name });
      }
      throw new Error(`Unexpected upstream: ${url}`);
    });
    vi.stubGlobal("fetch", fetch);
    const prepare = db.prepare.bind(db);
    let queries = 0;
    let maxQueries = 0;
    let playerRowsRead = 0;
    vi.spyOn(db, "prepare").mockImplementation((sql) => {
      if (++queries > 50) throw new Error("D1 Free query limit exceeded");
      const statement = prepare(sql);
      if (sql.includes("FROM player_cache")) {
        const all = statement.all.bind(statement);
        statement.all = async () => {
          const result = await all();
          playerRowsRead += result.results.length;
          return result;
        };
      }
      const bind = statement.bind.bind(statement);
      statement.bind = (...args) => {
        expect(args.length).toBeLessThanOrEqual(100);
        return bind(...args);
      };
      return statement;
    });
    let result;
    let continuation;
    let batches = 0;
    do {
      queries = 0;
      const budget = createWorkerBudget();
      result = await analyze({ ...config, limit: 100, continuation }, { db, budget });
      expect(budget.used).toBeLessThan(50);
      maxQueries = Math.max(maxQueries, queries);
      if (result.continuation) {
        expect(result.continuation.processedCount).toBeGreaterThan(
          continuation?.processedCount || 0
        );
        continuation = result.continuation;
      }
      expect(++batches).toBeLessThanOrEqual(100);
    } while (result.continuation);
    expect(result.count).toBe(100);
    expect(result.builds.map((build) => build.rank)).toEqual(
      Array.from({ length: 100 }, (_, index) => index + 1)
    );
    expect(
      result.builds.every(
        (build) =>
          build.equipItems.length === 25 &&
          build.activeSkills.length === 12 &&
          build.stigmaSkills.length === 13
      )
    ).toBe(true);
    expect(maxQueries).toBeLessThan(15);
    expect(canQuickBuild(result.stats, result.builds)).toBe(true);
    expect(
      fetch.mock.calls.filter(([url]) => url.includes("/leaderboard/combat-power"))
    ).toHaveLength(1);

    // Warm populations use compact projections and bounded cached-player waves.
    fetch.mockClear();
    continuation = undefined;
    let warm;
    let warmBatches = 0;
    do {
      queries = 0;
      warm = await analyze(
        { ...config, limit: 100, continuation },
        { db, budget: createWorkerBudget() }
      );
      expect(queries).toBeLessThanOrEqual(4);
      if (warm.continuation) {
        expect(warm.continuation.processedCount).toBe((continuation?.processedCount || 0) + 5);
        continuation = warm.continuation;
      }
      warmBatches++;
    } while (warm.continuation);
    expect(warm.count).toBe(100);
    expect(warmBatches).toBe(20);
    expect(fetch).toHaveBeenCalledTimes(1);

    // Three-player waves crossing a 40-row read boundary still reuse every cache.
    queries = 0;
    fetch.mockClear();
    const paid = await analyze({ ...config, limit: 100 }, { db, budget: createBudget() });
    expect(paid.count).toBe(100);
    expect(fetch).toHaveBeenCalledTimes(1);

    // Scheduled continuations read only the next wave. All completed builds
    // are loaded once, in a separate publication request with no enrichment.
    fetch.mockClear();
    continuation = undefined;
    let scheduled;
    let scheduledBatches = 0;
    do {
      queries = 0;
      playerRowsRead = 0;
      const publishing = continuation?.phase === "publish";
      scheduled = await runPrefetchJob("chanter", "combat-power", db, {
        region: "GLOBAL",
        sourceMode: "combat-power",
        continuation,
        env: { WORKER_SUBREQUEST_LIMIT: "50" },
      });
      if (publishing) {
        expect(scheduled.count).toBe(100);
        expect(scheduled.stats.total).toBe(100);
        expect(scheduled.budgetUsed).toBe(0);
        expect(playerRowsRead).toBe(100);
      } else {
        expect(scheduled.builds.length).toBeLessThanOrEqual(5);
        expect(playerRowsRead).toBeLessThanOrEqual(5);
        expect(scheduled.stats).toBeUndefined();
        expect(scheduled.continuation.processedCount).toBe((continuation?.processedCount || 0) + 5);
      }
      continuation = scheduled.continuation;
      expect(++scheduledBatches).toBeLessThanOrEqual(120);
    } while (continuation);
    expect(scheduledBatches).toBe(21);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("completes full 25-item builds across 50-subrequest invocations without repeating discovery", async () => {
    const officialFetch = mockOfficialPipeline();
    let calls = 0;
    const fullEquipment = fixture("global-equipment");
    const fetch = vi.fn(async (input, options) => {
      if (++calls > 50) throw new Error("Too many subrequests");
      const url = new URL(input);
      if (url.pathname.endsWith("/character/equipment")) return Response.json(fullEquipment);
      if (url.pathname.endsWith("/character/equipment/item")) {
        const item = fullEquipment.equipment.equipmentList.find(
          (item) => String(item.id) === url.searchParams.get("id")
        );
        return Response.json({ ...fixture("global-item"), id: item.id, name: item.name });
      }
      return officialFetch(input, options);
    });
    vi.stubGlobal("fetch", fetch);
    let continuation;
    let previous = 0;
    let result;
    for (let batch = 0; batch < 4; batch++) {
      calls = 0;
      result = await analyze(
        { ...config, limit: 3, continuation },
        { db, budget: createWorkerBudget({ WORKER_SUBREQUEST_LIMIT: "50" }) }
      );
      expect(calls).toBeLessThan(45);
      if (!result.continuation) break;
      expect(result.continuation.processedCount).toBeGreaterThan(previous);
      previous = result.continuation.processedCount;
      continuation = result.continuation;
    }
    expect(result.continuation).toBeUndefined();
    expect(result.builds.map((build) => build.rank)).toEqual([1, 2, 3]);
    expect(result.builds.every((build) => build.equipItems.length === 25)).toBe(true);
    expect(
      fetch.mock.calls.filter(([url]) => url.includes("/leaderboard/combat-power"))
    ).toHaveLength(1);
  });
  it("fails explicitly instead of returning a continuation that cannot advance", async () => {
    const officialFetch = mockOfficialPipeline();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input, options) => {
        if (!String(input).includes("/leaderboard/combat-power"))
          throw new Error("Too many subrequests");
        return officialFetch(input, options);
      })
    );
    await expect(analyze(config, { db, budget: createWorkerBudget() })).rejects.toMatchObject({
      name: "AllProvidersFailedError",
    });
  });
  it("rejects incomplete raw character caches rather than losing item details on resume", async () => {
    await setCachedPlayer(
      db,
      players[0].characterId,
      players[0].serverId,
      "GLOBAL",
      equip,
      [],
      3353
    );
    expect(await loadCachedBuild(db, players[0])).toBeNull();
    await setCachedPlayer(
      db,
      players[0].characterId,
      players[0].serverId,
      "GLOBAL",
      equip,
      details,
      3353
    );
    expect(await loadCachedBuild(db, players[0])).not.toBeNull();
  });
  it("returns usable partial builds when item failures make a budget continuation unsafe", async () => {
    const officialFetch = mockOfficialPipeline();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input, options) => {
        if (String(input).includes("equipment%2Fitem") || String(input).includes("equipment/item"))
          return Response.json({}, { status: 503 });
        return officialFetch(input, options);
      })
    );
    const budget = createBudget();
    budget.consume(950);
    const result = await analyze(config, { db, budget });
    expect(result.continuation).toBeUndefined();
    expect(result.count).toBeGreaterThan(0);
    expect(result.sourceMeta.buildHealth).toBe("partial");
    expect(result.errors.join(" ")).toContain("cannot be resumed safely");
    expect(canQuickBuild(result.stats, result.builds)).toBe(true);
  });
  it("does not resume or cache a build whose item response has a mismatched identifier", async () => {
    const officialFetch = mockOfficialPipeline();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input, options) => {
        if (String(input).includes("equipment/item"))
          return Response.json({ ...fixture("global-item"), id: "wrong-item" });
        return officialFetch(input, options);
      })
    );
    const budget = createBudget();
    budget.consume(950);
    const result = await analyze(config, { db, budget });
    expect(result.count).toBeGreaterThan(0);
    expect(result.continuation).toBeUndefined();
    expect(result.sourceMeta.buildHealth).toBe("partial");
    expect(await loadCachedBuild(db, players[0])).toBeNull();
  });
  it("aggregates real CP-shaped players and makes Quick Build usable", async () => {
    const fetch = mockOfficialPipeline();
    const result = await events({ limit: 2 });
    const done = result.events.find((event) => event.type === "done");
    expect(done.stats.total).toBe(2);
    expect(done.builds[0].activeSkills).toHaveLength(12);
    expect(done.builds[0].stigmaSkills).toHaveLength(13);
    expect(Object.keys(done.stats.equippedStigmaCombos)[0].split(" + ")).toHaveLength(6);
    expect(done.builds[0].passiveSkills).toHaveLength(10);
    expect(done.builds[0].manastones).toHaveLength(4);
    expect(done.builds[0].combatPower).toBe(222360);
    expect(canQuickBuild(done.stats, done.builds)).toBe(true);
    expect(quickBuild(done.stats, done.builds)).toBe(done.builds[0]);
    expect(fetch.mock.calls.filter(([url]) => url.includes("shugo.gg"))).toHaveLength(1);
    expect(resultLabel(done.leaderboardType)).toBe("Top Combat Power Builds");
  });
  it.each(["GLOBAL", "KR", "TW"])(
    "analyzes and caches Brawler builds with Fist weapons in %s",
    async (region) => {
      const ranking = fixture(region.toLowerCase());
      ranking.entries = [{ ...ranking.entries[0], name: "Sample Brawler", className: "Brawler" }];
      ranking.total = 1;
      ranking.totalPages = 1;
      ranking.hasMore = false;

      const fist = {
        id: 110920024,
        name: "Splendent Horned Dragon Lord Fist",
        slotPos: 1,
        slotPosName: "MainHand",
        grade: "Epic",
        enchantLevel: 20,
      };
      const guard = {
        id: 115020024,
        name: "Splendent Horned Dragon Lord Guard",
        slotPos: 2,
        slotPosName: "SubHand",
        grade: "Epic",
        enchantLevel: 20,
      };
      const equipment = {
        equipment: { equipmentList: [fist, guard] },
        skill: {
          skillList: [
            { name: "Exploding Fist", category: "Active", skillLevel: 20, equip: 1 },
            { name: "Ferocity", category: "Dp", skillLevel: 15, equip: 1 },
            { name: "Dominance", category: "Passive", skillLevel: 10, equip: 0 },
          ],
        },
      };
      const info = fixture(`${region.toLowerCase()}-info`);
      info.profile.className = "Brawler";
      info.profile.characterName = ranking.entries[0].name;
      info.profile.pcId = ranking.entries[0].faction === "elyos" ? 45 : 47;
      const weaponDetail = {
        ...fist,
        categoryName: "Fist(Extend)",
        level: 126,
        subStats: [{ name: "Weapon Damage Boost", value: "11.6%" }],
        godStoneStat: [{ name: "Theostone: Vidar's Dignity", grade: "Legend" }],
        magicStoneStat: [{ name: "Attack", value: "+5", grade: "Legend" }],
      };
      const fetch = vi.fn(async (input) => {
        const url = new URL(input);
        if (url.pathname === "/api/leaderboard/combat-power") {
          expect(url.searchParams.get("class")).toBe("Brawler");
          expect(url.searchParams.get("region")).toBe(region);
          return Response.json(ranking);
        }
        if (url.pathname.endsWith("/character/equipment")) return Response.json(equipment);
        if (url.pathname.endsWith("/character/info")) return Response.json(info);
        if (url.pathname.endsWith("/character/equipment/item")) {
          const id = Number(url.searchParams.get("id"));
          if (id === fist.id) return Response.json(weaponDetail);
          if (id === guard.id)
            return Response.json({ ...guard, categoryName: "Guard", level: 126 });
        }
        throw new Error(`Unexpected upstream: ${url}`);
      });
      vi.stubGlobal("fetch", fetch);

      const result = await events({ cls: "brawler", region, limit: 1 });
      expect(result.response.status).toBe(200);
      const done = result.events.find((event) => event.type === "done");
      expect(done.count).toBe(1);
      expect(done.builds[0]).toMatchObject({
        class: "brawler",
        region,
        equipItems: [
          { categoryName: "Main Hand", itemName: fist.name, itemLevel: 126 },
          { categoryName: "Guard", itemName: guard.name, itemLevel: 126 },
        ],
        theostones: [{ name: "Theostone: Vidar's Dignity", slot: "Main Hand" }],
        manastones: [{ name: "Attack", value: "+5", slot: "Main Hand" }],
      });
      expect(done.stats.stigmaSkills.Ferocity.equippedCount).toBe(1);
      expect(done.stats.itemsBySlot["Main Hand"][fist.name].count).toBe(1);
      expect(done.stats.subStatsBySlot["Main Hand"]["Weapon Damage Boost"].values).toEqual([
        "11.6%",
      ]);
      expect(groupEquipmentSlots(done.stats.itemsBySlot)[0].slots.map(([slot]) => slot)).toEqual([
        "Main Hand",
        "Guard",
      ]);
      expect(groupEquipmentSlots(done.stats.subStatsBySlot, "substats")[0].label).toBe(
        "Weapons & Guard"
      );
      expect(quickBuild(done.stats, done.builds)).toBe(done.builds[0]);

      fetch.mockClear();
      const cached = await analyze({ ...config, cls: "brawler", region, limit: 1 }, { db });
      expect(cached.sourceMeta).toMatchObject({ source: "Cache", populationComplete: true });
      expect(cached.builds[0].equipItems).toEqual(done.builds[0].equipItems);
      expect(cached.stats.subStatsBySlot).toEqual(done.stats.subStatsBySlot);
      expect(fetch).not.toHaveBeenCalled();
    }
  );
  it("does not let a cached lower-ranked character replace a higher-ranked live build", async () => {
    await setCachedPlayer(
      db,
      players[1].characterId,
      players[1].serverId,
      players[1].region,
      equip,
      details,
      1
    );
    mockOfficialPipeline();
    const result = await analyze({ ...config, limit: 2 }, { db });
    expect(result.builds.map((build) => build.rank)).toEqual([1, 2]);
  });
  it("resumes bounded official item fetches without querying discovery again", async () => {
    const fetch = mockOfficialPipeline();
    const budget = createBudget();
    budget.consume(950);
    const first = await analyze(config, { db, budget });
    expect(first.continuation).toBeDefined();
    expect(first.continuation.sourceMeta.source).toBe("Shugo Combat Power");
    const second = await analyze({ ...config, continuation: first.continuation }, { db });
    expect(second.count).toBe(10);
    expect(second.builds.map((build) => build.rank)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(
      fetch.mock.calls.filter(([url]) => url.includes("/leaderboard/combat-power"))
    ).toHaveLength(1);
  });
  it("restores CP order when a lower-ranked cached build completes across a budget boundary", async () => {
    await setCachedPlayer(
      db,
      players[2].characterId,
      players[2].serverId,
      "GLOBAL",
      equip,
      details,
      3353
    );
    mockOfficialPipeline();
    const budget = createBudget();
    budget.consume(965);
    const first = await analyze(config, { db, budget });
    expect(first.builds.map((build) => build.rank)).toEqual([3]);
    const second = await analyze({ ...config, continuation: first.continuation }, { db });
    expect(second.builds.map((build) => build.rank)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });
  it("character API failure uses the same CP cache instead of returning empty builds", async () => {
    await setPrefetchCache(
      db,
      "chanter",
      "combat-power",
      {},
      [sampleBuild],
      100000,
      "Shugo Combat Power",
      "GLOBAL"
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url) =>
        url.includes("/leaderboard/combat-power")
          ? Response.json({ ...fixture("global"), hasMore: false })
          : Response.json({}, { status: 503 })
      )
    );
    const result = await analyze({ ...config, limit: 1 }, { db });
    expect(result.sourceMeta.source).toBe("Cache");
    expect(result.count).toBe(1);
  });
});

describe("prefetched populations and refresh safety", () => {
  function completePipeline(total = players.length) {
    const official = mockOfficialPipeline();
    const fetch = vi.fn(async (url) => {
      if (url.includes("/leaderboard/combat-power")) {
        const response = fixture("global");
        return Response.json({
          ...response,
          entries: response.entries.slice(0, total),
          total,
          totalPages: 1,
          hasMore: false,
        });
      }
      return official(url);
    });
    vi.stubGlobal("fetch", fetch);
    return fetch;
  }
  function prefetchRequest(continuation) {
    getRequestContext.mockReturnValue({
      env: { DB: db, ADMIN_SECRET: "prefetch-tests", LEADERBOARD_SOURCE_MODE: "combat-power" },
    });
    return new Request("http://test/api/prefetch/run", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer prefetch-tests" },
      body: JSON.stringify({
        cls: "chanter",
        leaderboard: "combat-power",
        region: "GLOBAL",
        continuation,
      }),
    });
  }
  async function warmPopulation() {
    let body;
    do {
      const response = await prefetchPOST(prefetchRequest(body?.continuation));
      expect(response.status).toBe(200);
      body = await response.json();
    } while (body.continuation);
    expect(body.complete).toBe(true);
    return getPrefetchCache(db, "chanter", "combat-power", true, "GLOBAL");
  }
  it("scheduled prefetch stores complete enriched builds and repeated interactive requests reuse them directly", async () => {
    const fetch = completePipeline();
    const cached = await warmPopulation();
    expect(cached.data.population).toMatchObject({
      complete: true,
      buildCount: 10,
      expectedCount: 10,
      preparedBy: "scheduled",
    });
    expect(cached.builds[0]).toMatchObject({
      activeSkills: expect.any(Array),
      stigmaSkills: expect.any(Array),
      equipItems: expect.any(Array),
    });
    expect(cached.builds[0].stigmaSkills).toHaveLength(13);
    fetch.mockClear();
    const summary = await getPrefetchCache(db, "chanter", "combat-power", false, "GLOBAL", {
      metadataOnly: true,
    });
    expect(summary.builds).toBeUndefined();
    expect(summary.buildCount).toBe(10);
    expect(summary.data.population.complete).toBe(true);
    const skipped = await (await prefetchPOST(prefetchRequest())).json();
    expect(skipped).toMatchObject({ success: true, skipped: true, playerCount: 10 });
    for (let index = 0; index < 2; index++) {
      db.sqlite.prepare("DELETE FROM rate_limits").run();
      const result = await events({ limit: 10 });
      const done = result.events.find((e) => e.type === "done");
      expect(done).toMatchObject({
        count: 10,
        budgetUsed: 0,
        sourceMeta: { source: "Cache", populationComplete: true },
      });
      expect(done.builds).toEqual(cached.builds);
      expect(canQuickBuild(done.stats, done.builds)).toBe(true);
    }
    expect(fetch).not.toHaveBeenCalled();
  });
  it("serves a stale complete population quickly while preserving its timestamp for scheduled refresh", async () => {
    const fetch = completePipeline();
    await warmPopulation();
    const fetchedAt = Date.now() - 8 * 3600000;
    db.sqlite
      .prepare("UPDATE prefetch_cache SET fetched_at = ?, expires_at = ?")
      .run(fetchedAt, fetchedAt + 7 * 3600000);
    fetch.mockClear();
    const done = (await events()).events.find((e) => e.type === "done");
    expect(done.sourceMeta).toMatchObject({
      source: "Cache",
      health: "stale",
      fetchedAt,
      refreshDue: true,
    });
    expect(fetch).not.toHaveBeenCalled();
  });
  it("does not replace a full population with an incomplete sample, malformed builds or failed refresh", async () => {
    completePipeline();
    const cached = await warmPopulation();
    const sample = await setPrefetchCache(
      db,
      "chanter",
      "combat-power",
      {
        ...cached.data,
        population: undefined,
        sourceMeta: { ...cached.data.sourceMeta, total: 4000 },
      },
      cached.builds.slice(0, 1),
      10000,
      "Shugo Combat Power",
      "GLOBAL"
    );
    expect(sample.stored).toBe(false);
    const invalid = await setPrefetchCache(
      db,
      "chanter",
      "combat-power",
      cached.data,
      [{ ...cached.builds[0], characterId: "" }],
      10000,
      "Shugo Combat Power",
      "GLOBAL"
    );
    expect(invalid.stored).toBe(false);
    const fetchedAt = Date.now() - 6 * 3600000;
    db.sqlite.prepare("UPDATE prefetch_cache SET fetched_at = ?").run(fetchedAt);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({}, { status: 503 }))
    );
    expect((await prefetchPOST(prefetchRequest())).status).toBe(503);
    const retained = await getPrefetchCache(db, "chanter", "combat-power", true, "GLOBAL");
    expect(retained.builds).toEqual(cached.builds);
    expect(retained.fetchedAt).toBe(fetchedAt);
    expect(retained.expiresAt).toBe(cached.expiresAt);
    const status = await (
      await prefetchStatus(
        new Request("http://test/api/prefetch/status", {
          headers: { Authorization: "Bearer prefetch-tests" },
        })
      )
    ).json();
    expect(status.failedPopulations).toEqual([
      expect.objectContaining({
        class: "chanter",
        region: "GLOBAL",
        buildCount: 10,
        complete: true,
      }),
    ]);
    expect(status.populations).toHaveLength(27);
    expect(JSON.stringify(status)).not.toContain("prefetch-tests");
    expect(JSON.stringify(status)).not.toContain("owner");
  });
  it("coordinates a population in D1 while region and class leases remain independent", async () => {
    const leases = await Promise.all([claimRefresh(db, config), claimRefresh(db, config)]);
    expect(leases.filter((lease) => lease.acquired)).toHaveLength(1);
    const owner = leases.find((lease) => lease.acquired).token;
    expect((await claimRefresh(db, { ...config, region: "TW" })).acquired).toBe(true);
    expect((await claimRefresh(db, { ...config, cls: "cleric" })).acquired).toBe(true);
    expect((await claimRefresh(db, config, owner)).acquired).toBe(true);
    await updateRefresh(db, config, owner, "failed");
    expect((await claimRefresh(db, config)).acquired).toBe(true);
  });
  it("reports a failed cache publication while retaining the previous full dataset", async () => {
    completePipeline();
    const cached = await warmPopulation();
    const fetchedAt = Date.now() - 8 * 86400000;
    const expiresAt = fetchedAt + 7 * 3600000;
    db.sqlite
      .prepare("UPDATE prefetch_cache SET fetched_at = ?, expires_at = ?")
      .run(fetchedAt, expiresAt);
    const prepare = db.prepare;
    db.prepare = (sql) => {
      if (sql.includes("builds = excluded.builds")) throw new Error("Cache write failed");
      return prepare(sql);
    };
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      let result;
      let continuation;
      do {
        result = await events({ continuation });
        continuation = result.events.find((e) => e.type === "continue");
      } while (continuation);
      const done = result.events.find((e) => e.type === "done");
      expect(done.count).toBe(10);
      expect(done.sourceMeta.source).toBe("Shugo Combat Power");
      const retained = await getPrefetchCache(db, "chanter", "combat-power", true, "GLOBAL");
      expect(retained.builds).toEqual(cached.builds);
      expect(retained.fetchedAt).toBe(fetchedAt);
      expect(retained.expiresAt).toBe(expiresAt);
      expect(retained.data.refresh).toMatchObject({
        status: "failed",
        error: "Cache publication failed. Existing cached data is retained.",
      });
    } finally {
      log.mockRestore();
    }
  });
  it("a concurrent cold request waits for the shared dataset instead of duplicating upstream work", async () => {
    const official = completePipeline(1);
    let unblock;
    let discovered;
    const gate = new Promise((resolve) => {
      unblock = resolve;
    });
    const started = new Promise((resolve) => {
      discovered = resolve;
    });
    const fetch = vi.fn(async (url) => {
      if (url.includes("/leaderboard/combat-power")) {
        discovered();
        await gate;
      }
      return official(url);
    });
    vi.stubGlobal("fetch", fetch);
    const request = (ip) =>
      new Request("http://test/api/scrape", {
        method: "POST",
        headers: { "Content-Type": "application/json", "cf-connecting-ip": ip },
        body: JSON.stringify({ ...config, limit: 1 }),
      });
    const first = await POST(request("first-user"));
    await started;
    const second = await POST(request("second-user"));
    expect(await second.text()).toContain('"type":"pending"');
    expect(fetch).toHaveBeenCalledTimes(1);
    unblock();
    expect(await first.text()).toContain('"type":"done"');
    fetch.mockClear();
    const third = await POST(request("third-user"));
    expect(await third.text()).toContain('"source":"Cache"');
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("presentation and restoration configuration", () => {
  it("preserves recorded historical stigma usage without fabricating equipped counts", () => {
    const recorded = { count: 7, pct: 70, avgLv: 3 };
    expect(stigmaUsagePercent(recorded, 10, true)).toBe(70);
    expect(recorded).not.toHaveProperty("equippedCount");
    expect(stigmaUsagePercent({}, 10, true)).toBeNull();
    expect(stigmaUsagePercent({ equippedCount: 3 }, 10)).toBe(30);
  });
  it("restores Official then legacy Shugo without querying Combat Power", async () => {
    const fetch = vi.fn(async (input) => {
      const url = new URL(input);
      const official = url.hostname === "aion2.plaync.com";
      return Response.json({
        expectedServers: 78,
        successfulServers: official ? 0 : 78,
        rankings: official ? [] : [{ characterId: "legacy", serverId: 1001, region: "KR" }],
      });
    });
    vi.stubGlobal("fetch", fetch);
    const result = await getLeaderboard(
      {
        ...config,
        sourceMode: "mode-specific",
        lbType: "nightmare",
        lbInfo: { contentType: 1, label: "Nightmare" },
        rankingType: 1,
        baseUrl: "https://shugo.gg",
        maxPages: 1,
      },
      createBudget()
    );
    expect(result.meta).toMatchObject({
      source: "Shugo",
      leaderboardType: "nightmare",
      basis: "Nightmare",
    });
    expect(fetch.mock.calls.map(([url]) => new URL(url).hostname)).toEqual([
      "aion2.plaync.com",
      "shugo.gg",
    ]);
    expect(fetch.mock.calls.every(([url]) => !url.includes("combat-power"))).toBe(true);
  });
  it("never labels CP as a game-mode ranking and never treats query generation as freshness", () => {
    expect(resultLabel("combat-power")).toBe("Top Combat Power Builds");
    const meta = parseCombatPowerResponse(fixture("global"), config).meta;
    expect(sourceHealthText(meta)).toContain("periodically refreshed");
    expect(sourceHealthText(meta)).not.toContain("minutes ago");
    expect(canQuickBuild({ isHistorical: true, total: 17 }, [sampleBuild])).toBe(false);
    expect(canQuickBuild({ total: 1 }, [])).toBe(false);
  });
  it("marks all old selectors historical while defaulting to a distinct CP type", () => {
    const settings = discoveryConfig({ LEADERBOARD_SOURCE_MODE: "combat-power" });
    expect(settings.defaultLeaderboard).toBe("combat-power");
    expect(settings.regions.map((region) => region.id)).toEqual(["GLOBAL", "KR", "TW"]);
    expect(
      settings.leaderboards
        .filter((item) => item.id !== "combat-power")
        .every((item) => item.historicalOnly)
    ).toBe(true);
    expect(discoveryConfig({ LEADERBOARD_SOURCE_MODE: "mode-specific" }).defaultLeaderboard).toBe(
      "nightmare"
    );
  });
});
