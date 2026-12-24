// Region identity is part of every character/cache key. Global uses the same
// host as KR, but different language and subregion parameters.
export const regions = {
  GLOBAL: {
    label: "Global",
    apiBase: "https://aion2.plaync.com/api",
    searchBase: "https://api-search.plaync.com/aion2global/search/v2/character",
    lang: "en-US",
  },
  KR: {
    label: "Korea",
    apiBase: "https://aion2.plaync.com/api",
    searchBase: "https://api-search.plaync.com/aion2/search/v2/character",
    lang: "en",
  },
  TW: {
    label: "Taiwan",
    apiBase: "https://tw.ncsoft.com/aion2/api",
    searchBase: "https://tw.ncsoft.com/aion2/api/search/character",
    lang: "en",
  },
};

export const globalSubregions = {
  1: { id: "nae", label: "NA East" },
  2: { id: "naw", label: "NA West" },
  3: { id: "eu", label: "EU" },
  4: { id: "la", label: "SA" },
  5: { id: "as", label: "Asia" },
};

// Official character search uses PC IDs for each class's character variants.
const characterSearchClassIds = {
  gladiator: [2, 5, 6, 7, 8],
  templar: [3, 9, 10, 11, 12],
  ranger: [4, 13, 14, 15, 16],
  assassin: [17, 18, 19, 20],
  spiritmaster: [21, 22, 23, 24],
  sorcerer: [25, 26, 27, 28],
  cleric: [29, 30, 31, 32],
  chanter: [33, 34, 35, 36],
  brawler: [45, 46, 47, 48],
};

export function normalizeRegion(value) {
  const region = String(value || "").toUpperCase();
  const aliases = { KOREA: "KR", TAIWAN: "TW", GLOBAL: "GLOBAL" };
  const normalized = aliases[region] || region;
  return regions[normalized] ? normalized : null;
}

export function globalSubregion(serverId) {
  const id = String(serverId);
  return /^[12][1-5]\d{2}$/.test(id) ? globalSubregions[id[1]].id : null;
}

export function characterKey(player) {
  return JSON.stringify([
    normalizeRegion(player.region),
    String(player.serverId),
    player.characterId,
  ]);
}

export const validCharacterId = (id) => /^[A-Za-z0-9_+\/-]+={0,2}$/.test(id);

export function characterApiUrl(player, path, extra = {}) {
  const region = normalizeRegion(player.region);
  if (!region || !player.characterId || !Number(player.serverId)) {
    throw new Error("Character region and identifiers are required.");
  }
  const config = regions[region];
  const params = new URLSearchParams({
    lang: config.lang,
    characterId: player.characterId,
    serverId: String(player.serverId),
    ...extra,
  });
  if (region === "GLOBAL") {
    const subregion = globalSubregion(player.serverId);
    if (!subregion) throw new Error("Unknown Global server subregion.");
    params.set("region", subregion);
  }
  return `${config.apiBase}/character/${path}?${params}`;
}

export function normalizeFaction(value) {
  const faction = String(value || "").toLowerCase();
  if (faction === "elyos") return "elyos";
  if (["asmodian", "asmodians", "asmo"].includes(faction)) return "asmodian";
  return null;
}

export function characterSearchUrl(player) {
  const region = normalizeRegion(player.region);
  const faction = normalizeFaction(player.faction);
  if (!region || !faction || !player.characterName || !Number(player.serverId)) return null;
  const config = regions[region];
  const params = new URLSearchParams({
    keyword: player.characterName,
    serverId: String(player.serverId),
    race: faction === "elyos" ? "1" : "2",
    page: "1",
    size: "100",
  });
  if (Object.hasOwn(characterSearchClassIds, player.class))
    params.set("pcId", characterSearchClassIds[player.class].join(","));
  if (region === "GLOBAL") {
    const subregion = globalSubregion(player.serverId);
    if (!subregion) return null;
    params.set("region", subregion);
    params.set("localeInfo", config.lang);
  }
  return `${config.searchBase}?${params}`;
}

export function matchesPlayerFilters(player, config) {
  if (config.region && config.region !== "all" && player.region !== config.region) return false;
  if (
    config.serverId &&
    config.serverId !== "all" &&
    String(player.serverId) !== String(config.serverId)
  )
    return false;
  if (config.race && config.race !== "all") {
    const faction =
      normalizeFaction(player.faction || player.race) ||
      (Number(player.serverId) >= 2000 ? "asmodian" : "elyos");
    if (faction !== normalizeFaction(config.race)) return false;
  }
  if (config.runeFilter && config.runeFilter !== "all") {
    const rune = (player.equipItems || []).find((item) => item.categoryName === "Rune");
    const name = (rune?.itemName || "").toLowerCase();
    if (config.runeFilter === "pve" && !name.includes("clash")) return false;
    if (config.runeFilter === "pvp" && !name.includes("devotion")) return false;
  }
  return true;
}
