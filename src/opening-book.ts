import { Chess, type Move } from "chess.js";
import type { SearchMove } from "./search";

/**
 * A small opening book, written as mainline theory in SAN and turned into a
 * position table at runtime.
 *
 * Why it exists: the search has no idea what an opening is. Left to itself it
 * spends its whole time budget on move one, and — because the top levels always
 * play the highest-scoring move — it tends to walk into the same few positions
 * game after game. A book fixes both for a few kilobytes, which is far cheaper
 * than the extra ply of depth it would take to get the same effect.
 *
 * Lines rather than a position dump: this is ordinary published theory anyone
 * can write down, it stays readable and editable, and transpositions merge by
 * themselves because the table is keyed by position.
 */
interface BookEntry {
  line: string;
  en: string;
  ru: string;
}

const BOOK_ENTRIES: readonly BookEntry[] = [
  // --- 1.e4 e5 ---
  { line: "e4 e5 Nf3 Nc6 Bb5 a6 Ba4 Nf6", en: "Ruy Lopez, Morphy Defence", ru: "Испанская партия, защита Морфи" },
  { line: "e4 e5 Nf3 Nc6 Bb5 a6 Bxc6 dxc6", en: "Ruy Lopez, Exchange", ru: "Испанская партия, разменный вариант" },
  { line: "e4 e5 Nf3 Nc6 Bb5 Nf6", en: "Ruy Lopez, Berlin Defence", ru: "Испанская партия, берлинская защита" },
  { line: "e4 e5 Nf3 Nc6 Bc4 Bc5 c3 Nf6", en: "Italian Game", ru: "Итальянская партия" },
  { line: "e4 e5 Nf3 Nc6 Bc4 Nf6 Ng5 d5", en: "Two Knights Defence", ru: "Защита двух коней" },
  { line: "e4 e5 Nf3 Nc6 d4 exd4 Nxd4 Nf6", en: "Scotch Game", ru: "Шотландская партия" },
  { line: "e4 e5 Nf3 Nf6 Nxe5 d6 Nf3 Nxe4", en: "Petroff Defence", ru: "Русская партия" },
  { line: "e4 e5 Nf3 d6 d4 Nf6 Nc3 Nbd7", en: "Philidor Defence", ru: "Защита Филидора" },
  { line: "e4 e5 Nf3 Nc6 Nc3 Nf6 Bb5 Bb4", en: "Four Knights Game", ru: "Дебют четырёх коней" },
  { line: "e4 e5 Nc3 Nf6 f4 d5", en: "Vienna Game", ru: "Венская партия" },
  { line: "e4 e5 Bc4 Nf6 d3 Bc5", en: "Bishop's Opening", ru: "Дебют слона" },
  { line: "e4 e5 f4 exf4 Nf3 g5", en: "King's Gambit", ru: "Королевский гамбит" },

  // --- 1.e4 c5 ---
  { line: "e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6 Nc3 a6", en: "Sicilian, Najdorf", ru: "Сицилианская защита, вариант Найдорфа" },
  { line: "e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6 Nc3 g6", en: "Sicilian, Dragon", ru: "Сицилианская защита, вариант дракона" },
  { line: "e4 c5 Nf3 Nc6 d4 cxd4 Nxd4 Nf6 Nc3 e5", en: "Sicilian, Sveshnikov", ru: "Сицилианская защита, вариант Свешникова" },
  { line: "e4 c5 Nf3 e6 d4 cxd4 Nxd4 Nf6 Nc3 d6", en: "Sicilian, Scheveningen", ru: "Сицилианская защита, схевенингенский вариант" },
  { line: "e4 c5 Nc3 Nc6 g3 g6 Bg2 Bg7", en: "Closed Sicilian", ru: "Закрытая сицилианская защита" },
  { line: "e4 c5 c3 d5 exd5 Qxd5 d4 Nf6", en: "Sicilian, Alapin", ru: "Сицилианская защита, вариант Алапина" },
  { line: "e4 c5 Nf3 d6 Bb5+ Bd7", en: "Sicilian, Moscow Variation", ru: "Сицилианская защита, московский вариант" },

  // --- 1.e4 e6 ---
  { line: "e4 e6 d4 d5 Nc3 Bb4 e5 c5", en: "French, Winawer", ru: "Французская защита, вариант Винавера" },
  { line: "e4 e6 d4 d5 Nc3 Nf6 Bg5 Be7", en: "French, Classical", ru: "Французская защита, классический вариант" },
  { line: "e4 e6 d4 d5 Nd2 c5 exd5 exd5", en: "French, Tarrasch", ru: "Французская защита, вариант Тарраша" },
  { line: "e4 e6 d4 d5 e5 c5 c3 Nc6", en: "French, Advance", ru: "Французская защита, вариант продвижения" },
  { line: "e4 e6 d4 d5 exd5 exd5 Nf3 Nf6", en: "French, Exchange", ru: "Французская защита, разменный вариант" },

  // --- 1.e4 c6 ---
  { line: "e4 c6 d4 d5 Nc3 dxe4 Nxe4 Bf5", en: "Caro-Kann, Classical", ru: "Защита Каро-Канн, классический вариант" },
  { line: "e4 c6 d4 d5 e5 Bf5 Nf3 e6", en: "Caro-Kann, Advance", ru: "Защита Каро-Канн, вариант продвижения" },
  { line: "e4 c6 d4 d5 exd5 cxd5 c4 Nf6", en: "Caro-Kann, Panov Attack", ru: "Защита Каро-Канн, атака Панова" },
  { line: "e4 c6 Nf3 d5 Nc3 Bg4", en: "Caro-Kann, Two Knights", ru: "Защита Каро-Канн, вариант двух коней" },

  // --- other replies to 1.e4 ---
  { line: "e4 d6 d4 Nf6 Nc3 g6 Nf3 Bg7", en: "Pirc Defence", ru: "Защита Пирца-Уфимцева" },
  { line: "e4 g6 d4 Bg7 Nc3 d6 Nf3 Nf6", en: "Modern Defence", ru: "Современная защита" },
  { line: "e4 Nf6 e5 Nd5 d4 d6 Nf3 g6", en: "Alekhine Defence", ru: "Защита Алехина" },
  { line: "e4 d5 exd5 Qxd5 Nc3 Qa5 d4 Nf6", en: "Scandinavian Defence", ru: "Скандинавская защита" },

  // --- 1.d4 d5 ---
  { line: "d4 d5 c4 e6 Nc3 Nf6 Bg5 Be7", en: "Queen's Gambit Declined", ru: "Отказанный ферзевый гамбит" },
  { line: "d4 d5 c4 dxc4 Nf3 Nf6 e3 e6", en: "Queen's Gambit Accepted", ru: "Принятый ферзевый гамбит" },
  { line: "d4 d5 c4 c6 Nf3 Nf6 Nc3 dxc4", en: "Slav Defence", ru: "Славянская защита" },
  { line: "d4 d5 c4 c6 Nf3 Nf6 Nc3 e6", en: "Semi-Slav Defence", ru: "Полуславянская защита" },
  { line: "d4 d5 c4 e6 Nc3 c5", en: "Tarrasch Defence", ru: "Защита Тарраша" },
  { line: "d4 d5 c4 e6 Nf3 Nf6 g3 Be7", en: "Catalan Opening", ru: "Каталонское начало" },
  { line: "d4 d5 Nf3 Nf6 Bf4 e6", en: "London System", ru: "Лондонская система" },

  // --- 1.d4 Nf6 ---
  { line: "d4 Nf6 c4 e6 Nc3 Bb4 e3 O-O", en: "Nimzo-Indian Defence", ru: "Защита Нимцовича" },
  { line: "d4 Nf6 c4 e6 Nf3 b6 g3 Ba6", en: "Queen's Indian Defence", ru: "Новоиндийская защита" },
  { line: "d4 Nf6 c4 g6 Nc3 Bg7 e4 d6", en: "King's Indian Defence", ru: "Староиндийская защита" },
  { line: "d4 Nf6 c4 g6 Nc3 d5 cxd5 Nxd5", en: "Grünfeld Defence", ru: "Защита Грюнфельда" },
  { line: "d4 Nf6 c4 c5 d5 b5", en: "Benko Gambit", ru: "Волжский гамбит" },
  { line: "d4 Nf6 Nf3 g6 Bf4 Bg7", en: "London System", ru: "Лондонская система" },

  // --- Dutch ---
  { line: "d4 f5 g3 Nf6 Bg2 g6", en: "Leningrad Dutch", ru: "Голландская защита, ленинградский вариант" },
  { line: "d4 e6 c4 f5 Nc3 Nf6", en: "Dutch Defence", ru: "Голландская защита" },

  // --- flank openings ---
  { line: "c4 e5 Nc3 Nf6 Nf3 Nc6 g3 d5", en: "English, Four Knights", ru: "Английское начало, вариант четырёх коней" },
  { line: "c4 c5 Nf3 Nf6 Nc3 Nc6 g3 g6", en: "Symmetrical English", ru: "Симметричное английское начало" },
  { line: "c4 Nf6 Nc3 e6 e4 c5", en: "English, Mikenas Attack", ru: "Английское начало, атака Микенаса" },
  { line: "c4 e6 Nc3 d5 d4 Nf6", en: "Queen's Gambit Declined", ru: "Отказанный ферзевый гамбит" },
  { line: "Nf3 d5 d4 Nf6 c4 e6", en: "Queen's Gambit Declined", ru: "Отказанный ферзевый гамбит" },
  { line: "Nf3 Nf6 c4 g6 Nc3 d5", en: "Réti Opening", ru: "Дебют Рети" },
  { line: "Nf3 c5 c4 Nc6 Nc3 g6", en: "English Opening", ru: "Английское начало" }
];

// Early stems so the opening name appears on move 1-3 before a specific sub-line branches.
const OPENING_ROOTS: readonly BookEntry[] = [
  { line: "e4 e5", en: "Open Game", ru: "Открытая партия" },
  { line: "e4 e5 Nf3 Nc6 Bb5", en: "Ruy Lopez", ru: "Испанская партия" },
  { line: "e4 e5 Nf3 Nc6 Bc4", en: "Italian Game", ru: "Итальянская партия" },
  { line: "e4 e5 Nf3 Nc6 d4", en: "Scotch Game", ru: "Шотландская партия" },
  { line: "e4 e5 Nf3 Nf6", en: "Petroff Defence", ru: "Русская партия" },
  { line: "e4 e5 f4", en: "King's Gambit", ru: "Королевский гамбит" },
  { line: "e4 c5", en: "Sicilian Defence", ru: "Сицилианская защита" },
  { line: "e4 e6", en: "French Defence", ru: "Французская защита" },
  { line: "e4 c6", en: "Caro-Kann Defence", ru: "Защита Каро-Канн" },
  { line: "e4 d5", en: "Scandinavian Defence", ru: "Скандинавская защита" },
  { line: "e4 Nf6", en: "Alekhine Defence", ru: "Защита Алехина" },
  { line: "e4 d6 d4 Nf6", en: "Pirc Defence", ru: "Защита Пирца-Уфимцева" },
  { line: "e4 g6", en: "Modern Defence", ru: "Современная защита" },
  { line: "d4 d5", en: "Closed Game", ru: "Закрытая партия" },
  { line: "d4 d5 c4", en: "Queen's Gambit", ru: "Ферзевый гамбит" },
  { line: "d4 d5 c4 c6", en: "Slav Defence", ru: "Славянская защита" },
  { line: "d4 Nf6", en: "Indian Defence", ru: "Индийская защита" },
  { line: "d4 f5", en: "Dutch Defence", ru: "Голландская защита" },
  { line: "c4", en: "English Opening", ru: "Английское начало" },
  { line: "Nf3", en: "Réti Opening", ru: "Дебют Рети" }
];

/** Longest line above, in plies. Positions past this cannot be in the book, so
 *  the lookup can answer without building the table at all. */
const MAX_BOOK_PLY = 10;

let book: Map<string, SearchMove[]> | null = null;
let namesByPosition: Map<string, { en: string; ru: string; ply: number }> | null = null;
/** Lines buildBook() could not play to the end. Always empty in a shipped
 *  build — tests/engine.test.mjs fails on anything in here, which is how a
 *  typo in the table above gets caught instead of silently truncating a line. */
const brokenLines: string[] = [];

/** Piece placement, side to move, castling rights and en passant square — the
 *  whole position, minus the move counters that a transposition would differ in. */
function positionKey(fen: string): string {
  return fen.split(" ", 4).join(" ");
}

function buildBook(): Map<string, SearchMove[]> {
  const table = new Map<string, SearchMove[]>();
  for (const { line } of BOOK_ENTRIES) {
    const chess = new Chess();
    for (const san of line.split(" ")) {
      const key = positionKey(chess.fen());
      let move: Move;
      try {
        move = chess.move(san);
      } catch {
        brokenLines.push(`${line} (at ${san})`);
        break;
      }
      const entry = table.get(key);
      if (!entry) table.set(key, [{ from: move.from, to: move.to }]);
      else if (!entry.some(m => m.from === move.from && m.to === move.to)) {
        entry.push({ from: move.from, to: move.to });
      }
    }
  }
  return table;
}

function openingNames(): Map<string, { en: string; ru: string; ply: number }> {
  if (namesByPosition) return namesByPosition;
  const map = new Map<string, { en: string; ru: string; ply: number }>();
  const register = (entries: readonly BookEntry[], fullLineOnly: boolean) => {
    for (const { line, en, ru } of entries) {
      const chess = new Chess();
      const sans = line.split(" ");
      let ok = true;
      for (let i = 0; i < sans.length; i++) {
        try {
          chess.move(sans[i]);
        } catch {
          ok = false;
          break;
        }
        // Specific variations apply once their distinctive move is reached (or
        // along the second half of the line) without overwriting shorter stems.
        if (!fullLineOnly || i >= Math.min(3, sans.length - 1)) {
          const ply = i + 1;
          const key = positionKey(chess.fen());
          const prior = map.get(key);
          if (!prior || ply >= prior.ply) map.set(key, { en, ru, ply });
        }
      }
      if (!ok) continue;
    }
  };
  register(OPENING_ROOTS, false);
  register(BOOK_ENTRIES, true);
  namesByPosition = map;
  return map;
}

/** Identifies the deepest known opening reached in `chess` (from the standard start). */
export function detectOpening(chess: Chess, locale: "en" | "ru"): string | null {
  const startFen = chess.getHeaders().FEN;
  if (startFen && positionKey(startFen) !== "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -") {
    return null;
  }
  const names = openingNames();
  const history = chess.history();
  if (history.length === 0) return null;
  const replay = new Chess();
  const limit = Math.min(history.length, MAX_BOOK_PLY);
  let found: { en: string; ru: string } | null = null;
  for (let i = 0; i < limit; i++) {
    try {
      replay.move(history[i]);
    } catch {
      break;
    }
    const match = names.get(positionKey(replay.fen()));
    if (match) found = match;
  }
  return found ? found[locale] : null;
}

/** Exposed for the test that checks every line is legal from move one. */
export function openingBook(): Map<string, SearchMove[]> {
  return (book ??= buildBook());
}

/** Lines that did not survive the replay. Build the book first. */
export function brokenBookLines(): string[] {
  openingBook();
  return brokenLines;
}

/** Every recorded continuation of this exact opening position. */
export function bookMoves(chess: Chess): readonly SearchMove[] {
  const ply = (chess.moveNumber() - 1) * 2 + (chess.turn() === "w" ? 0 : 1);
  if (ply >= MAX_BOOK_PLY) return [];
  return openingBook().get(positionKey(chess.fen())) ?? [];
}

/** Vary the bot's openings without changing the repertoire used for review. */
export function bookMove(chess: Chess, rng: () => number = Math.random): SearchMove | null {
  const moves = bookMoves(chess);
  return moves.length ? moves[Math.floor(rng() * moves.length)] : null;
}
