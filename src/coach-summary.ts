import { Chess, type Color, type Move, type PieceSymbol } from "chess.js";
import type { AnalysisLine, MoveQuality, PositionAnalysis } from "./engine-analysis";
import { botRating, formatRating } from "./rating";
import type { CoachGameRecord, CoachTag, Difficulty, GameOutcome } from "./types";

export type GameEndReason =
  | "mate"
  | "resign"
  | "timeout"
  | "stalemate"
  | "repetition"
  | "insufficient"
  | "fifty"
  | "draw";

export type GamePhase = "opening" | "middlegame" | "endgame";

export interface CoachBullet {
  text: string;
  /** 1-based ply in game history so clicking jumps the board directly to that move. */
  ply?: number;
  moveLabel?: string;
}

export interface PhaseBreakdown {
  phase: GamePhase;
  label: string;
  accuracy: number;
  moves: number;
}

export interface CoachSummary {
  humanMoveCount: number;
  accuracy: number | null;
  gameRating: number | null;
  ratingCappedAtTop: boolean;
  tooShortForRating: boolean;
  headline: string;
  phases: PhaseBreakdown[];
  strengths: CoachBullet[];
  improvements: CoachBullet[];
  trendNote: string | null;
  record: CoachGameRecord | null;
}

export interface CoachSummaryInput {
  moves: Move[];
  analyses: PositionAnalysis[];
  humanColor: Color;
  outcome: GameOutcome;
  endReason: GameEndReason;
  botLevel: Difficulty;
  openingName?: string | null;
  recentHistory?: readonly CoachGameRecord[];
  finalFen?: string;
  locale: "en" | "ru";
}

const MATERIAL_POINTS: Record<PieceSymbol, number> = {
  p: 1,
  n: 3,
  b: 3,
  r: 5,
  q: 9,
  k: 0
};

function formatPlyMove(move: Move): string {
  const num = move.before.split(" ")[5] ?? "1";
  return `${num}${move.color === "w" ? "." : "…"}${move.san}`;
}

function lineToCp(line: AnalysisLine): number {
  if (line.mateIn !== null) {
    if (line.mateIn > 0) return Math.max(900, 1200 - line.mateIn * 15);
    if (line.mateIn < 0) return Math.min(-900, -1200 + Math.abs(line.mateIn) * 15);
    return 0;
  }
  if (line.scoreCp !== null) {
    return Math.max(-1200, Math.min(1200, line.scoreCp));
  }
  return 0;
}

function lineWinProb(line: AnalysisLine): number {
  if (line.mateIn !== null) {
    if (line.mateIn > 0) return 1 - Math.min(0.03, (line.mateIn - 1) * 0.003);
    if (line.mateIn < 0) return Math.min(0.03, (Math.abs(line.mateIn) - 1) * 0.003);
    return 0.5;
  }
  if (line.scoreCp !== null) {
    return 1 / (1 + Math.exp(-0.00368208 * line.scoreCp));
  }
  return 0.5;
}

function detectPhase(fen: string): GamePhase {
  const parts = fen.split(" ");
  const placement = parts[0] ?? "";
  const moveNum = Number(parts[5]) || 1;
  let nonPawnMaterial = 0;
  for (let i = 0; i < placement.length; i++) {
    const ch = placement[i].toLowerCase();
    if (ch === "n" || ch === "b") nonPawnMaterial += 3;
    else if (ch === "r") nonPawnMaterial += 5;
    else if (ch === "q") nonPawnMaterial += 9;
  }
  if (nonPawnMaterial <= 24) return "endgame";
  if (moveNum <= 10) return "opening";
  return "middlegame";
}

function phaseName(phase: GamePhase, ru: boolean): string {
  if (phase === "opening") return ru ? "Дебют" : "Opening";
  if (phase === "middlegame") return ru ? "Миттельшпиль" : "Middlegame";
  return ru ? "Эндшпиль" : "Endgame";
}

interface HumanEntry {
  ply: number;
  move: Move;
  label: string;
  analysis: PositionAnalysis;
  quality: MoveQuality;
  phase: GamePhase;
  winLoss: number;
  accuracy: number;
  beforeCp: number;
  afterCp: number;
}

function isHangingRefutation(move: Move, analysis: PositionAnalysis): boolean {
  const played = analysis.played?.san;
  if (!played || played.length < 2) return false;
  try {
    const board = new Chess(move.after);
    const reply = board.move(played[1]);
    if (!reply.captured) return false;
    const lost = MATERIAL_POINTS[reply.captured];
    const gainedOnMove = move.captured ? MATERIAL_POINTS[move.captured] : 0;
    if (played.length >= 3) {
      const follow = board.move(played[2]);
      if (follow.captured && follow.to === reply.to) {
        const recovered = MATERIAL_POINTS[follow.captured];
        return gainedOnMove + recovered < lost && (analysis.lossCp ?? 200) >= 140;
      }
    }
    return lost > gainedOnMove || (lost >= 1 && (analysis.lossCp ?? 200) >= 130);
  } catch {
    return false;
  }
}

function isTacticalThreatRefutation(analysis: PositionAnalysis, winLoss: number): boolean {
  const played = analysis.played;
  if (!played) return false;
  if (played.mateIn !== null && played.mateIn < 0 && (analysis.best.mateIn === null || analysis.best.mateIn >= 0)) {
    return true;
  }
  const reply = played.san[1] ?? "";
  if (reply.endsWith("#")) return true;
  if (reply.endsWith("+") && winLoss >= 0.16) return true;
  return false;
}

function pickRecurringTrend(
  history: readonly CoachGameRecord[],
  currentTags: readonly CoachTag[],
  botElo: number,
  ru: boolean
): string | null {
  if (history.length < 4) return null;
  const recent = history.slice(-10);
  const weaknessAdvice: readonly [CoachTag, string, string][] = [
    [
      "hangingMaterial",
      "Тенденция последних партий: чаще всего очки уходят на подставленных под бой фигурах — перед ходом проверяйте все ответные взятия.",
      "Recent pattern: most points slip away on hanging pieces — pause before each move to check your opponent's captures."
    ],
    [
      "missedThreats",
      "Тенденция последних партий: нередко пропускаются шахи и вилки соперника — обращайте внимание на форсированные ответы бота.",
      "Recent pattern: opponent checks and tactical threats often slip through — scan the bot's forcing replies first."
    ],
    [
      "missedChances",
      "Тенденция последних партий: бот регулярно даёт тактические шансы, которые остаются незамеченными — ищите шахи и взятия после его неточностей.",
      "Recent pattern: missed tactical chances come up often — look for checks and captures whenever the bot makes a loose move."
    ],
    [
      "blownLead",
      "Тенденция последних партий: вы часто переигрываете бота, но выпускаете перевес — в выигранной позиции упрощайте игру разменами фигур.",
      "Recent pattern: you often build winning positions and let them slip — trade pieces to simplify once clearly ahead."
    ],
    [
      "weakOpening",
      "Тенденция последних партий: трудности начинаются уже в дебюте — фокусируйтесь на борьбе за центр, выводе лёгких фигур и ранней рокировке.",
      "Recent pattern: trouble starts in the opening — focus on center control, minor-piece development, and early castling."
    ],
    [
      "weakEndgame",
      "Тенденция последних партий: основные потери приходятся на эндшпиль — чаще ведите короля в центр и берегите пешки.",
      "Recent pattern: endgames cost the most points — centralize your king early and guard against outside passed pawns."
    ]
  ];

  let topMatch: { advice: string; count: number } | null = null;
  for (const [tag, ruText, enText] of weaknessAdvice) {
    const count = recent.filter(g => g.tags.includes(tag)).length;
    const threshold = Math.max(3, Math.ceil(recent.length * 0.45));
    if (count >= threshold && (currentTags.includes(tag) || count >= Math.ceil(recent.length * 0.6))) {
      if (!topMatch || count > topMatch.count) {
        topMatch = { advice: ru ? ruText : enText, count };
      }
    }
  }
  if (topMatch) return topMatch.advice;

  const atOrAbove = recent.filter(g => g.botRating >= botElo && g.gameRating !== null);
  if (atOrAbove.length >= 4) {
    const wins = atOrAbove.filter(g => g.outcome === "win").length;
    const avgPerf = atOrAbove.reduce((s, g) => s + (g.gameRating ?? 0), 0) / atOrAbove.length;
    if (wins / atOrAbove.length >= 0.75 && avgPerf >= botElo + 140) {
      return ru
        ? `По последним партиям вы уверенно переигрываете уровень ${formatRating(botElo)} — можно смело повышать рейтинг бота.`
        : `Across recent games you are consistently outplaying ${formatRating(botElo)} — consider raising the bot's rating.`;
    }
  }

  return null;
}

export function buildCoachSummary(input: CoachSummaryInput): CoachSummary {
  const {
    moves, analyses, humanColor, outcome, endReason, botLevel,
    openingName = null, recentHistory = [], finalFen = "", locale
  } = input;
  const ru = locale === "ru";
  const botElo = botRating(botLevel);

  const entries: HumanEntry[] = [];
  for (let i = 0; i < moves.length && i < analyses.length; i++) {
    const move = moves[i];
    if (move.color !== humanColor) continue;
    const analysis = analyses[i];
    if (!analysis) continue;
    const quality: MoveQuality = analysis.quality ?? "good";
    const exactMatch = quality === "book" || quality === "forced"
      || !analysis.played || analysis.best.san[0] === analysis.played.san[0];
    const winLoss = exactMatch ? 0 : Math.max(0, lineWinProb(analysis.best) - lineWinProb(analysis.played!));
    const accuracy = exactMatch
      ? 100
      : Math.max(0, Math.min(100, 103.1668 * Math.exp(-4.354 * winLoss) - 3.1669));
    const beforeCp = lineToCp(analysis.best);
    const afterCp = analysis.played ? lineToCp(analysis.played) : beforeCp;
    entries.push({
      ply: i + 1,
      move,
      label: formatPlyMove(move),
      analysis,
      quality,
      phase: detectPhase(move.before),
      winLoss,
      accuracy,
      beforeCp,
      afterCp
    });
  }

  const humanMoveCount = entries.length;
  if (humanMoveCount === 0) {
    return {
      humanMoveCount: 0,
      accuracy: null,
      gameRating: null,
      ratingCappedAtTop: false,
      tooShortForRating: true,
      headline: ru
        ? "Партия завершилась без ваших ходов — оценить игру пока нельзя."
        : "The game ended before you made a move — not enough play to rate.",
      phases: [],
      strengths: [],
      improvements: [],
      trendNote: null,
      record: null
    };
  }

  const meanAcc = entries.reduce((sum, e) => sum + e.accuracy, 0) / humanMoveCount;
  const harmAcc = humanMoveCount / entries.reduce((sum, e) => sum + 1 / Math.max(15, e.accuracy), 0);
  const accuracy = Math.round(0.6 * meanAcc + 0.4 * harmAcc);

  const phases: PhaseBreakdown[] = [];
  const phaseStats: Partial<Record<GamePhase, { accuracy: number; moves: number; errors: number }>> = {};
  for (const phase of ["opening", "middlegame", "endgame"] as const) {
    const bucket = entries.filter(e => e.phase === phase);
    if (!bucket.length) continue;
    const avg = Math.round(bucket.reduce((s, e) => s + e.accuracy, 0) / bucket.length);
    const errors = bucket.filter(e => e.quality === "mistake" || e.quality === "blunder" || e.quality === "miss").length;
    phaseStats[phase] = { accuracy: avg, moves: bucket.length, errors };
    if (bucket.length >= 2) {
      phases.push({ phase, label: phaseName(phase, ru), accuracy: avg, moves: bucket.length });
    }
  }

  const matedEarly = humanMoveCount < 5 && outcome === "loss" && endReason === "mate";
  const tooShortForRating = humanMoveCount < 5 && !matedEarly;
  let gameRating: number | null = null;
  let ratingCappedAtTop = false;

  const bookCount = entries.filter(e => e.quality === "book").length;
  const blunders = entries.filter(e => e.quality === "blunder");
  const mistakes = entries.filter(e => e.quality === "mistake");
  const inaccuracies = entries.filter(e => e.quality === "inaccuracy");
  const misses = entries.filter(e => e.quality === "miss");

  if (matedEarly) {
    gameRating = Math.min(botElo, 300);
  } else if (!tooShortForRating) {
    const active = entries.filter(e => e.quality !== "book" && e.quality !== "forced");
    const sample = active.length > 0 ? active : entries;
    const meanLoss = sample.reduce((s, e) => s + e.winLoss, 0) / sample.length;
    const blunderRate = blunders.length / humanMoveCount;
    const effectiveLoss = meanLoss + blunderRate * 0.045;
    const qualityRating = 1750 * Math.exp(-6.8 * effectiveLoss) + 120 + (bookCount >= 3 ? 25 : 0);

    let anchor: number;
    let cap: number;
    let floor: number;
    if (outcome === "win") {
      anchor = botElo + 200;
      cap = botElo + (humanMoveCount >= 16 && accuracy >= 86 ? 550 : 450);
      floor = endReason === "mate" ? Math.max(250, botElo - 100) : 250;
    } else if (outcome === "draw") {
      anchor = botElo;
      cap = botElo + 250;
      floor = Math.max(250, botElo - 200);
    } else {
      const lastCp = entries[entries.length - 1]?.afterCp ?? -300;
      const earlyResignPenalty = endReason === "resign" && lastCp > -80 ? 80 : 0;
      anchor = Math.max(200, botElo - 200 - earlyResignPenalty);
      cap = botElo + 50;
      floor = 200;
    }

    const raw = 0.72 * qualityRating + 0.28 * anchor - (outcome === "loss" && endReason === "timeout" ? 30 : 0);
    const clamped = Math.max(floor, Math.min(1650, cap, raw));
    ratingCappedAtTop = raw >= 1625 && cap >= 1650;
    gameRating = Math.max(200, Math.min(1650, Math.round(clamped / 50) * 50));
  }

  let headline: string;
  if (tooShortForRating) {
    headline = ru
      ? `Партия слишком короткая (${humanMoveCount} ${humanMoveCount === 1 ? "ход" : "хода"}) для честной оценки уровня · точность ${accuracy}%.`
      : `Game too short (${humanMoveCount} ${humanMoveCount === 1 ? "move" : "moves"}) for a reliable rating · ${accuracy}% accuracy.`;
  } else {
    const ratingStr = formatRating(gameRating!, ratingCappedAtTop);
    headline = ru
      ? `Эту партию вы сыграли примерно на ${ratingStr} · точность ${accuracy}% (соперник ${formatRating(botElo)}).`
      : `You played this game at roughly ${ratingStr} · ${accuracy}% accuracy (against ${formatRating(botElo)}).`;
  }

  const tags: CoachTag[] = [];
  const strengths: CoachBullet[] = [];
  const improvements: CoachBullet[] = [];

  // ——— Strengths detection ———
  const highlights = entries.filter(e =>
    e.quality === "brilliant" || e.quality === "great" || e.quality === "onlyGood"
  );
  if (highlights.length > 0) {
    const rank = (q: MoveQuality) => q === "brilliant" ? 3 : q === "great" ? 2 : 1;
    const star = [...highlights].sort((a, b) => rank(b.quality) - rank(a.quality))[0];
    tags.push("tacticalFinds");
    strengths.push({
      text: star.quality === "brilliant"
        ? (ru ? "Блестящая тактическая жертва — украшение партии:" : "Brilliant tactical sacrifice:")
        : star.quality === "great"
          ? (ru ? "Отличное чутьё на переломный момент — нашли сильный ход" : "Sharp sense for the turning point — found")
          : (ru ? "Точный расчёт в критический момент — нашли единственную защиту" : "Found the only holding move under pressure:"),
      ply: star.ply,
      moveLabel: star.label
    });
  }

  const openStat = phaseStats.opening;
  const openingEntries = entries.filter(e => e.phase === "opening");
  const lastOpeningCp = openingEntries[openingEntries.length - 1]?.afterCp ?? 0;
  if (openStat && openStat.moves >= 3 && openStat.accuracy >= 82 && openStat.errors === 0 && lastOpeningCp >= -55) {
    tags.push("strongOpening");
    strengths.push({
      text: openingName
        ? (ru
          ? `Уверенный дебют (${openingName}): грамотно вывели фигуры и вышли из начала без проблем.`
          : `Solid opening (${openingName}): clean development into a healthy position.`)
        : (ru
          ? `Хороший дебют (точность ${openStat.accuracy}%): аккуратное развитие без ранних потерь.`
          : `Sound opening play (${openStat.accuracy}% accuracy): smooth development with no early slips.`)
    });
  }

  const firstWinningIdx = entries.findIndex(e => e.afterCp >= 280);
  if (
    outcome === "win" && firstWinningIdx >= 0 && entries.length - firstWinningIdx >= 3 &&
    entries.slice(firstWinningIdx).every(e => e.quality !== "blunder" && e.afterCp >= 100)
  ) {
    tags.push("cleanConversion");
    strengths.push({
      text: ru
        ? "Уверенная реализация: получив решающий перевес, спокойно довели партию до победы без контригры."
        : "Clean conversion: once clearly ahead, you closed out the game without allowing counterplay."
    });
  }

  const minHumanCp = Math.min(...entries.map(e => Math.min(e.beforeCp, e.afterCp)));
  if ((outcome === "win" && minHumanCp <= -240) || (outcome === "draw" && minHumanCp <= -320)) {
    tags.push("resilience");
    strengths.push({
      text: ru
        ? "Упорная защита: не сдались в тяжёлой позиции и сумели переломить игру."
        : "Defensive resilience: you hung tough in a losing position and turned the game around."
    });
  }

  const endStat = phaseStats.endgame;
  if (strengths.length < 3 && endStat && endStat.moves >= 3 && endStat.accuracy >= 84 &&
      !entries.some(e => e.phase === "endgame" && e.quality === "blunder")) {
    tags.push("strongEndgame");
    strengths.push({
      text: ru
        ? `Точный эндшпиль (точность ${endStat.accuracy}%): грамотная техника в концовке.`
        : `Accurate endgame play (${endStat.accuracy}% accuracy) in the final phase.`
    });
  }

  const midStat = phaseStats.middlegame;
  if (strengths.length < 3 && midStat && midStat.moves >= 4 && midStat.accuracy >= 82 &&
      !entries.some(e => e.phase === "middlegame" && e.quality === "blunder")) {
    tags.push("strongMiddlegame");
    strengths.push({
      text: ru
        ? `Крепкий миттельшпиль (точность ${midStat.accuracy}%): уверенные решения в сложной борьбе.`
        : `Steady middlegame (${midStat.accuracy}% accuracy): good decisions in complex positions.`
    });
  }

  if (strengths.length < 3 && blunders.length === 0 && humanMoveCount >= 8) {
    tags.push("noBlunders");
    strengths.push({
      text: ru
        ? "Игра без грубых зевков: за всю партию не было ни одного хода «??»."
        : "Blunder-free discipline: not a single gross blunder across the game."
    });
  }

  if (strengths.length === 0) {
    const goodMove = [...entries]
      .filter(e => e.quality === "best" || e.quality === "excellent" || e.quality === "book")
      .sort((a, b) => (b.phase !== "opening" ? 1 : 0) - (a.phase !== "opening" ? 1 : 0) || b.ply - a.ply)[0];
    if (goodMove) {
      strengths.push({
        text: ru
          ? "По ходу партии были хорошие точные решения — например,"
          : "You found accurate moves along the way, such as",
        ply: goodMove.ply,
        moveLabel: goodMove.label
      });
    } else {
      strengths.push({
        text: ru
          ? "Хороший материал для практики — разбор ключевых ошибок ниже подскажет, где усилить игру."
          : "Useful practice game — checking the key turning points below will quickly sharpen your play."
      });
    }
  }

  // ——— Weaknesses / improvements detection ———
  const majorErrors = [...blunders, ...mistakes];
  const hangingErrors = majorErrors.filter(e => isHangingRefutation(e.move, e.analysis));
  const threatErrors = majorErrors.filter(e => !hangingErrors.includes(e) && isTacticalThreatRefutation(e.analysis, e.winLoss));

  if (hangingErrors.length > 0) {
    const worst = [...hangingErrors].sort((a, b) => b.winLoss - a.winLoss)[0];
    tags.push("hangingMaterial");
    improvements.push({
      text: hangingErrors.length > 1
        ? (ru
          ? `Подставленные фигуры или невыгодные размены (${hangingErrors.length}): проверяйте ответные взятия, как после`
          : `Hanging pieces or losing trades (${hangingErrors.length}): check opponent captures after moves like`)
        : (ru
          ? "Оставили материал под боем — стоило проверить ответное взятие соперника после"
          : "Left material open to an immediate capture after"),
      ply: worst.ply,
      moveLabel: worst.label
    });
  }

  if (threatErrors.length > 0) {
    const worst = [...threatErrors].sort((a, b) => b.winLoss - a.winLoss)[0];
    tags.push("missedThreats");
    improvements.push({
      text: ru
        ? "Пропущенный шах или матовая угроза соперника — обратите внимание на форсированный ответ после"
        : "Overlooked a dangerous check or mating threat — watch the bot's forcing reply after",
      ply: worst.ply,
      moveLabel: worst.label
    });
  }

  if (misses.length > 0 && improvements.length < 3) {
    const priority = (e: HumanEntry) =>
      e.analysis.opportunity?.kind === "mate" ? 3 : e.analysis.opportunity?.kind === "advantage" ? 2 : 1;
    const worstMiss = [...misses].sort((a, b) => priority(b) - priority(a) || b.winLoss - a.winLoss)[0];
    tags.push("missedChances");
    improvements.push({
      text: misses.length > 1
        ? (ru
          ? `Упущенные тактические шансы (${misses.length}): бот ошибался и давал перевес, особенно на ходу`
          : `Missed tactical opportunities (${misses.length}) when the bot slipped, notably at`)
        : (ru
          ? "Упущенный тактический шанс наказать ошибку бота на ходу"
          : "Missed a tactical chance to punish the bot's slip at"),
      ply: worstMiss.ply,
      moveLabel: worstMiss.label
    });
  }

  const winningTurns = entries.filter(e => e.beforeCp >= 280 || e.afterCp >= 280).length;
  if (outcome !== "win" && winningTurns >= 2 && improvements.length < 3) {
    tags.push("blownLead");
    improvements.push({
      text: ru
        ? "Реализация перевеса: у вас была выигранная позиция, но инициативу не удалось удержать до конца."
        : "Converting a lead: you built a winning advantage, but let it slip away later."
    });
  }

  if (openStat && (openStat.errors >= 2 || (openStat.moves >= 3 && openStat.accuracy < 65))) {
    tags.push("weakOpening");
    if (improvements.length < 3) {
      improvements.push({
        text: ru
          ? "Потери в дебюте: старайтесь быстрее выводить коней и слонов к центру и не откладывать рокировку."
          : "Opening difficulties: focus on developing knights and bishops toward the center and castling early."
      });
    }
  } else {
    const castled = entries.some(e => e.move.isKingsideCastle() || e.move.isQueensideCastle());
    const standardStart = moves[0]?.before.startsWith("rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR") ?? false;
    if (!castled && standardStart && humanMoveCount >= 14 && majorErrors.length >= 2) {
      tags.push("uncastledKing");
      if (improvements.length < 3) {
        improvements.push({
          text: ru
            ? "Безопасность короля: король остался без рокировки, что дало сопернику лишние зацепки для атаки."
            : "King safety: leaving your king uncastled gave the bot easier attacking targets."
        });
      }
    }
  }

  if (endStat && endStat.moves >= 3 && endStat.accuracy < 68 && endStat.errors >= 1) {
    tags.push("weakEndgame");
    if (improvements.length < 3) {
      improvements.push({
        text: ru
          ? `Ошибки в эндшпиле (точность ${endStat.accuracy}%): активнее подключайте короля и следите за проходными пешками.`
          : `Endgame slips (${endStat.accuracy}% accuracy): activate your king early and calculate pawn races carefully.`
      });
    }
  }

  if (endReason === "timeout") {
    tags.push("timeout");
    if (improvements.length < 3) {
      improvements.push({
        text: ru
          ? "Контроль времени: закончилось время на часах — в сложных позициях выбирайте простые крепкие ходы без долгих пауз."
          : "Time management: your flag fell — aim for practical, solid moves instead of burning all your clock in one spot."
      });
    }
  }

  if (improvements.length === 0 && majorErrors.length > 0) {
    const worst = [...majorErrors].sort((a, b) => b.winLoss - a.winLoss)[0];
    if (worst.phase === "middlegame") tags.push("weakMiddlegame");
    improvements.push({
      text: ru
        ? "Потеря позиции на расчёте вариантов — самый чувствительный промах случился на ходу"
        : "Positional or calculation slip — the costliest turn was",
      ply: worst.ply,
      moveLabel: worst.label
    });
  }

  if (improvements.length === 0 && inaccuracies.length > 0) {
    const worstInacc = [...inaccuracies].sort((a, b) => b.winLoss - a.winLoss)[0];
    improvements.push({
      text: ru
        ? "Серьёзных промахов не было — лишь небольшие позиционные неточности, например"
        : "No major mistakes — only small positional inaccuracies, such as",
      ply: worstInacc.ply,
      moveLabel: worstInacc.label
    });
  }

  if (improvements.length === 0) {
    improvements.push({
      text: ru
        ? "Движок не нашёл ошибок в ваших ходах — отличная цельная партия! Можно попробовать повысить рейтинг бота."
        : "The engine found no errors in your moves — a clean, complete game! Consider raising the bot's rating."
    });
  }

  const recordKey = finalFen ? `${finalFen}|${moves.length}|${humanColor}` : "";
  const record: CoachGameRecord | null = !tooShortForRating && recordKey
    ? {
      key: recordKey,
      botRating: botElo,
      gameRating,
      accuracy,
      outcome,
      tags: [...new Set(tags)]
    }
    : null;

  const priorWithoutCurrent = record
    ? recentHistory.filter(item => item.key !== record.key)
    : recentHistory;
  const combinedHistory = record ? [...priorWithoutCurrent, record] : priorWithoutCurrent;
  const trendNote = pickRecurringTrend(combinedHistory, tags, botElo, ru);

  return {
    humanMoveCount,
    accuracy,
    gameRating,
    ratingCappedAtTop,
    tooShortForRating,
    headline,
    phases,
    strengths: strengths.slice(0, 3),
    improvements: improvements.slice(0, 3),
    trendNote,
    record
  };
}
