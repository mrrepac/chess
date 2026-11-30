import type { EngineBoard } from "./engine-board";

const PIECE_VALUE: Record<string, number> = { p: 100, n: 320, b: 330, r: 500, q: 900, k: 0 };
const PHASE_WEIGHT: Record<string, number> = { p: 0, n: 1, b: 1, r: 2, q: 4, k: 0 };
const MAX_PHASE = 24;

// Index 0 = rank 8 (a8..h8), index 7 = rank 1 (a1..h1) — matches the 0x88 rank order.
const PAWN_PST = [
  [0, 0, 0, 0, 0, 0, 0, 0],
  [50, 50, 50, 50, 50, 50, 50, 50],
  [10, 10, 20, 30, 30, 20, 10, 10],
  [5, 5, 10, 25, 25, 10, 5, 5],
  [0, 0, 0, 20, 20, 0, 0, 0],
  [5, -5, -10, 0, 0, -10, -5, 5],
  [5, 10, 10, -20, -20, 10, 10, 5],
  [0, 0, 0, 0, 0, 0, 0, 0]
];
const KNIGHT_PST = [
  [-50, -40, -30, -30, -30, -30, -40, -50],
  [-40, -20, 0, 0, 0, 0, -20, -40],
  [-30, 0, 10, 15, 15, 10, 0, -30],
  [-30, 5, 15, 20, 20, 15, 5, -30],
  [-30, 0, 15, 20, 20, 15, 0, -30],
  [-30, 5, 10, 15, 15, 10, 5, -30],
  [-40, -20, 0, 5, 5, 0, -20, -40],
  [-50, -40, -30, -30, -30, -30, -40, -50]
];
const BISHOP_PST = [
  [-20, -10, -10, -10, -10, -10, -10, -20],
  [-10, 0, 0, 0, 0, 0, 0, -10],
  [-10, 0, 5, 10, 10, 5, 0, -10],
  [-10, 5, 5, 10, 10, 5, 5, -10],
  [-10, 0, 10, 10, 10, 10, 0, -10],
  [-10, 10, 10, 10, 10, 10, 10, -10],
  [-10, 5, 0, 0, 0, 0, 5, -10],
  [-20, -10, -10, -10, -10, -10, -10, -20]
];
const ROOK_PST = [
  [0, 0, 0, 0, 0, 0, 0, 0],
  [5, 10, 10, 10, 10, 10, 10, 5],
  [-5, 0, 0, 0, 0, 0, 0, -5],
  [-5, 0, 0, 0, 0, 0, 0, -5],
  [-5, 0, 0, 0, 0, 0, 0, -5],
  [-5, 0, 0, 0, 0, 0, 0, -5],
  [-5, 0, 0, 0, 0, 0, 0, -5],
  [0, 0, 0, 5, 5, 0, 0, 0]
];
const QUEEN_PST = [
  [-20, -10, -10, -5, -5, -10, -10, -20],
  [-10, 0, 0, 0, 0, 0, 0, -10],
  [-10, 0, 5, 5, 5, 5, 0, -10],
  [-5, 0, 5, 5, 5, 5, 0, -5],
  [0, 0, 5, 5, 5, 5, 0, -5],
  [-10, 5, 5, 5, 5, 5, 0, -10],
  [-10, 0, 5, 0, 0, 0, 0, -10],
  [-20, -10, -10, -5, -5, -10, -10, -20]
];
const KING_PST = [
  [-30, -40, -40, -50, -50, -40, -40, -30],
  [-30, -40, -40, -50, -50, -40, -40, -30],
  [-30, -40, -40, -50, -50, -40, -40, -30],
  [-30, -40, -40, -50, -50, -40, -40, -30],
  [-20, -30, -30, -40, -40, -30, -30, -20],
  [-10, -20, -20, -20, -20, -20, -20, -10],
  [20, 20, 0, 0, 0, 0, 20, 20],
  [20, 30, 10, 0, 0, 10, 30, 20]
];
const KING_EG_PST = [
  [-10, -8, -5, -5, -5, -5, -8, -10],
  [-8, 0, 5, 8, 8, 5, 0, -8],
  [-5, 5, 12, 16, 16, 12, 5, -5],
  [-5, 8, 16, 20, 20, 16, 8, -5],
  [-5, 8, 16, 20, 20, 16, 8, -5],
  [-5, 5, 12, 16, 16, 12, 5, -5],
  [-8, 0, 5, 8, 8, 5, 0, -8],
  [-10, -8, -5, -5, -5, -5, -8, -10]
];
const PASSED_PAWN_BONUS = [0, 65, 42, 25, 14, 7, 0, 0];

const PST: Record<string, number[][]> = {
  p: PAWN_PST, n: KNIGHT_PST, b: BISHOP_PST, r: ROOK_PST, q: QUEEN_PST, k: KING_PST
};

const BISHOP_PAIR_BONUS = 30;
/** Small edge for having the move. Replaces the old mobility term, which only
 *  counted the side to move and so swung the score by up to ~80cp depending on
 *  whose turn a leaf happened to land on — a parity bias, not an evaluation. */
const TEMPO_BONUS = 10;

// Padded by 1 on each side (files 0..7 live at indices 1..8) so adjacent-file
// passed-pawn checks never allocate or branch on board edges.
const minBlackPawnRank = new Int8Array(10);
const maxWhitePawnRank = new Int8Array(10);
const whitePawnSquares = new Uint8Array(16);
const blackPawnSquares = new Uint8Array(16);

/**
 * Centipawns from white's perspective: positive favors white.
 *
 * Reads chess.js's raw 0x88 array rather than `board()`: no per-call allocation
 * of 64 cells, and no legal-move generation hiding inside the evaluation.
 */
export function evaluate(board: EngineBoard): number {
  let score = 0;
  let phase = 0;
  let majorPieces = 0;
  let mgKingScore = 0;
  let egKingScore = 0;
  let whiteBishops = 0;
  let blackBishops = 0;
  let whitePawnCount = 0;
  let blackPawnCount = 0;
  minBlackPawnRank.fill(8);
  maxWhitePawnRank.fill(-1);

  for (let i = 0; i <= 119; i++) {
    if (i & 0x88) {
      i += 7; // skip the off-board half of the 0x88 layout
      continue;
    }
    const cell = board._board[i];
    if (!cell) continue;
    const isWhite = cell.color === "w";
    const rank = i >> 4;
    const file = i & 15;
    const posRank = isWhite ? rank : 7 - rank;
    if (cell.type === "k") {
      mgKingScore += isWhite ? KING_PST[posRank][file] : -KING_PST[posRank][file];
      egKingScore += isWhite ? KING_EG_PST[posRank][file] : -KING_EG_PST[posRank][file];
      continue;
    }
    const value = PIECE_VALUE[cell.type] + PST[cell.type][posRank][file];
    score += isWhite ? value : -value;
    phase += PHASE_WEIGHT[cell.type];
    if (cell.type === "p") {
      const slot = file + 1;
      if (isWhite) {
        if (rank > maxWhitePawnRank[slot]) maxWhitePawnRank[slot] = rank;
        if (whitePawnCount < 16) whitePawnSquares[whitePawnCount++] = i;
      } else {
        if (rank < minBlackPawnRank[slot]) minBlackPawnRank[slot] = rank;
        if (blackPawnCount < 16) blackPawnSquares[blackPawnCount++] = i;
      }
    } else if (cell.type === "b") {
      if (isWhite) whiteBishops++;
      else blackBishops++;
    } else if (cell.type === "q" || cell.type === "r") {
      majorPieces++;
    }
  }

  const mgPhase = Math.min(MAX_PHASE, phase);
  const egPhase = MAX_PHASE - mgPhase;
  // Keep kings sheltered while queens or rooks remain on the board; centralise
  // kings once play enters minor-piece and pawn endgames.
  score += majorPieces > 0
    ? mgKingScore
    : Math.round((mgKingScore * mgPhase + egKingScore * egPhase) / MAX_PHASE);

  if (egPhase >= 6) {
    for (let p = 0; p < whitePawnCount; p++) {
      const sq = whitePawnSquares[p];
      const r = sq >> 4;
      const f = sq & 15;
      if (minBlackPawnRank[f] >= r && minBlackPawnRank[f + 1] >= r && minBlackPawnRank[f + 2] >= r) {
        score += ((PASSED_PAWN_BONUS[r] * egPhase) / MAX_PHASE) | 0;
      }
    }
    for (let p = 0; p < blackPawnCount; p++) {
      const sq = blackPawnSquares[p];
      const r = sq >> 4;
      const f = sq & 15;
      if (maxWhitePawnRank[f] <= r && maxWhitePawnRank[f + 1] <= r && maxWhitePawnRank[f + 2] <= r) {
        score -= ((PASSED_PAWN_BONUS[7 - r] * egPhase) / MAX_PHASE) | 0;
      }
    }
  }

  if (whiteBishops >= 2) score += BISHOP_PAIR_BONUS;
  if (blackBishops >= 2) score -= BISHOP_PAIR_BONUS;

  return score + (board.turn() === "w" ? TEMPO_BONUS : -TEMPO_BONUS);
}
