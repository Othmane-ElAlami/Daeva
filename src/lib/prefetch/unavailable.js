// Keep the original allowance while a refresh is still building its sample.
// Going beyond 25 requires three complete builds for each omission. This
// permits at most 33 omissions for a top-100 population.
const BASE_OMISSION_LIMIT = 25;
export const MAX_CONSECUTIVE_UNAVAILABLE = 5;

export function populationOmissionLimit(processedCount, adaptive = true) {
  return adaptive
    ? Math.max(BASE_OMISSION_LIMIT, Math.floor(processedCount / 3))
    : BASE_OMISSION_LIMIT;
}

export const UNAVAILABLE_CODES = [
  "PROFILE_NOT_FOUND",
  "PROFILE_UNAVAILABLE",
  "PROFILE_IDENTITY_MISMATCH",
  "STATS_UNAVAILABLE",
  "EQUIPMENT_UNAVAILABLE",
  "ITEM_UNAVAILABLE",
];

export function unavailableCode(error) {
  // A failed proxy must not disguise an official rate limit, authentication
  // error or transport outage as a skippable missing profile/item.
  if (error?.officialFailure && !unavailableCode(error.officialFailure)) return null;
  if (error?.status === 404) return "PROFILE_NOT_FOUND";
  return UNAVAILABLE_CODES.includes(error?.code) ? error.code : null;
}

export function unavailableStreak(continuation) {
  const omitted = continuation?.sourceMeta?.unavailablePlayers || [];
  let count = 0;
  for (let index = omitted.length - 1; index >= 0; index--) {
    if (omitted[index].preparedBuildCount !== continuation.processedCount) break;
    count++;
  }
  return count;
}
