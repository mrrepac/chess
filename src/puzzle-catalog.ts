import rows from "./puzzle-data.json";

export interface ChessPuzzle {
  id: string;
  /** Position after the opponent's setup move, with the solver to move. */
  fen: string;
  moves: readonly string[];
  rating: number;
  themes: readonly string[];
}

type PuzzleRow = [string, string, string, number, string];

let catalog: readonly ChessPuzzle[] | null = null;
let catalogById: Map<string, ChessPuzzle> | null = null;

/** Built lazily on first puzzle access so vault startup does not map 10,000 rows. */
export function getPuzzles(): readonly ChessPuzzle[] {
  return (catalog ??= (rows as PuzzleRow[]).map(([id, fen, solution, rating, themes]) =>
    ({ id, fen, moves: solution.split(" "), rating, themes: themes.split(" ") })
  ));
}

export function getPuzzleById(id: string): ChessPuzzle | undefined {
  if (!catalogById) {
    catalogById = new Map(getPuzzles().map(p => [p.id, p]));
  }
  return catalogById.get(id);
}

export const PUZZLE_THEMES = [
  { key: "mateIn1", en: "Mate in one", ru: "Мат в один ход" },
  { key: "mateIn2", en: "Mate in two", ru: "Мат в два хода" },
  { key: "mateIn3", en: "Mate in three", ru: "Мат в три хода" },
  { key: "fork", en: "Fork", ru: "Вилка" },
  { key: "pin", en: "Pin", ru: "Связка" },
  { key: "skewer", en: "Skewer", ru: "Сквозное нападение" },
  { key: "discoveredAttack", en: "Discovered attack", ru: "Вскрытое нападение" },
  { key: "deflection", en: "Deflection", ru: "Отвлечение" },
  { key: "promotion", en: "Promotion", ru: "Превращение пешки" },
  { key: "hangingPiece", en: "Hanging piece", ru: "Незащищённая фигура" }
] as const;
