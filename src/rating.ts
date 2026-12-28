import {
  clampDifficulty, MAX_DIFFICULTY, MIN_DIFFICULTY,
  type CoachGameRecord, type CoachTag, type Difficulty, type GameOutcome, type LevelStats
} from "./types";

/**
 * Honest Chess.com Rapid (10+0) rating equivalents for the built-in search
 * profiles. Levels 1–3 have quiescence disabled or frequent random slips;
 * levels 4–6 add capture search and opening theory with occasional inaccuracies;
 * levels 7–10 play the engine's top move from 3 to 6 plies + quiescence.
 */
export const BOT_RATINGS: Record<Difficulty, number> = {
  1: 250,
  2: 400,
  3: 550,
  4: 750,
  5: 900,
  6: 1100,
  7: 1250,
  8: 1400,
  9: 1500,
  10: 1650
};

export const MIN_PLAYER_RATING = 150;
export const MAX_PLAYER_RATING = 1950;
export const PROVISIONAL_GAMES = 5;
export const MAX_COACH_HISTORY = 20;

const VALID_COACH_TAGS = new Set<CoachTag>([
  "strongOpening", "strongMiddlegame", "strongEndgame", "cleanConversion",
  "tacticalFinds", "noBlunders", "resilience", "hangingMaterial",
  "missedThreats", "missedChances", "weakOpening", "weakMiddlegame",
  "weakEndgame", "blownLead", "uncastledKing", "timeout"
]);

export function botRating(level: Difficulty): number {
  return BOT_RATINGS[clampDifficulty(level)];
}

export function formatRating(rating: number, cappedAtTop = false): string {
  return `~${Math.round(rating)}${cappedAtTop ? "+" : ""}`;
}

export function formatBotRating(level: Difficulty): string {
  return formatRating(botRating(level));
}

export function formatRatingDelta(delta: number): string {
  const rounded = Math.round(delta);
  if (rounded > 0) return `+${rounded}`;
  if (rounded < 0) return `−${Math.abs(rounded)}`;
  return "0";
}

export function expectedScore(player: number, opponent: number): number {
  return 1 / (1 + Math.pow(10, (opponent - player) / 400));
}

export function totalGamesInStats(stats: LevelStats): number {
  let total = 0;
  for (let level = MIN_DIFFICULTY; level <= MAX_DIFFICULTY; level++) {
    const record = stats[level as Difficulty];
    if (record) total += record.wins + record.losses + record.draws;
  }
  return total;
}

/**
 * Seeds a player's approximate rating from existing per-level win/loss/draw
 * totals when upgrading an older vault that did not track `playerRating` yet.
 *
 * Per-game expected scores are bounded to [0.08, 0.92] so a few early test
 * resignations at ~250 or experiments at ~1650 cannot overpower dozens of
 * competitive games in the middle of the ladder.
 */
export function estimateRatingFromStats(
  stats: LevelStats,
  fallbackLevel: Difficulty = 5
): { rating: number | null; ratedGames: number } {
  let totalGames = 0;
  let actualScore = 0;
  let weightedOpponent = 0;
  const entries: { opp: number; games: number; score: number }[] = [];

  for (let level = MIN_DIFFICULTY; level <= MAX_DIFFICULTY; level++) {
    const record = stats[level as Difficulty];
    if (!record) continue;
    const games = record.wins + record.losses + record.draws;
    if (games <= 0) continue;
    const opp = BOT_RATINGS[level as Difficulty];
    const score = record.wins + 0.5 * record.draws;
    entries.push({ opp, games, score });
    totalGames += games;
    actualScore += score;
    weightedOpponent += opp * games;
  }

  if (totalGames === 0) return { rating: null, ratedGames: 0 };

  const currentBot = botRating(fallbackLevel);
  const gamesNearCurrent = entries
    .filter(e => e.opp >= currentBot - 400)
    .reduce((s, e) => s + e.games, 0);

  let weightedGames = 0;
  let weightedActual = 0;
  let weightedOppSum = 0;
  const weightedEntries = entries.map(entry => {
    // Once a player has moved up and logged several games near their current
    // bot rating, very old games far down the ladder carry lighter weight.
    const weight = gamesNearCurrent >= 6 && entry.opp < currentBot - 450 ? 0.35 : 1;
    weightedGames += entry.games * weight;
    weightedActual += entry.score * weight;
    weightedOppSum += entry.opp * entry.games * weight;
    return { ...entry, weight };
  });

  const priorAnchor = totalGames >= 3
    ? weightedOppSum / weightedGames
    : currentBot;
  const priorGames = 2;
  const targetScore = weightedActual + 0.5 * priorGames;

  let lo = MIN_PLAYER_RATING;
  let hi = MAX_PLAYER_RATING;
  for (let iter = 0; iter < 40; iter++) {
    const mid = 0.5 * (lo + hi);
    let predicted = priorGames * expectedScore(mid, priorAnchor);
    for (const { opp, games, weight } of weightedEntries) {
      const e = Math.min(0.9, Math.max(0.1, expectedScore(mid, opp)));
      predicted += games * weight * e;
    }
    if (predicted < targetScore) lo = mid;
    else hi = mid;
  }

  const rating = Math.min(MAX_PLAYER_RATING, Math.max(MIN_PLAYER_RATING, Math.round(0.5 * (lo + hi))));
  return { rating, ratedGames: totalGames };
}

/**
 * Applies one finished game to the player's estimated rating.
 * Before the first game, the initial anchor sits near the chosen bot rating
 * (clamped to [350, 1400]) so beginners starting at ~250–400 do not spend
 * twenty games falling down from an arbitrary 1200 default.
 */
export function updatePlayerRating(
  currentRating: number | null,
  ratedGames: number,
  botLevel: Difficulty,
  outcome: GameOutcome
): { rating: number; ratedGames: number; delta: number } {
  const opp = botRating(botLevel);
  const games = Math.max(0, Math.trunc(ratedGames));
  const base = currentRating !== null && Number.isFinite(currentRating)
    ? currentRating
    : Math.min(1400, Math.max(350, opp));
  const score = outcome === "win" ? 1 : outcome === "draw" ? 0.5 : 0;
  const expected = expectedScore(base, opp);
  const k = games < PROVISIONAL_GAMES ? 44 : games < 20 ? 28 : 20;
  const rawDelta = Math.round(k * (score - expected));
  const next = Math.min(MAX_PLAYER_RATING, Math.max(MIN_PLAYER_RATING, Math.round(base + rawDelta)));
  return {
    rating: next,
    ratedGames: games + 1,
    delta: next - Math.round(base)
  };
}

export function sanitizePlayerRating(
  rawRating: unknown,
  rawGames: unknown,
  stats: LevelStats,
  fallbackLevel: Difficulty
): { playerRating: number | null; ratedGames: number } {
  const statsGames = totalGamesInStats(stats);
  const parsedRating = rawRating === null || rawRating === undefined ? null : Math.round(Number(rawRating));
  const parsedGames = Math.round(Number(rawGames));
  if (parsedRating !== null && Number.isFinite(parsedRating) && parsedRating >= MIN_PLAYER_RATING && parsedRating <= MAX_PLAYER_RATING) {
    const games = Number.isFinite(parsedGames) && parsedGames > 0 ? parsedGames : Math.max(1, statsGames);
    return { playerRating: parsedRating, ratedGames: games };
  }
  if (statsGames > 0) {
    const seeded = estimateRatingFromStats(stats, fallbackLevel);
    return { playerRating: seeded.rating, ratedGames: seeded.ratedGames };
  }
  return { playerRating: null, ratedGames: 0 };
}

export function sanitizeCoachHistory(raw: unknown): CoachGameRecord[] {
  if (!Array.isArray(raw)) return [];
  const cleaned: CoachGameRecord[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Partial<CoachGameRecord>;
    if (typeof rec.key !== "string" || !rec.key || seen.has(rec.key)) continue;
    const bot = Math.round(Number(rec.botRating));
    const acc = Math.round(Number(rec.accuracy));
    if (!Number.isFinite(bot) || bot < 100 || bot > 2500) continue;
    if (!Number.isFinite(acc) || acc < 0 || acc > 100) continue;
    if (rec.outcome !== "win" && rec.outcome !== "loss" && rec.outcome !== "draw") continue;
    const gameRating = rec.gameRating === null || rec.gameRating === undefined
      ? null
      : Number.isFinite(Number(rec.gameRating))
        ? Math.min(2000, Math.max(150, Math.round(Number(rec.gameRating))))
        : null;
    const tags = Array.isArray(rec.tags)
      ? [...new Set(rec.tags.filter((tag): tag is CoachTag => typeof tag === "string" && VALID_COACH_TAGS.has(tag as CoachTag)))]
      : [];
    seen.add(rec.key);
    cleaned.push({ key: rec.key.slice(0, 140), botRating: bot, gameRating, accuracy: acc, outcome: rec.outcome, tags });
  }
  return cleaned.slice(-MAX_COACH_HISTORY);
}
