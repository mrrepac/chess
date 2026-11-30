import type { Chess, PieceSymbol, Square } from "chess.js";
import { evaluate } from "./evaluation";
import { bookMove } from "./opening-book";
import { asEngineBoard, toAlgebraic } from "./engine-board";
import type { EngineBoard, InternalMove } from "./engine-board";
import type { DifficultyProfile } from "./types";

export const MATE_SCORE = 100000;
export const PIECE_VALUE: Record<PieceSymbol, number> = { p: 100, n: 320, b: 330, r: 500, q: 900, k: 20000 };

/** Quiescence can only extend this far past the root before it must stand pat. */
const MAX_QUIESCENCE_PLY = 40;
const MAX_SEARCH_PLY = 64;
/** Deadline is polled every 512 nodes; at ~50 µs/node that is ~25 ms of slack. */
const DEADLINE_POLL_MASK = 511;

class SearchTimeout extends Error {}

interface ScoredMove {
  move: InternalMove;
  score: number;
  continuation?: InternalMove[];
  exact?: boolean;
}

/*
 * Transposition table. Chess trees re-reach the same position along many move
 * orders; without a table the bot pays full price for each of them and stalls
 * around depth 3-4, which is why every level above 7 used to play identically.
 * Flat typed arrays keep it allocation-free: ~4 MB, sized for mobile too.
 */
const TT_BITS = 18;
const TT_SIZE = 1 << TT_BITS;
const TT_MASK = BigInt(TT_SIZE - 1);
const TT_EXACT = 0;
const TT_LOWER = 1;
const TT_UPPER = 2;

const ttKeys = new BigUint64Array(TT_SIZE);
const ttScores = new Int32Array(TT_SIZE);
const ttDepths = new Int8Array(TT_SIZE);
const ttFlags = new Uint8Array(TT_SIZE);
const ttFrom = new Uint8Array(TT_SIZE);
const ttTo = new Uint8Array(TT_SIZE);
const ttGenerations = new Uint16Array(TT_SIZE);
/** Bumped per search so entries from an earlier one are ignored: draw scores
 *  depend on the game history, which differs between searches. */
let ttGeneration = 0;

// Quiet-move ordering tables: two killer moves per ply and a color/from/to
// history table, all in flat typed arrays so search stays allocation-free.
const killer1From = new Int16Array(MAX_SEARCH_PLY);
const killer1To = new Int16Array(MAX_SEARCH_PLY);
const killer2From = new Int16Array(MAX_SEARCH_PLY);
const killer2To = new Int16Array(MAX_SEARCH_PLY);
const historyScores = new Int32Array(2 * 128 * 128);

function resetOrderingTables(): void {
  killer1From.fill(-1);
  killer1To.fill(-1);
  killer2From.fill(-1);
  killer2To.fill(-1);
  // Decay rather than wipe so move-to-move searches in a persistent worker keep
  // useful quiet preferences without letting old numbers overflow capture priority.
  for (let i = 0; i < historyScores.length; i++) historyScores[i] >>= 2;
}

function recordQuietCutoff(move: InternalMove, color: 1 | -1, ply: number, depth: number): void {
  if (ply < MAX_SEARCH_PLY && (killer1From[ply] !== move.from || killer1To[ply] !== move.to)) {
    killer2From[ply] = killer1From[ply];
    killer2To[ply] = killer1To[ply];
    killer1From[ply] = move.from;
    killer1To[ply] = move.to;
  }
  const idx = (color === 1 ? 0 : 16384) | (move.from << 7) | move.to;
  historyScores[idx] = Math.min(70_000, historyScores[idx] + depth * depth);
}

function ttIndex(hash: bigint): number {
  return Number(hash & TT_MASK);
}

/** Mate scores are relative to the node they were found at, so they have to be
 *  stored ply-independent and re-based on the way out. */
function scoreToTT(score: number, ply: number): number {
  if (score > MATE_SCORE - 1000) return score + ply;
  if (score < -MATE_SCORE + 1000) return score - ply;
  return score;
}

function scoreFromTT(score: number, ply: number): number {
  if (score > MATE_SCORE - 1000) return score - ply;
  if (score < -MATE_SCORE + 1000) return score + ply;
  return score;
}

interface SearchContext {
  board: EngineBoard;
  deadline: number;
  nodes: number;
  quiescence: boolean;
  nodeLimit: number;
  maxQuiescencePly: number;
  analyzing: boolean;
  /** Position hash -> how many times it has occurred, game history included. */
  repetitions: Map<bigint, number>;
}

/**
 * MVV-LVA for captures/promotions, followed by killer moves and history scores
 * for quiet moves. Good ordering is what makes alpha-beta cut at all.
 */
function moveScore(move: InternalMove, color: 1 | -1 = 1, ply = -1): number {
  if (move.captured || move.promotion) {
    let score = 100_000;
    if (move.captured) score += PIECE_VALUE[move.captured] * 10 - PIECE_VALUE[move.piece];
    if (move.promotion) score += PIECE_VALUE[move.promotion];
    return score;
  }
  if (ply >= 0 && ply < MAX_SEARCH_PLY) {
    if (move.from === killer1From[ply] && move.to === killer1To[ply]) return 90_000;
    if (move.from === killer2From[ply] && move.to === killer2To[ply]) return 80_000;
  }
  const idx = (color === 1 ? 0 : 16384) | (move.from << 7) | move.to;
  return historyScores[idx];
}

/** `hashMove` — the move the table already liked here — is tried first; it is
 *  by far the cheapest way to get an early cutoff. */
function orderMoves(moves: InternalMove[], hashFrom = -1, hashTo = -1, color: 1 | -1 = 1, ply = -1): InternalMove[] {
  return moves.sort((a, b) => {
    const aHash = a.from === hashFrom && a.to === hashTo ? 1_000_000 : 0;
    const bHash = b.from === hashFrom && b.to === hashTo ? 1_000_000 : 0;
    return (bHash + moveScore(b, color, ply)) - (aHash + moveScore(a, color, ply));
  });
}

function checkDeadline(ctx: SearchContext): void {
  if (++ctx.nodes > ctx.nodeLimit ||
      ((ctx.nodes & DEADLINE_POLL_MASK) === 0 && Date.now() > ctx.deadline)) throw new SearchTimeout();
}

/**
 * A position that repeats, or that trips the fifty-move counter, is a draw and
 * must score 0 — otherwise the bot happily shuffles in a won game and never
 * sees a perpetual as the escape it is when losing. chess.js includes the
 * current position in this count, so only the third occurrence is a rule draw;
 * the opponent can still deviate after the second.
 */
function isDrawByRule(ctx: SearchContext): boolean {
  if (ctx.board._halfMoves >= 100) return true;
  return (ctx.repetitions.get(ctx.board._hash) ?? 0) >= 3;
}

function makeMove(ctx: SearchContext, move: InternalMove): void {
  ctx.board._makeMove(move);
  const hash = ctx.board._hash;
  ctx.repetitions.set(hash, (ctx.repetitions.get(hash) ?? 0) + 1);
}

function unmakeMove(ctx: SearchContext): void {
  const hash = ctx.board._hash;
  const count = ctx.repetitions.get(hash) ?? 0;
  if (count <= 1) ctx.repetitions.delete(hash);
  else ctx.repetitions.set(hash, count - 1);
  ctx.board._undoMove();
}

/** Capture-only extension at the leaf, so the bot sees past its own captures
 *  instead of walking a piece into an obvious recapture. Fail-soft: it returns
 *  the best score it actually saw, never a bare window bound. */
function quiescence(ctx: SearchContext, alpha: number, beta: number, color: 1 | -1, ply: number, pv?: InternalMove[]): number {
  checkDeadline(ctx);
  if (isDrawByRule(ctx)) return ctx.board.isCheckmate() ? -MATE_SCORE + ply : 0;
  if (ctx.analyzing && ctx.board.isInsufficientMaterial()) return 0;

  const inCheck = ctx.board.isCheck();
  const moves = ctx.board._moves({ legal: true });
  if (moves.length === 0) return inCheck ? -MATE_SCORE + ply : 0;
  if (ply >= ctx.maxQuiescencePly) return color * evaluate(ctx.board);

  // Stand-pat is illegal while in check. Search every legal evasion, including
  // quiet king moves and blocks, before returning to capture-only extensions.
  let best: number;
  let candidates: InternalMove[];
  if (inCheck) {
    best = -Infinity;
    candidates = orderMoves(moves);
  } else {
    best = color * evaluate(ctx.board);
    if (best >= beta) return best;
    if (best > alpha) alpha = best;
    // Filter first, order second: a quiet node has ~35 legal moves and ~2 of
    // them are captures, and only the captures are ever searched here.
    candidates = orderMoves(moves.filter(m => m.captured || m.promotion));
  }

  for (const move of candidates) {
    makeMove(ctx, move);
    let score: number;
    const tail: InternalMove[] | undefined = pv && ply < 2 ? [] : undefined;
    try {
      score = -quiescence(ctx, -beta, -alpha, (-color) as 1 | -1, ply + 1, tail);
    } finally {
      // A timeout thrown mid-recursion must not leave this move applied — every
      // frame's finally runs during unwind, so the board always ends up back
      // where the caller left it, timeout or not.
      unmakeMove(ctx);
    }
    if (score > best) {
      best = score;
      if (pv) pv.splice(0, pv.length, move, ...(tail ?? []));
    }
    if (score > alpha) alpha = score;
    if (alpha >= beta) break;
  }
  return best;
}

function negamax(
  ctx: SearchContext, depth: number, alpha: number, beta: number, color: 1 | -1, ply: number, pv?: InternalMove[]
): number {
  checkDeadline(ctx);
  if (isDrawByRule(ctx)) return ctx.board.isCheckmate() ? -MATE_SCORE + ply : 0;
  if (ctx.analyzing && depth > 0 && ctx.board.isInsufficientMaterial()) return 0;

  const hash = ctx.board._hash;
  const slot = ttIndex(hash);
  const alphaOrig = alpha;
  let hashFrom = -1;
  let hashTo = -1;
  if (ttKeys[slot] === hash && ttGenerations[slot] === ttGeneration) {
    hashFrom = ttFrom[slot];
    hashTo = ttTo[slot];
    if (!pv && ttDepths[slot] >= depth) {
      const stored = scoreFromTT(ttScores[slot], ply);
      const flag = ttFlags[slot];
      if (flag === TT_EXACT) return stored;
      if (flag === TT_LOWER && stored > alpha) alpha = stored;
      else if (flag === TT_UPPER && stored < beta) beta = stored;
      if (alpha >= beta) return stored;
    }
  }

  // Hand off to quiescence before generating anything: it generates the same
  // legal move list itself, and this node has no other use for one. Doing it
  // the other way round paid for every leaf's move generation twice, which
  // measured 7-45% of the whole search depending on the position.
  if (depth === 0 && ctx.quiescence) return quiescence(ctx, alpha, beta, color, ply, pv);

  const moves = orderMoves(ctx.board._moves({ legal: true }), hashFrom, hashTo, color, ply);
  if (moves.length === 0) {
    if (ctx.board.isCheck()) return -MATE_SCORE + ply;
    return 0; // stalemate
  }
  if (depth === 0) return ctx.analyzing && ctx.board.isInsufficientMaterial() ? 0 : color * evaluate(ctx.board);

  let best = -Infinity;
  let bestMove = moves[0];
  for (const move of moves) {
    makeMove(ctx, move);
    let score: number;
    const tail: InternalMove[] | undefined = pv && ply < 2 ? [] : undefined;
    try {
      score = -negamax(ctx, depth - 1, -beta, -alpha, (-color) as 1 | -1, ply + 1, tail);
    } finally {
      unmakeMove(ctx);
    }
    if (score > best) {
      best = score;
      bestMove = move;
      if (pv) pv.splice(0, pv.length, move, ...(tail ?? []));
    }
    if (score > alpha) alpha = score;
    if (alpha >= beta) {
      if (!move.captured && !move.promotion) recordQuietCutoff(move, color, ply, depth);
      break;
    }
  }

  // Depth-preferred replacement: a shallow entry never evicts a deeper one from
  // the same search.
  if (ttGenerations[slot] !== ttGeneration || ttDepths[slot] <= depth) {
    ttKeys[slot] = hash;
    ttScores[slot] = scoreToTT(best, ply);
    ttDepths[slot] = depth;
    ttFlags[slot] = best <= alphaOrig ? TT_UPPER : best >= beta ? TT_LOWER : TT_EXACT;
    ttFrom[slot] = bestMove.from;
    ttTo[slot] = bestMove.to;
    ttGenerations[slot] = ttGeneration;
  }
  return best;
}

/** Pick from the ranked root moves per the difficulty profile: usually one of
 *  the top N, occasionally (blunderChance) one drawn from the weak end of the
 *  list instead — a real, exploitable mistake rather than "second best." */
/** Moves within this many centipawns of the best are treated as equal, so the
 *  strongest levels vary their play instead of replaying one identical game. */
const EQUAL_MOVE_MARGIN = 10;
/**
 * ...but only while the position is roughly balanced. Once something concrete
 * is on the board, near-equal scores stop meaning "either is fine": mate in one
 * and mate in two sit two points apart, and queening now versus queening in two
 * moves five. Treating those as interchangeable throws away the faster win.
 */
const EQUAL_MOVE_MAX_ADVANTAGE = 200;

function pickMove(ranked: ScoredMove[], profile: DifficultyProfile, rng: () => number): ScoredMove {
  if (profile.blunderChance > 0 && rng() < profile.blunderChance) {
    const poolSize = Math.max(1, Math.round(ranked.length * profile.blunderPoolFraction));
    const pool = ranked.slice(ranked.length - poolSize);
    return pool[Math.floor(rng() * pool.length)];
  }
  if (profile.topN === 1) {
    if (Math.abs(ranked[0].score) > EQUAL_MOVE_MAX_ADVANTAGE) return ranked[0];
    const cutoff = ranked[0].score - EQUAL_MOVE_MARGIN;
    const tied = ranked.filter(entry => entry.score >= cutoff);
    return tied[Math.floor(rng() * tied.length)];
  }
  const topN = Math.min(profile.topN, ranked.length);
  const pool = ranked.slice(0, topN);
  return pool[Math.floor(rng() * pool.length)];
}

export interface SearchMove {
  from: Square;
  to: Square;
  promotion?: PieceSymbol;
}

export interface SearchResult {
  move: SearchMove;
  evalCp: number;
  depthReached: number;
  /** True when the move came straight out of the book and nothing was searched. */
  fromBook?: boolean;
}

function describeMove(move: InternalMove): SearchMove {
  const out: SearchMove = { from: toAlgebraic(move.from), to: toAlgebraic(move.to) };
  if (move.promotion) out.promotion = move.promotion;
  return out;
}

/**
 * Iterative-deepening alpha-beta from the current position (chess.turn()'s side
 * to move). `rng` is injectable so tests can seed determinism.
 */
export function findMove(chess: Chess, profile: DifficultyProfile, rng: () => number = Math.random): SearchResult {
  if (profile.openingBook) {
    const opening = bookMove(chess, rng);
    if (opening) return { move: opening, evalCp: 0, depthReached: 0, fromBook: true };
  }
  const { ranked, depthReached, color } = searchRoot(chess, profile);
  const chosen = pickMove(ranked, profile, rng);
  // evalCp reflects the move actually chosen (which may be a deliberate
  // blunder), not the best move the search found — otherwise the reported
  // score would silently disagree with the move being played.
  return { move: describeMove(chosen.move), evalCp: color * chosen.score, depthReached };
}

/** The ranked root moves, best first. Exposed so tests can check that the
 *  ranking has real spread rather than only that the top move is right. */
export function rankRootMoves(chess: Chess, profile: DifficultyProfile): { move: SearchMove; score: number }[] {
  const { ranked, color } = searchRoot(chess, profile);
  return ranked.map(({ move, score }) => ({ move: describeMove(move), score: color * score }));
}

export interface AnalyzedRootLine {
  rawMove: InternalMove;
  moves: SearchMove[];
  score: number;
  exact: boolean;
}

export interface RootAnalysis {
  depth: number;
  quiescence: boolean;
  lines: AnalyzedRootLine[];
}

/** The review searches the top two lines with a full window (MultiPV = 2) and
 * prunes inferior root moves with a narrow bound; any non-top move actually
 * played is scored with a full window on demand via `ensureExactLine`. */
export function analyzeRoot(chess: Chess): RootAnalysis {
  const profile: DifficultyProfile = {
    depth: 4, quiescence: true, timeBudgetMs: Infinity, openingBook: false,
    topN: 1, blunderChance: 0, blunderPoolFraction: 0
  };
  let quiescence = true;
  let result = searchRoot(chess, profile, 20000);
  if (result.depthReached === 0) {
    // A position with an unusually large capture tree still gets an exact
    // two-ply comparison and a legal reply for each candidate.
    quiescence = false;
    result = searchRoot(chess, { ...profile, depth: 2, quiescence: false }, Infinity);
  }
  return {
    depth: result.depthReached,
    quiescence,
    lines: result.ranked.map(({ move, score, continuation, exact }) => ({
      rawMove: move,
      moves: [move, ...(continuation ?? [])].map(describeMove),
      score,
      exact: exact ?? true
    }))
  };
}

/** Lazily upgrades a pruned root move to a full-window score and 3-ply PV at
 *  the exact depth `analyzeRoot` reached. */
export function ensureExactLine(chess: Chess, root: RootAnalysis, line: AnalyzedRootLine): void {
  if (line.exact || root.depth <= 0) return;
  const board = asEngineBoard(chess);
  ttGeneration = (ttGeneration + 1) & 0xffff;
  const repetitions = new Map(board._positionCount);
  repetitions.set(board._hash, Math.max(1, repetitions.get(board._hash) ?? 0));
  const ctx: SearchContext = {
    board,
    deadline: Infinity,
    nodes: 0,
    quiescence: root.quiescence,
    nodeLimit: Infinity,
    maxQuiescencePly: 7,
    analyzing: true,
    repetitions
  };
  const color: 1 | -1 = board.turn() === "w" ? 1 : -1;
  const continuation: InternalMove[] = [];
  makeMove(ctx, line.rawMove);
  let score: number;
  try {
    score = -negamax(ctx, root.depth - 1, -Infinity, Infinity, (-color) as 1 | -1, 1, continuation);
  } finally {
    unmakeMove(ctx);
  }
  if (root.depth < 3 && score < MATE_SCORE - 3) {
    ctx.nodes = 0;
    ctx.nodeLimit = 10000;
    try {
      const mating = mateInTwo(ctx, line.rawMove);
      if (mating) {
        score = MATE_SCORE - 3;
        continuation.splice(0, continuation.length, ...mating);
      }
    } catch (error) {
      if (!(error instanceof SearchTimeout)) throw error;
    }
  }
  line.score = score;
  line.moves = [line.rawMove, ...continuation].map(describeMove);
  line.exact = true;
}

/** A two-ply result cannot see a quiet mating finish at ply three. Check
 * each legal defence explicitly; only complete proofs replace a root score. */
function mateInTwo(ctx: SearchContext, first: InternalMove): InternalMove[] | undefined {
  makeMove(ctx, first);
  try {
    if (isDrawByRule(ctx) || ctx.board.isInsufficientMaterial()) return;
    let line: InternalMove[] | undefined;
    for (const reply of orderMoves(ctx.board._moves({ legal: true }))) {
      makeMove(ctx, reply);
      try {
        if (isDrawByRule(ctx) || ctx.board.isInsufficientMaterial()) return;
        const mate = ctx.board._moves({ legal: true }).find(move => {
          checkDeadline(ctx);
          ctx.board._makeMove(move);
          try {
            return ctx.board.isCheckmate();
          } finally {
            ctx.board._undoMove();
          }
        });
        if (!mate) return;
        if (!line) line = [reply, mate];
      } finally {
        unmakeMove(ctx);
      }
    }
    return line;
  } finally {
    unmakeMove(ctx);
  }
}

function searchRoot(chess: Chess, profile: DifficultyProfile, analysisNodeLimit?: number): {
  ranked: ScoredMove[];
  depthReached: number;
  color: 1 | -1;
} {
  const board = asEngineBoard(chess);
  const color: 1 | -1 = board.turn() === "w" ? 1 : -1;
  ttGeneration = (ttGeneration + 1) & 0xffff;
  resetOrderingTables();

  const rootMoves = orderMoves(board._moves({ legal: true }), -1, -1, color, 0);
  if (rootMoves.length === 0) throw new Error("no legal moves in this position");

  const repetitions = new Map(board._positionCount);
  // A board built straight from a FEN has no position history; make sure the
  // root itself is counted so a return to it still registers as a repetition.
  repetitions.set(board._hash, Math.max(1, repetitions.get(board._hash) ?? 0));

  const ctx: SearchContext = {
    board,
    deadline: Date.now() + profile.timeBudgetMs,
    nodes: 0,
    quiescence: profile.quiescence,
    nodeLimit: analysisNodeLimit ?? Infinity,
    maxQuiescencePly: analysisNodeLimit !== undefined ? 7 : MAX_QUIESCENCE_PLY,
    analyzing: analysisNodeLimit !== undefined,
    repetitions
  };

  /*
   * Levels that pick among several root moves need every root score to be
   * exact, so each root move gets a full window. Analysis only needs the top
   * two moves exact up front (MultiPV = 2), resolving any played lower move on
   * demand. Levels that always play the best move keep a single narrow window.
   */
  const needsFullRanking = !ctx.analyzing && (profile.topN > 1 || profile.blunderChance > 0);

  let ranked: ScoredMove[] = rootMoves.map(move => ({ move, score: 0, exact: true }));
  let depthReached = 0;

  for (let depth = 1; depth <= profile.depth; depth++) {
    const scored: ScoredMove[] = [];
    try {
      const ordered = [...ranked]
        .sort((a, b) => b.score - a.score || Number(b.exact ?? true) - Number(a.exact ?? true))
        .map(sm => sm.move);
      let rootAlpha = -Infinity;
      let best1 = -Infinity;
      let best2 = -Infinity;
      for (let i = 0; i < ordered.length; i++) {
        const move = ordered[i];
        makeMove(ctx, move);
        let score: number;
        let continuation: InternalMove[] | undefined;
        let exact = true;
        try {
          if (ctx.analyzing) {
            if (depth === 1 || i < 2 || !Number.isFinite(best2)) {
              continuation = [];
              score = -negamax(ctx, depth - 1, -Infinity, Infinity, (-color) as 1 | -1, 1, continuation);
            } else {
              score = -negamax(ctx, depth - 1, -best2 - 1, -best2, (-color) as 1 | -1, 1);
              if (score > best2) {
                continuation = [];
                score = -negamax(ctx, depth - 1, -Infinity, Infinity, (-color) as 1 | -1, 1, continuation);
              } else {
                exact = false;
              }
            }
          } else {
            const childBeta = needsFullRanking ? Infinity : -rootAlpha;
            score = -negamax(ctx, depth - 1, -Infinity, childBeta, (-color) as 1 | -1, 1);
            exact = needsFullRanking || i === 0 || score > rootAlpha;
          }
        } finally {
          unmakeMove(ctx);
        }
        scored.push({ move, score, continuation, exact });
        if (ctx.analyzing && exact) {
          if (score >= best1) {
            best2 = best1;
            best1 = score;
          } else if (score > best2) {
            best2 = score;
          }
        }
        if (!ctx.analyzing && !needsFullRanking && score > rootAlpha) rootAlpha = score;
      }
    } catch (e) {
      if (e instanceof SearchTimeout) break;
      throw e;
    }
    ranked = scored;
    depthReached = depth;
  }

  if (ctx.analyzing && depthReached > 0 && depthReached < 3) {
    ctx.nodes = 0;
    ctx.nodeLimit = 10000;
    try {
      for (const entry of ranked) {
        if (entry.score >= MATE_SCORE - 3) continue;
        const continuation = mateInTwo(ctx, entry.move);
        if (continuation) {
          entry.score = MATE_SCORE - 3;
          entry.continuation = continuation;
          entry.exact = true;
        }
      }
    } catch (error) {
      if (!(error instanceof SearchTimeout)) throw error;
    }
  }
  ranked.sort((a, b) => b.score - a.score || Number(b.exact ?? true) - Number(a.exact ?? true));
  return { ranked, depthReached, color };
}
