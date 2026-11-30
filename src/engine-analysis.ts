import { Chess, type Move } from "chess.js";
import { asEngineBoard } from "./engine-board";
import { bookMoves } from "./opening-book";
import { analyzeRoot, ensureExactLine, MATE_SCORE, PIECE_VALUE } from "./search";
import type { RootAnalysis, SearchMove } from "./search";
import type { MoveError } from "./types";

export type MoveQuality = "brilliant" | "book" | "forced" | "onlyGood" | "great" | "miss" | "best" | "excellent" | "good" | "inaccuracy" | "mistake" | "blunder";

export interface AnalysisLine {
  /** Up to three legal plies, starting with the move being evaluated. */
  san: string[];
  /** Positive favors the player to move in the original position. */
  scoreCp: number | null;
  /** Signed moves to mate, using the same perspective as scoreCp. */
  mateIn: number | null;
}

export interface PositionAnalysis {
  best: AnalysisLine;
  played?: AnalysisLine;
  /** Strongest other legal continuation, supplied to explain an only-good move. */
  alternative?: AnalysisLine;
  /** The previous move created the opportunity. previousBest starts one
   * ply earlier and is scored from that opponent's perspective. */
  opportunity?: { kind: "mate" | "advantage" | "save"; previousSan: string; previousBest: AnalysisLine };
  quality?: MoveQuality;
  /** Defined only when both evaluations are measured in centipawns. */
  lossCp?: number;
  depth: number;
}

export interface AnalysisRequest {
  type: "analyze";
  id: number;
  fen: string;
  /** Starting position for sanHistory, if it differs from the standard setup. */
  startFen?: string;
  sanHistory?: string[];
  playedSan?: string;
}

export type AnalysisResponse = { id: number; ok: true; analysis: PositionAnalysis } | MoveError;

function describeLine(fen: string, line: { moves: SearchMove[]; score: number }): AnalysisLine {
  const board = new Chess(fen);
  const san = line.moves.map(move => board.move(move).san);
  if (Math.abs(line.score) > MATE_SCORE - 1000) {
    const movesToMate = Math.ceil((MATE_SCORE - Math.abs(line.score)) / 2);
    return { san, scoreCp: null, mateIn: Math.sign(line.score) * movesToMate };
  }
  return { san, scoreCp: line.score, mateIn: null };
}

function classify(best: AnalysisLine, played: AnalysisLine, lossCp?: number): MoveQuality {
  if (best.san[0] === played.san[0]) return "best";
  if (lossCp !== undefined) {
    if (lossCp === 0) return "best";
    if (lossCp <= 25) return "excellent";
    if (lossCp < 70) return "good";
    if (lossCp < 150) return "inaccuracy";
    if (lossCp < 300) return "mistake";
    return "blunder";
  }
  if (best.mateIn !== null && played.mateIn !== null) {
    if (best.mateIn === played.mateIn) return "best";
    // Neither delaying a forced win nor a shorter loss in a position already
    // facing forced mate gives away a new result.
    return Math.sign(best.mateIn) === Math.sign(played.mateIn) ? "good" : "blunder";
  }
  if (played.mateIn !== null && played.mateIn < 0) return "blunder";
  // Missing the engine's mate while keeping a queen-sized advantage is much
  // less consequential than handing the entire advantage back.
  if ((played.scoreCp ?? 0) >= 500) return "inaccuracy";
  return (played.scoreCp ?? 0) <= -150 ? "blunder" : "mistake";
}

/** Recognize a concrete sacrifice in the displayed best-defence line. The
 * opponent must accept real material and the continuation must demonstrate
 * why giving it up works. A shallow positional bonus alone is insufficient. */
function isBrilliant(move: Move, line: AnalysisLine, score: number, runnerUp: number): boolean {
  const mates = score >= MATE_SCORE - 1000;
  if (move.piece === "p" || move.piece === "k" || line.san.length < 3 ||
      score < 0 || score - runnerUp < 150 || runnerUp >= (mates ? 500 : 300)) return false;
  const offered = PIECE_VALUE[move.piece] - (move.captured ? PIECE_VALUE[move.captured] : 0);
  if (offered < 150) return false;

  const board = new Chess(move.after);
  const reply = board.move(line.san[1]);
  if (reply.to !== move.to || reply.captured !== move.piece) return false;
  // Trading the piece straight back on the same square is an ordinary
  // exchange, even if it was the only move that preserved the advantage.
  if (PIECE_VALUE[reply.piece] > offered - 150 &&
      board.moves({ verbose: true }).some(m => m.to === reply.to && m.captured)) return false;

  const payoff = board.move(line.san[2]);
  if (board.isCheckmate()) return true;
  if (board.isDraw() || !payoff.captured || payoff.to === reply.to ||
      PIECE_VALUE[payoff.captured] < offered + 100) return false;
  // Material on another square must actually be won. Don't award a sacrifice
  // for grabbing a defended queen with a queen that can be recaptured.
  return !board.moves({ verbose: true }).some(m => m.to === payoff.to && m.captured);
}

/** Scores are from the mover's perspective. Since every root is searched
 * with a full window, a losing runner-up bounds every lower alternative. */
function isOnlyGood(score: number, runnerUp: number, depth: number): boolean {
  if (score < -50 || depth < 2) return false;
  if (runnerUp < -MATE_SCORE + 1000) return true;
  // Require an extra completed ply when the case rests on a positional
  // estimate rather than a mating line. Small evaluation swings are common.
  return depth >= 3 && runnerUp <= -400 && score - runnerUp >= 400;
}

// Reviews visit adjacent roots in order. Keep a handful in this worker so
// checking the previous move normally reuses the already completed search.
// A FEN alone cannot distinguish histories with different repetition counts.
const recentRoots = new Map<string, RootAnalysis>();

function rankedPosition(chess: Chess): RootAnalysis {
  const counts = asEngineBoard(chess)._positionCount;
  const key = chess.fen() + "|" + Array.from(counts, ([hash, n]) => hash.toString(16) + ":" + n).join(",");
  const cached = recentRoots.get(key);
  if (cached) return cached;
  const root = analyzeRoot(chess);
  if (recentRoots.size >= 8) recentRoots.delete(recentRoots.keys().next().value);
  recentRoots.set(key, root);
  return root;
}

function matchesMove(line: RootAnalysis["lines"][number], move: Move): boolean {
  const first = line.moves[0];
  return first.from === move.from && first.to === move.to && first.promotion === move.promotion;
}

function gradeOpportunity(chess: Chess, root: RootAnalysis, score: number, result: PositionAnalysis): void {
  const best = root.lines[0].score;
  const takesChance = best - score <= 25;
  // Several replies can convert the very same turning point. For a miss,
  // however, the move actually played must give the opportunity back.
  if (root.depth < 2 || best < -40 || (!takesChance && (score > 125 || best - score < 180))) return;
  const previous = chess.undo();
  if (!previous) return;
  try {
    const before = rankedPosition(chess);
    if (before.depth < 2) return;
    const actual = before.lines.find(line => matchesMove(line, previous));
    if (!actual) return;
    ensureExactLine(chess, before, actual);
    // Both searches must see the chance. Negate the older scores so all
    // three refer to the player who is now replying.
    const prior = -before.lines[0].score;
    const offered = Math.min(-actual.score, best);
    if (offered - prior < 220) return;
    let kind: NonNullable<PositionAnalysis["opportunity"]>["kind"];
    if (offered >= MATE_SCORE - 4 && prior <= 125) kind = "mate";
    else if (offered >= 300 && prior <= 125) kind = "advantage";
    else if (offered >= -40 && prior <= -250) kind = "save";
    else return;
    if (takesChance && ((kind === "mate" && score < MATE_SCORE - 4) ||
        (kind === "advantage" && score < 275) || (kind === "save" && score < -40))) return;
    if (!takesChance && kind === "save" && score > -180) return;
    // Giving away substantially more than the opponent just offered is an
    // independent mistake/blunder, even though a chance was also missed.
    if (!takesChance && score < prior - 150) return;
    result.quality = takesChance ? "great" : "miss";
    result.opportunity = { kind, previousSan: previous.san, previousBest: describeLine(previous.before, before.lines[0]) };
  } finally {
    chess.move(previous);
  }
}

export function analyzePosition(chess: Chess, playedSan?: string): PositionAnalysis {
  if (chess.isGameOver()) throw new Error("Cannot analyze a move from a finished position");
  const fen = chess.fen();
  const playedMove = playedSan === undefined ? undefined : new Chess(fen).move(playedSan);
  const root = rankedPosition(chess);
  const { depth, lines } = root;
  const best = describeLine(fen, lines[0]);
  if (!playedMove) return { depth, best };
  const candidate = lines.find(line => matchesMove(line, playedMove));
  if (!candidate) throw new Error("Played move is not among the legal alternatives");
  ensureExactLine(chess, root, candidate);
  const played = candidate === lines[0] ? best : describeLine(fen, candidate);
  const lossCp = best.scoreCp !== null && played.scoreCp !== null ? best.scoreCp - played.scoreCp : undefined;
  const result: PositionAnalysis = { depth, best, played, quality: classify(best, played, lossCp), lossCp };
  if (lines.length === 1) result.quality = "forced";
  else if (bookMoves(chess).some(move => move.from === playedMove.from && move.to === playedMove.to &&
      move.promotion === playedMove.promotion)) result.quality = "book";
  else {
    const runnerUp = lines[1];
    if (candidate === lines[0] && isBrilliant(playedMove, played, candidate.score, runnerUp.score)) result.quality = "brilliant";
    else if (candidate === lines[0] && isOnlyGood(candidate.score, runnerUp.score, depth)) {
      result.quality = "onlyGood";
      result.alternative = describeLine(fen, runnerUp);
    } else gradeOpportunity(chess, root, candidate.score, result);
  }
  return result;
}
