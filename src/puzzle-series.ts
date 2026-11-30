import { Chess, type Move, type PieceSymbol } from "chess.js";
import { asEngineBoard, toAlgebraic } from "./engine-board";
import { getPuzzleById, getPuzzles, type ChessPuzzle } from "./puzzle-catalog";

type Tier = "easy" | "medium" | "hard";
const groups = [
  { tier: "easy", count: 5, points: 1 },
  { tier: "medium", count: 4, points: 2 },
  { tier: "hard", count: 3, points: 3 }
] as const;

export const SERIES_LENGTH = groups.reduce((sum, group) => sum + group.count, 0);
export const SERIES_POINTS = seriesPointsThrough(SERIES_LENGTH);

export function seriesPointsThrough(count: number): number {
  let points = 0;
  for (const group of groups) {
    points += Math.min(Math.max(0, count), group.count) * group.points;
    count -= group.count;
  }
  return points;
}

export function seriesTier(index: number): Tier {
  if (index < groups[0].count) return "easy";
  return index < groups[0].count + groups[1].count ? "medium" : "hard";
}

export interface PuzzleSeriesRun {
  ids: readonly string[];
  index: number;
  /** Actual UCI moves in this puzzle, including automatic defence and alternative mates. */
  played: readonly string[];
  clean: boolean;
  shown: boolean;
  lastShown: boolean;
  wrong: string | null;
}

export interface PuzzleSeriesState {
  active: PuzzleSeriesRun | null;
  history: readonly { completedAt: number; ids: readonly string[] }[];
}

export type PuzzleSeriesAction = { kind: "start" | "restart" | "next" | "reveal" } | { kind: "play"; uci: string };
export interface PuzzleSeriesPort {
  read(): PuzzleSeriesState;
  act(expected: PuzzleSeriesRun | null, action: PuzzleSeriesAction): PuzzleSeriesState;
}

function ratingTier(puzzle: ChessPuzzle): Tier {
  return puzzle.rating < 1200 ? "easy" : puzzle.rating < 1600 ? "medium" : "hard";
}

export function getSeriesPuzzle(run: PuzzleSeriesRun): ChessPuzzle {
  return getPuzzleById(run.ids[run.index])!;
}

export function isSeriesPuzzleFinished(run: PuzzleSeriesRun): boolean {
  // Every unfinished solver move is followed by the published defence.
  return run.played.length % 2 === 1;
}

/**
 * Checks whether the position *after* a solver's candidate move forces mate on
 * the very next move against every legal defence. Returns the deterministic
 * first defender reply in UCI when proven, or null otherwise.
 */
export function findForcedMateReply(board: Chess): string | null {
  if (board.isCheckmate() || board.isDraw()) return null;
  const eb = asEngineBoard(board);
  const replies = eb._moves({ legal: true });
  if (replies.length === 0) return null;
  for (const reply of replies) {
    eb._makeMove(reply);
    let mates = false;
    try {
      if (!board.isDraw()) {
        for (const next of eb._moves({ legal: true })) {
          eb._makeMove(next);
          const isMate = board.isCheckmate();
          eb._undoMove();
          if (isMate) {
            mates = true;
            break;
          }
        }
      }
    } finally {
      eb._undoMove();
    }
    if (!mates) return null;
  }
  const chosen = replies[0];
  return `${toAlgebraic(chosen.from)}${toAlgebraic(chosen.to)}${chosen.promotion ?? ""}`;
}

/** An accepted alternative leaves a proven mate in one on the actual board. */
export function puzzleContinuation(board: Chess, puzzle: ChessPuzzle, step: number, lastSolverMove?: string): readonly string[] {
  if (step < 2 || lastSolverMove === puzzle.moves[step - 2]) return puzzle.moves.slice(step);
  const mate = board.moves({ verbose: true }).find(move => move.san.endsWith("#"));
  return mate ? [mate.lan] : [];
}

function newRun(previous: PuzzleSeriesRun | null, solvedIds: readonly string[]): PuzzleSeriesRun {
  const previousIds = new Set(previous?.ids);
  const solved = new Set(solvedIds);
  const puzzles = getPuzzles();
  const ids: string[] = [];
  for (const group of groups) {
    const fresh: string[] = [], repeats: string[] = [];
    for (const puzzle of puzzles) {
      if (ratingTier(puzzle) !== group.tier || previousIds.has(puzzle.id)) continue;
      (solved.has(puzzle.id) ? repeats : fresh).push(puzzle.id);
    }
    for (let i = 0; i < group.count; i++) {
      const pool = fresh.length ? fresh : repeats;
      const pick = Math.floor(Math.random() * pool.length);
      ids.push(pool[pick]);
      pool[pick] = pool[pool.length - 1];
      pool.pop();
    }
  }
  return { ids, index: 0, played: [], clean: true, shown: false, lastShown: false, wrong: null };
}

function moveUci(board: Chess, uci: string): Move {
  return board.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] as PieceSymbol | undefined });
}

function play(run: PuzzleSeriesRun, submitted?: string): PuzzleSeriesRun {
  const puzzle = getSeriesPuzzle(run);
  const board = new Chess(puzzle.fen);
  for (const prior of run.played) moveUci(board, prior);
  const step = run.played.length;
  const line = puzzleContinuation(board, puzzle, step, run.played[step - 2]);
  const uci = submitted ?? line[0];
  if (!uci) return run;
  if (!/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(uci)) return run;
  let move: Move;
  try { move = moveUci(board, uci); } catch { return run; }
  if (move.lan !== uci) return run;
  const mate = board.isCheckmate();
  let altReply: string | null = null;
  if (uci !== line[0] && !mate) {
    if (line.length >= 3) altReply = findForcedMateReply(board);
    if (!altReply) return { ...run, clean: false, wrong: move.san };
  }
  const played = [...run.played, uci];
  if (altReply) played.push(altReply);
  else if (!mate && line.length > 1) played.push(line[1]);
  const reveal = submitted === undefined;
  return { ...run, played, wrong: null, clean: run.clean && !reveal,
    shown: run.shown || reveal, lastShown: reveal };
}

/** Uses the exact snapshot displayed in the pane. A stale gesture cannot advance or score twice. */
export function applySeriesAction(state: PuzzleSeriesState, expected: PuzzleSeriesRun | null,
  action: PuzzleSeriesAction, solved: readonly string[]): PuzzleSeriesState {
  const run = state.active;
  if (expected !== run) return state;
  if (action.kind === "restart" || (action.kind === "start" && !run)) {
    return { ...state, active: newRun(run, solved) };
  }
  if (!run || action.kind === "start") return state;
  const finished = isSeriesPuzzleFinished(run);
  if (action.kind === "next") {
    if (!finished || run.index + 1 >= run.ids.length) return state;
    return { ...state, active: { ...run, index: run.index + 1, played: [], shown: false, lastShown: false, wrong: null } };
  }
  if (finished) return state;
  const active = play(run, action.kind === "play" ? action.uci : undefined);
  if (active === run) return state;
  if (active.index + 1 === active.ids.length && active.clean && isSeriesPuzzleFinished(active)) {
    return { active, history: [...state.history, { completedAt: Date.now(), ids: active.ids }] };
  }
  return { ...state, active };
}

function validIds(value: unknown): value is string[] {
  return Array.isArray(value) && value.length === SERIES_LENGTH && new Set(value).size === SERIES_LENGTH &&
    value.every(id => typeof id === "string" && /^[a-zA-Z0-9]{5}$/.test(id));
}

function restoreRun(value: Partial<PuzzleSeriesRun> | null | undefined): PuzzleSeriesRun | null {
  if (!value || !validIds(value.ids) || !value.ids.every((id, i) => {
    const puzzle = getPuzzleById(id);
    return puzzle && ratingTier(puzzle) === seriesTier(i);
  })) return null;
  const { index, played } = value;
  if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= value.ids.length ||
      !Array.isArray(played) || typeof value.clean !== "boolean" || typeof value.shown !== "boolean" ||
      typeof value.lastShown !== "boolean") return null;
  const puzzle = getPuzzleById(value.ids[index])!;
  if (played.length > puzzle.moves.length) return null;
  const board = new Chess(puzzle.fen);
  try {
    for (let i = 0; i < played.length; i++) {
      const uci = played[i];
      const move = moveUci(board, uci);
      if (move.lan !== uci) return null;
      if (uci !== puzzle.moves[i] && !(i % 2 === 0 && board.isCheckmate())) {
        if (i % 2 === 0 && i + 1 < played.length && puzzle.moves.length - i >= 3 &&
            findForcedMateReply(board) === played[i + 1]) {
          const reply = moveUci(board, played[i + 1]);
          if (reply.lan !== played[i + 1]) return null;
          i++;
          if (i + 1 < played.length) {
            const ending = moveUci(board, played[++i]);
            if (ending.lan !== played[i] || !board.isCheckmate() || i + 1 !== played.length) return null;
          }
          continue;
        }
        return null;
      }
    }
  } catch { return null; }
  const finished = played.length === puzzle.moves.length || board.isCheckmate();
  if (finished !== (played.length % 2 === 1)) return null;
  const wrong = typeof value.wrong === "string" && !finished ? value.wrong.slice(0, 16) : null;
  const shown = value.shown || value.lastShown;
  return { ids: [...value.ids], index, played: [...played], clean: value.clean && !shown && !wrong, shown, lastShown: value.lastShown, wrong };
}

export function restorePuzzleSeries(raw: Partial<PuzzleSeriesState> | null | undefined): PuzzleSeriesState {
  const records = raw?.history;
  const history = Array.isArray(records) ? records.filter(record => record &&
    Number.isSafeInteger(record.completedAt) && record.completedAt > 0 && validIds(record.ids)) : [];
  return { active: restoreRun(raw?.active), history };
}
