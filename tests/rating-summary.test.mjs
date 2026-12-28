import assert from "node:assert/strict";
import { Chess } from "chess.js";
import { bundle, load, suite } from "./harness.mjs";

export default async function run() {
  const s = suite("rating & coach summary");

  const ratingSrc = await bundle("src/rating.ts");
  const {
    BOT_RATINGS, botRating, formatBotRating, estimateRatingFromStats,
    updatePlayerRating, sanitizePlayerRating, sanitizeCoachHistory
  } = load(ratingSrc);

  const i18nSrc = await bundle("src/i18n.ts");
  const ruI18n = load(i18nSrc, { modules: { obsidian: { moment: { locale: () => "ru" } } } });
  const enI18n = load(i18nSrc, { modules: { obsidian: { moment: { locale: () => "en" } } } });

  const summarySrc = await bundle("src/coach-summary.ts");
  const { buildCoachSummary } = load(summarySrc);

  s.check("bot ratings strictly increase from ~250 to ~1650 and labels use ratings instead of 1-10", () => {
    let prev = 0;
    for (let level = 1; level <= 10; level++) {
      const r = botRating(level);
      assert.equal(r, BOT_RATINGS[level]);
      assert.ok(r > prev, `level ${level} rating ${r} should exceed ${prev}`);
      prev = r;
      const ruDesc = ruI18n.describeDifficulty(level);
      const enDesc = enI18n.describeDifficulty(level);
      assert.ok(ruDesc.startsWith(`~${r} —`), `unexpected RU label: ${ruDesc}`);
      assert.ok(enDesc.startsWith(`~${r} —`), `unexpected EN label: ${enDesc}`);
    }
    assert.equal(formatBotRating(1), "~250");
    assert.equal(formatBotRating(6), "~1100");
    assert.equal(formatBotRating(10), "~1650");
    return true;
  });

  s.check("existing per-level statistics seed an honest player rating and incremental updates are reversible", () => {
    const empty = sanitizePlayerRating(undefined, undefined, {}, 5);
    assert.equal(empty.playerRating, null);
    assert.equal(empty.ratedGames, 0);

    const realisticStats = {
      1: { wins: 3, losses: 3, draws: 1 },
      2: { wins: 3, losses: 0, draws: 0 },
      3: { wins: 8, losses: 1, draws: 0 },
      4: { wins: 12, losses: 8, draws: 0 },
      5: { wins: 9, losses: 9, draws: 0 },
      6: { wins: 4, losses: 8, draws: 0 },
      10: { wins: 0, losses: 3, draws: 0 }
    };
    const seeded = estimateRatingFromStats(realisticStats, 6);
    assert.equal(seeded.ratedGames, 72);
    assert.ok(seeded.rating >= 850 && seeded.rating <= 1000, `seeded rating ${seeded.rating} out of expected 850..1000 range`);

    const afterWin = updatePlayerRating(seeded.rating, seeded.ratedGames, 6, "win");
    assert.ok(afterWin.rating > seeded.rating && afterWin.delta > 0);
    assert.equal(afterWin.ratedGames, 73);

    const afterLoss = updatePlayerRating(seeded.rating, seeded.ratedGames, 6, "loss");
    assert.ok(afterLoss.rating < seeded.rating && afterLoss.delta < 0);

    const cleanedHistory = sanitizeCoachHistory([
      { key: "g1", botRating: 1100, gameRating: 1200, accuracy: 82, outcome: "win", tags: ["strongOpening", "bogusTag"] },
      { key: "g1", botRating: 1100, gameRating: 1200, accuracy: 82, outcome: "win", tags: [] },
      { key: "", botRating: 900, gameRating: 900, accuracy: 70, outcome: "loss", tags: [] }
    ]);
    assert.equal(cleanedHistory.length, 1);
    assert.deepEqual(cleanedHistory[0].tags, ["strongOpening"]);
    return true;
  });

  const line = (san, scoreCp = 0, mateIn = null) => ({ san, scoreCp, mateIn });

  s.check("a strong complete win against ~1100 highlights opening, conversion, tactics and realistic rating", () => {
    const chess = new Chess();
    const sans = [
      "e4", "e5", "Nf3", "Nc6", "Bc4", "Bc5", "c3", "Nf6", "d3", "d6",
      "O-O", "O-O", "Nbd2", "a6", "Bb3", "Ba7", "Re1", "Ne7", "Nf1", "Ng6",
      "Ng3", "c6", "d4", "Qc7", "Bg5", "Nd7", "Nh4", "Nxh4", "Bxh4", "Re8",
      "Nf5", "Nf8", "Qg4", "Ng6", "Bf6", "gxf6", "Qh5", "Bxf5", "exf5", "Nf4",
      "Qg4+", "Kh8", "Qh4", "Nd5", "Bxd5", "cxd5", "Qxf6+", "Kg8", "Re3", "Qd8", "Rg3+", "Kf8", "Qg7#"
    ];
    const moves = sans.map(san => chess.move(san));
    const analyses = moves.map((move, i) => {
      if (i < 8 && move.color === "w") {
        return { best: line([move.san], 25), played: line([move.san], 25), quality: "book", lossCp: 0, depth: 4 };
      }
      if (move.san === "Bf6") {
        return { best: line(["Bf6", "gxf6", "Qh5"], 360), played: line(["Bf6", "gxf6", "Qh5"], 360), quality: "great", lossCp: 0, depth: 4 };
      }
      const cp = i >= 34 ? 450 : 40;
      return { best: line([move.san], cp), played: line([move.san], cp - 5), quality: "excellent", lossCp: 5, depth: 4 };
    });

    const summary = buildCoachSummary({
      moves,
      analyses,
      humanColor: "w",
      outcome: "win",
      endReason: "mate",
      botLevel: 6,
      openingName: "Итальянская партия",
      finalFen: chess.fen(),
      locale: "ru"
    });

    assert.equal(summary.tooShortForRating, false);
    assert.ok(summary.accuracy >= 90, `expected high accuracy, got ${summary.accuracy}`);
    assert.ok(summary.gameRating >= 1300 && summary.gameRating <= 1650, `unexpected gameRating ${summary.gameRating}`);
    assert.ok(summary.strengths.some(b => b.moveLabel?.includes("Bf6")), "expected tactical highlight Bf6");
    assert.ok(summary.strengths.some(b => b.text.includes("Итальянская партия")), "expected opening praise");
    assert.ok(summary.improvements[0].text.includes("не нашёл ошибок"));
    return true;
  });

  s.check("low-level resistance caps single-game rating, and too-short games refuse to invent a rating", () => {
    const shortGame = new Chess();
    const shortMoves = ["e4", "e5", "Nf3", "Nc6"].map(san => shortGame.move(san));
    const shortSummary = buildCoachSummary({
      moves: shortMoves,
      analyses: shortMoves.map(m => ({ best: line([m.san], 20), played: line([m.san], 20), quality: "book", depth: 3 })),
      humanColor: "w",
      outcome: "loss",
      endReason: "resign",
      botLevel: 6,
      locale: "ru"
    });
    assert.equal(shortSummary.tooShortForRating, true);
    assert.equal(shortSummary.gameRating, null);

    const easyWin = new Chess();
    const easySans = ["e4", "e5", "Bc4", "Nc6", "Qh5", "Nf6", "Qxf7#", ];
    // Add 3 extra moves before mate so humanMoveCount >= 5
    easyWin.reset();
    const tenPly = ["e4", "e5", "Nf3", "Nc6", "Bc4", "Na5", "Nxe5", "Nxc4", "Nxc4", "Bc5", "Qh5", "Nf6", "Qxc5"].map(s => easyWin.move(s));
    const easySummary = buildCoachSummary({
      moves: tenPly,
      analyses: tenPly.map(m => ({ best: line([m.san], 300), played: line([m.san], 300), quality: "best", lossCp: 0, depth: 3 })),
      humanColor: "w",
      outcome: "win",
      endReason: "mate",
      botLevel: 1, // ~250 bot
      locale: "en"
    });
    assert.equal(easySummary.tooShortForRating, false);
    assert.ok(easySummary.gameRating <= 700, `beating ~250 bot in 7 moves must be resistance-capped, got ${easySummary.gameRating}`);
    return true;
  });

  s.check("detects hanging pieces, missed opportunities, blown leads and recurring habits across games", () => {
    const chess = new Chess();
    const sans = [
      "e4", "e5", "Nf3", "Nc6", "Bc4", "Nf6", "Ng5", "d5", "exd5", "Na5",
      "Bb5+", "c6", "dxc6", "bxc6", "Ba4", "h6", "Nf3", "e4", "Nd4", "Qxd4"
    ];
    const moves = sans.map(san => chess.move(san));
    const analyses = moves.map((m, i) => {
      if (m.color !== "w") return { best: line([m.san], 0), played: line([m.san], 0), quality: "best", depth: 3 };
      if (i === 14) { // 8.Ba4 — pretend human had +320 before
        return { best: line(["Be2"], 320), played: line(["Ba4"], 300), quality: "good", lossCp: 20, depth: 3 };
      }
      if (i === 16) { // 9.Nf3 — missed tactical chance
        return {
          best: line(["Nxf7"], 350),
          played: line(["Nf3"], 40),
          quality: "miss",
          lossCp: 310,
          opportunity: { kind: "advantage", previousSan: "h6", previousBest: line(["Bd6"], -40) },
          depth: 3
        };
      }
      if (i === 18) { // 10.Nd4?? — hangs knight on d4 to Qxd4 along the open d-file
        return {
          best: line(["Qe2"], 0),
          played: line(["Nd4", "Qxd4"], -340),
          quality: "blunder",
          lossCp: 340,
          depth: 3
        };
      }
      return { best: line([m.san], 310), played: line([m.san], 300), quality: "good", lossCp: 10, depth: 3 };
    });

    const priorHistory = [
      { key: "old1", botRating: 1100, gameRating: 900, accuracy: 68, outcome: "loss", tags: ["hangingMaterial"] },
      { key: "old2", botRating: 1100, gameRating: 950, accuracy: 71, outcome: "loss", tags: ["hangingMaterial"] },
      { key: "old3", botRating: 1100, gameRating: 1050, accuracy: 76, outcome: "win", tags: [] }
    ];

    const summary = buildCoachSummary({
      moves,
      analyses,
      humanColor: "w",
      outcome: "loss",
      endReason: "resign",
      botLevel: 6,
      recentHistory: priorHistory,
      finalFen: chess.fen(),
      locale: "ru"
    });

    assert.ok(summary.record?.tags.includes("hangingMaterial"), "expected hangingMaterial tag");
    assert.ok(summary.record?.tags.includes("missedChances"), "expected missedChances tag");
    assert.ok(summary.record?.tags.includes("blownLead"), "expected blownLead tag");
    assert.ok(summary.improvements.some(b => b.moveLabel === "10.Nd4"), "expected 10.Nd4 chip for hung piece");
    assert.ok(summary.improvements.some(b => b.moveLabel === "9.Nf3"), "expected 9.Nf3 chip for missed chance");
    assert.ok(summary.trendNote?.includes("подставленных под бой"), `expected recurring hanging-piece trend, got: ${summary.trendNote}`);
    return true;
  });

  return s.report();
}
