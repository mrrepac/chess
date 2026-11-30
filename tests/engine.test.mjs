import { Chess } from "chess.js";
import { bundle, load, suite } from "./harness.mjs";

export default async function run() {
  const s = suite("engine");

  const typesSrc = await bundle("src/types.ts");
  const { DIFFICULTY_PROFILES } = load(typesSrc);

  const levels = Object.keys(DIFFICULTY_PROFILES).map(Number).sort((a, b) => a - b);
  s.check("difficulty table has 10 levels", levels.length === 10);
  s.check("depth is non-decreasing with level", () =>
    levels.every((lvl, i) => i === 0 || DIFFICULTY_PROFILES[lvl].depth >= DIFFICULTY_PROFILES[levels[i - 1]].depth));
  s.check("blunderChance is non-increasing with level", () =>
    levels.every((lvl, i) => i === 0 || DIFFICULTY_PROFILES[lvl].blunderChance <= DIFFICULTY_PROFILES[levels[i - 1]].blunderChance));
  s.check("top level has no blunder chance", DIFFICULTY_PROFILES[10].blunderChance === 0);
  s.check("bottom level has quiescence off", DIFFICULTY_PROFILES[1].quiescence === false);

  const assetsSrc = await bundle("src/piece-assets.ts");
  const { PIECE_IMAGES } = load(assetsSrc);
  const expectedPieces = ["wk", "wq", "wr", "wb", "wn", "wp", "bk", "bq", "br", "bb", "bn", "bp"];
  s.check("the piece set contains all 12 SVG pieces", () =>
    expectedPieces.every(key => PIECE_IMAGES[key]?.startsWith("data:image/svg+xml;base64,")));

  s.check("each piece has its own self-contained drawing", () =>
    new Set(expectedPieces.map(key => PIECE_IMAGES[key])).size === 12 &&
    expectedPieces.every(key => {
      const svg = Buffer.from(PIECE_IMAGES[key].split(",")[1], "base64").toString("utf8");
      return svg.startsWith("<svg") && svg.endsWith("</svg>") && /<path[\s/>]/.test(svg)
        && svg.includes('viewBox="0 0 64 64"');
    }));

  // --- the private chess.js API the search is built on -----------------------
  // These pin the assumptions in src/engine-board.ts. If a chess.js upgrade
  // renames or reshapes them, this fails here rather than leaving the bot
  // unable to move inside Obsidian.
  const boardSrc = await bundle("src/engine-board.ts");
  const { hasInternalApi, toAlgebraic } = load(boardSrc);

  s.check("chess.js still exposes the internal search API", () => hasInternalApi(new Chess()));

  s.check("internal move generation matches the public API", () => {
    const positions = [
      new Chess(),
      new Chess("r3k2r/pppq1ppp/2n1bn2/2b1p3/2B1P3/2N2N2/PPPPQPPP/R3K2R w KQkq - 0 8"), // castling both sides
      new Chess("rnbqkbnr/ppp1p1pp/8/3pPp2/8/8/PPPP1PPP/RNBQKBNR w KQkq f6 0 3"),        // en passant
      new Chess("8/3P2k1/8/8/8/8/6K1/8 w - - 0 1")                                       // promotion
    ];
    return positions.every(chess => {
      const publicMoves = chess.moves({ verbose: true })
        .map(m => `${m.from}${m.to}${m.promotion ?? ""}`).sort();
      const internalMoves = chess._moves({ legal: true })
        .map(m => `${toAlgebraic(m.from)}${toAlgebraic(m.to)}${m.promotion ?? ""}`).sort();
      return publicMoves.join(",") === internalMoves.join(",");
    });
  });

  s.check("internal make/unmake restores the position exactly", () => {
    const chess = new Chess("r3k2r/pppq1ppp/2n1bn2/2b1p3/2B1P3/2N2N2/PPPPQPPP/R3K2R w KQkq - 0 8");
    const before = chess.fen();
    const hashBefore = chess._hash;
    for (const move of chess._moves({ legal: true })) {
      chess._makeMove(move);
      chess._undoMove();
      if (chess.fen() !== before || chess._hash !== hashBefore) return false;
    }
    return true;
  });

  const rulesSrc = await bundle("src/rules.ts");
  // The reasons are localized, so the module now reaches for the app language.
  const enObsidian = { moment: { locale: () => "en" } };
  const ruObsidian = { moment: { locale: () => "ru" } };
  const { illegalMoveReason, statusText } = load(rulesSrc, { modules: { obsidian: enObsidian } });

  s.check("illegal moves explain blockers and king safety", () => {
    const opening = new Chess();
    const blocked = illegalMoveReason(opening, "c1", "h6");
    const pawn = illegalMoveReason(opening, "e2", "f3");
    const pinned = new Chess("4r1k1/8/8/8/8/8/4R3/4K3 w - - 0 1");
    const exposesKing = illegalMoveReason(pinned, "e2", "f2");
    const pinnedEp = new Chess("4k3/8/8/K2pP2r/8/8/8/8 w - d6 0 1");
    const epExposesKing = illegalMoveReason(pinnedEp, "e5", "d6");
    const b1Blocked = new Chess("rn2k2r/pppppppp/8/8/8/8/PPPPPPPP/RN2K2R w KQkq - 0 1");
    const castleB1 = illegalMoveReason(b1Blocked, "e1", "c1");
    const f1Attacked = new Chess("4k3/8/8/8/8/8/5r2/4K2R w K - 0 1");
    const castleThroughCheck = illegalMoveReason(f1Attacked, "e1", "g1");
    const fiftyMoves = new Chess("4k3/8/8/8/8/8/4R3/4K3 w - - 100 60");
    return blocked === "The piece's path is blocked."
      && pawn === "A pawn moves forward and captures diagonally."
      && exposesKing === "The king would be left in check."
      && epExposesKing === "The king would be left in check."
      && castleB1 === "The path for castling is blocked."
      && castleThroughCheck === "The king cannot castle through an attacked square."
      && statusText(fiftyMoves, "w", false, false) === "A draw by the fifty-move rule.";
  });

  // The catalogue wants an English interface; the Russian one is what this
  // vault actually plays in. A key present in one table and missing from the
  // other would surface as an English string in a Russian sentence.
  const ruRules = load(rulesSrc, { modules: { obsidian: ruObsidian } });
  s.check("a Russian app gets the Russian reason", () =>
    ruRules.illegalMoveReason(new Chess(), "c1", "h6") === "Путь фигуры перекрыт.");

  const searchSrc = await bundle("src/search.ts");
  const { findMove, rankRootMoves } = load(searchSrc);

  const isLegal = (chess, move) =>
    chess.moves({ verbose: true }).some(m =>
      m.from === move.from && m.to === move.to && (m.promotion ?? undefined) === move.promotion);

  s.check("returns a legal move from the starting position", () => {
    const chess = new Chess();
    const { move } = findMove(chess, DIFFICULTY_PROFILES[1], () => 0.99);
    return isLegal(chess, move);
  });

  s.check("every difficulty returns a legal move", () =>
    levels.every(lvl => {
      const chess = new Chess("r2q1rk1/pp2bppp/2n1bn2/2pp4/3P4/2P1PN2/PP1NBPPP/R1BQ1RK1 w - - 0 10");
      return isLegal(chess, findMove(chess, DIFFICULTY_PROFILES[lvl], () => 0.99).move);
    }));

  s.check("finds Fool's Mate (mate in one) at max difficulty", () => {
    const chess = new Chess();
    chess.load("rnbqkbnr/pppp1ppp/8/4p3/6P1/5P2/PPPPP2P/RNBQKBNR b KQkq - 0 2");
    const { move } = findMove(chess, DIFFICULTY_PROFILES[10], () => 0.99);
    chess.move(move);
    return chess.isCheckmate();
  });

  s.check("promotes when promotion is the winning move", () => {
    const chess = new Chess("8/3P2k1/8/8/8/8/6K1/8 w - - 0 1");
    const { move } = findMove(chess, DIFFICULTY_PROFILES[8], () => 0.99);
    return move.from === "d7" && move.to === "d8" && move.promotion === "q";
  });

  // --- the ranking defect this rewrite was built around ----------------------
  // With a narrowing root window every move after the best one scored exactly
  // the best move's score, so "one of the top N" degenerated into "any move".
  s.check("root ranking has real spread, not one score repeated", () => {
    // Rxa8+ wins a rook; every other move is worse, and by differing amounts.
    // The old narrowing root window gave all 15 moves the *same* score, so
    // "one of the top N" was really "any of the 15".
    const chess = new Chess("r3k3/8/8/8/8/8/8/R3K3 w - - 0 1");
    const ranked = rankRootMoves(chess, DIFFICULTY_PROFILES[5]);
    const distinct = new Set(ranked.map(r => r.score)).size;
    const best = ranked[0];
    // Symmetric moves legitimately tie, so this is about there being groups at
    // all: it used to be exactly 1 distinct score across all 15 moves.
    return distinct >= 5
      && best.move.from === "a1" && best.move.to === "a8"
      && ranked[1].score < best.score
      && best.score - ranked[ranked.length - 1].score > 500;
  });

  s.check("the second-best root move is genuinely second-best", () => {
    // Level 5 plays one of the top two, so what sits at index 1 matters. With
    // a flat ranking it was whatever move generation happened to emit next
    // (Ra2); it should be a rook developing move that keeps the material.
    const chess = new Chess("r3k3/8/8/8/8/8/8/R3K3 w - - 0 1");
    const ranked = rankRootMoves(chess, DIFFICULTY_PROFILES[5]);
    const second = `${ranked[1].move.from}${ranked[1].move.to}`;
    return second !== "a1a2" && ranked[1].score > ranked[ranked.length - 1].score;
  });

  s.check("top levels vary their opening instead of replaying one game", () => {
    const openings = new Set();
    for (let i = 0; i < 25; i++) {
      const chess = new Chess();
      const { move } = findMove(chess, DIFFICULTY_PROFILES[9]);
      openings.add(`${move.from}${move.to}`);
    }
    return openings.size > 1;
  });

  s.check("a clearly best move is still played despite that variation", () => {
    for (let i = 0; i < 10; i++) {
      const chess = new Chess("r3k3/8/8/8/8/8/8/R3K3 w - - 0 1");
      const { move } = findMove(chess, DIFFICULTY_PROFILES[9]);
      if (move.from !== "a1" || move.to !== "a8") return false;
    }
    return true;
  });

  s.check("level 1 blunder branch plays a clearly worse move than the best move", () => {
    // white to move, a free queen capture (Qxd5) is on the board
    const strongChess = new Chess("4k3/8/8/3q4/8/8/8/4K2Q w - - 0 1");
    // topN: 1 pins this to the single best move found, independent of rng
    const strong = findMove(strongChess, { ...DIFFICULTY_PROFILES[1], blunderChance: 0, topN: 1 }, () => 0);

    const weakChess = new Chess("4k3/8/8/3q4/8/8/8/4K2Q w - - 0 1");
    const weak = findMove(weakChess, DIFFICULTY_PROFILES[1], () => 0); // rng=0 always forces the blunder branch

    return weak.evalCp < strong.evalCp;
  });

  s.check("keeps inside its time budget", () => {
    const chess = new Chess("r1bq1rk1/pp1nbppp/2n1p3/2ppP3/3P1P2/2NB1N2/PPP3PP/R1BQ1RK1 w - - 0 9");
    const profile = DIFFICULTY_PROFILES[10];
    const started = Date.now();
    findMove(chess, profile, () => 0.99);
    // The deadline is polled every 512 nodes, so a little overshoot is normal;
    // the old search blew past its budget by 6-12x.
    return Date.now() - started < profile.timeBudgetMs * 1.5;
  });

  // --- repetition bookkeeping ----------------------------------------------
  s.check("leaves the board exactly as it found it", () => {
    // The repetition counter is updated on every make/unmake; a mismatch there
    // silently corrupts the position the caller still owns.
    const chess = new Chess("r2q1rk1/pp2bppp/2n1bn2/2pp4/3P4/2P1PN2/PP1NBPPP/R1BQ1RK1 w - - 0 10");
    const before = chess.fen();
    const historyBefore = chess.history().join(" ");
    findMove(chess, DIFFICULTY_PROFILES[8], () => 0.99);
    return chess.fen() === before && chess.history().join(" ") === historyBefore;
  });

  s.check("a second occurrence is not scored as a threefold draw", () => {
    const chess = new Chess("4k3/8/8/8/8/8/4K3/3Q4 w - - 0 1");
    const repeated = new Chess(chess.fen());
    repeated.move({ from: "d1", to: "d2" });
    // Pretend the child position has occurred once before. Making Qd2 during
    // search brings its count to two, which is not yet a claimable draw.
    chess._positionCount.set(repeated._hash, 1);
    const profile = {
      ...DIFFICULTY_PROFILES[1], depth: 1, quiescence: false,
      topN: 1, blunderChance: 0, openingBook: false
    };
    const result = rankRootMoves(chess, profile)
      .find(entry => entry.move.from === "d1" && entry.move.to === "d2");
    return result && result.score > 500;
  });

  // --- opening book ---------------------------------------------------------
  const bookSrc = await bundle("src/opening-book.ts");
  const { openingBook, bookMove, brokenBookLines } = load(bookSrc);

  s.check("every line in the book plays to its end", () => {
    // buildBook() drops the rest of a line it cannot play, so a typo would
    // silently shorten the book rather than fail. It records what it dropped.
    const broken = brokenBookLines();
    return broken.length === 0;
  }, brokenBookLines().join(" | "));

  s.check("the book answers the starting position with real first moves", () => {
    const moves = openingBook().get("rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -");
    const played = moves?.map(m => `${m.from}${m.to}`).sort().join(",");
    return played === "c2c4,d2d4,e2e4,g1f3";
  });

  s.check("every book move is legal in the position it is filed under", () => {
    for (const [key, moves] of openingBook()) {
      const chess = new Chess(`${key} 0 1`);
      const legal = new Set(chess.moves({ verbose: true }).map(m => `${m.from}${m.to}`));
      for (const move of moves) {
        if (!legal.has(`${move.from}${move.to}`)) return false;
      }
    }
    return true;
  });

  s.check("the book runs out instead of guessing", () => {
    const chess = new Chess();
    // A first move no line starts with: the book must have nothing to say.
    chess.move("h4");
    return bookMove(chess) === null;
  });

  s.check("levels with the book on play it, levels without it do not", () => {
    const withBook = findMove(new Chess(), DIFFICULTY_PROFILES[8], () => 0.5);
    const without = findMove(new Chess(), DIFFICULTY_PROFILES[1], () => 0.5);
    return withBook.fromBook === true && !without.fromBook;
  });

  s.check("the book varies the opening rather than repeating one move", () => {
    const first = new Set();
    for (let i = 0; i < 30; i++) {
      first.add(JSON.stringify(findMove(new Chess(), DIFFICULTY_PROFILES[10]).move));
    }
    return first.size >= 3;
  });

  s.check("a book move costs no thinking time", () => {
    const started = Date.now();
    findMove(new Chess(), DIFFICULTY_PROFILES[10], () => 0.5);
    // Level 10 would otherwise spend its whole four-second budget on move one.
    return Date.now() - started < 250;
  });

  s.check("a game history full of repetitions does not derail the search", () => {
    const chess = new Chess();
    // Shuffle knights back and forth: the same position occurs several times.
    for (const san of ["Nf3", "Nf6", "Ng1", "Ng8", "Nf3", "Nf6", "Ng1", "Ng8"]) chess.move(san);
    const { move } = findMove(chess, DIFFICULTY_PROFILES[7], () => 0.99);
    return isLegal(chess, move);
  });

  const worker = { responses: [], postMessage(response) { this.responses.push(response); } };
  load(await bundle("src/engine-worker.ts"), { globals: { self: worker } });
  function analyze(chess, playedSan, startFen) {
    worker.onmessage({ data: {
      type: "analyze", id: 42, fen: chess.fen(), sanHistory: chess.history(), playedSan, startFen
    } });
    const response = worker.responses.pop();
    if (!response.ok) throw new Error(response.error);
    if (response.id !== 42) throw new Error("wrong request ID");
    return response.analysis;
  }

  s.check("review compares exact scores for either mover and gives legal tactical lines", () => {
    for (const [color, mistake, capture] of [["w", "Ra2", "Rxa2"], ["b", "Ra7", "Rxa7"]]) {
      const chess = new Chess(`r3k3/8/8/8/8/8/8/R3K3 ${color} - - 0 1`);
      const { best, played, quality, lossCp } = analyze(chess, mistake);
      if (quality !== "blunder" || lossCp !== best.scoreCp - played.scoreCp ||
          lossCp < 800 || best.scoreCp <= 0 || played.scoreCp >= 0 ||
          played.san[0] !== mistake || played.san[1] !== capture) return false;
      for (const line of [best, played]) {
        const replay = new Chess(chess.fen());
        line.san.forEach(san => replay.move(san, { strict: true }));
      }
    }
    return true;
  });

  s.check("asking for a hint, and subsequently playing it, produces identical analysis", () => {
    const chess = new Chess();
    const hint = analyze(chess);
    const review = analyze(chess, hint.best.san[0]);
    return !hint.played && !hint.quality && hint.depth === review.depth &&
      JSON.stringify(hint.best) === JSON.stringify(review.played) &&
      review.quality === "best" && review.lossCp === 0;
  });

  s.check("book marks a recorded move for the exact opening position, on either side", () => {
    const chess = new Chess();
    if (analyze(chess, "e4").quality !== "book" || analyze(chess, "h4").quality === "book") return false;
    chess.move("e4");
    if (analyze(chess, "c5").quality !== "book") return false;
    const offBook = new Chess();
    offBook.move("h4");
    return analyze(offBook, "c5").quality !== "book";
  });

  s.check("Morphy's Opera Game queen sacrifice and its black mirror earn brilliant", () => {
    const examples = [
      ["4kb1r/p2n1ppp/4q3/4p1B1/4P3/1Q6/PPP2PPP/2KR4 w k - 0 16", "Qb8+ Nxb8 Rd8#"],
      ["2kr4/ppp2ppp/1q6/4p3/4P1b1/4Q3/P2N1PPP/4KB1R b K - 0 16", "Qb1+ Nxb1 Rd1#"]
    ];
    return examples.every(([fen, expected]) => {
      const chess = new Chess(fen);
      const hint = analyze(chess);
      const review = analyze(chess, expected.split(" ")[0]);
      return review.quality === "brilliant" && hint.best.mateIn === 2 &&
        hint.best.san.join(" ") === expected && review.played.san.join(" ") === expected;
    });
  });

  s.check("a bishop sacrifice that deflects the king wins the queen and earns brilliant", () => {
    const chess = new Chess("3qkn2/4p3/8/8/2B5/8/8/3R3K w - - 0 14");
    const result = analyze(chess, "Bf7+");
    return result.quality === "brilliant" && result.played.mateIn === null &&
      result.played.san.join(" ") === "Bf7+ Kxf7 Rxd8";
  });

  s.check("a queen offered without the mating rook is a blunder", () => {
    const chess = new Chess("4kb1r/p2n1ppp/4q3/4p1B1/4P3/1Q6/PPP2PPP/2K5 w k - 0 16");
    return analyze(chess, "Qb8+").quality === "blunder";
  });

  s.check("one legal reply is forced even when it leads to mate", () => {
    const forced = new Chess("4kb1r/p2n1ppp/4q3/4p1B1/4P3/1Q6/PPP2PPP/2KR4 w k - 0 16");
    forced.move("Qb8+");
    const r = analyze(forced, "Nxb8");
    return forced.moves().length === 1 && r.quality === "forced" &&
      r.played.mateIn === -1 && !r.alternative;
  });

  s.check("only good can preserve a draw for either side and supplies the strongest alternative", () => {
    for (const [fen, played, other] of [
      ["3qk3/8/8/8/8/8/8/3RK3 w - - 0 12", "Rxd8+", "Ke2"],
      ["3rk3/8/8/8/8/8/8/3QK3 b - - 0 12", "Rxd1+", "Ke7"]
    ]) {
      const chess = new Chess(fen);
      const r = analyze(chess, played);
      if (r.quality !== "onlyGood" || r.played.scoreCp !== 0 || r.alternative.san[0] !== other ||
          r.alternative.scoreCp > -400 || r.lossCp !== 0) return false;
      const worse = analyze(chess, other);
      if (worse.quality === "onlyGood" || worse.alternative ||
          JSON.stringify(worse.played) !== JSON.stringify(r.alternative)) return false;
      r.alternative.san.forEach(san => chess.move(san, { strict: true }));
    }
    return true;
  });

  s.check("avoiding mate is only good when the chosen position remains playable", () => {
    const draw = new Chess("8/8/8/8/8/k7/2q5/1K6 w - - 0 1");
    const wonQueen = analyze(draw, "Kxc2");
    if (wonQueen.quality !== "onlyGood" || wonQueen.alternative?.mateIn !== -1 ||
        wonQueen.alternative.san.join(" ") !== "Ka1 Qd1#") return false;
    // With another black queen, Kxc2 still loses: surviving the immediate
    // mate is now merely the best move in a lost position.
    const losing = new Chess("8/8/7q/8/8/k7/2q5/1K6 w - - 0 1");
    const lost = analyze(losing, "Kxc2");
    return lost.quality === "best" && lost.played.scoreCp < -800 && !lost.alternative;
  });

  s.check("winning material does not earn only good when other moves still hold", () => {
    const chess = new Chess("r3k3/8/8/8/8/8/8/R3K3 w - - 0 1");
    const wonRook = analyze(chess, "Rxa8+");
    return wonRook.quality === "best" && wonRook.played.scoreCp >= 400 && !wonRook.alternative;
  });

  function replay(moves) {
    const chess = new Chess();
    moves.split(" ").forEach(san => chess.move(san));
    return chess;
  }

  s.check("excellent is close to best but distinguishable from best and good", () => {
    const chess = replay("e4 e5 Nf3 Nc6 Bc4 Nf6");
    const excellent = analyze(chess, "d3");
    return excellent.quality === "excellent" && excellent.lossCp === 20 &&
      analyze(chess, "Nc3").quality === "best" && analyze(new Chess(), "d3").quality === "good";
  });

  s.check("the same newly hanging queen produces a great reply or a missed chance", () => {
    const chess = replay("e4 e5 Nf3 Qh4");
    const great = analyze(chess, "Nxh4");
    const missed = analyze(chess, "d3");
    if (great.quality !== "great" || missed.quality !== "miss" || great.best.san[0] !== "Nxh4" ||
        missed.opportunity.kind !== "advantage" || great.opportunity.previousSan !== "Qh4" ||
        JSON.stringify(great.opportunity) !== JSON.stringify(missed.opportunity)) return false;
    chess.undo();
    const better = great.opportunity.previousBest;
    better.san.forEach(san => chess.move(san, { strict: true }));
    return better.san[0] === "Nc6" && better.scoreCp < 0;
  });

  s.check("a fresh mating chance is graded for either color, from the correct previous ply", () => {
    for (const [moves, wins, misses, previous] of [
      ["f3 e5 g4", "Qh4#", "Nc6", "g4"],
      ["e4 e5 Qh5 Nc6 Bc4 Nf6", "Qxf7#", "Qf3", "Nf6"]
    ]) {
      const chess = replay(moves);
      const great = analyze(chess, wins);
      const miss = analyze(chess, misses);
      if (great.quality !== "great" || miss.quality !== "miss" || great.best.mateIn !== 1 ||
          great.opportunity.kind !== "mate" || miss.opportunity.previousSan !== previous) return false;
    }
    return true;
  });

  s.check("a missed saving chance identifies the opponent's forgone winning capture", () => {
    const chess = replay("e4 e5 Nf3 Qh4 a3");
    const result = analyze(chess, "Nc6");
    return result.quality === "miss" && result.opportunity.kind === "save" &&
      result.opportunity.previousSan === "a3" && result.opportunity.previousBest.san[0] === "Nxh4" &&
      result.best.san[0] === "Qxe4+" && result.played.scoreCp < -800;
  });

  s.check("history-free analysis avoids invented turning points", () => {
    const game = replay("e4 e5 Nf3 Qh4");
    const bare = new Chess(game.fen());
    const strong = analyze(bare, "Nxh4");
    const weak = analyze(bare, "Nc3");
    // The same moves and board only tell us what is good now; the missing
    // previous position cannot support an attribution to an opponent error.
    return strong.quality === "best" && weak.quality === "blunder" &&
      !strong.opportunity && !weak.opportunity;
  });

  s.check("a supplied custom start enables contextual grades only for a matching replay", () => {
    const start = replay("e4 e5 Nf3").fen();
    const partial = new Chess(start);
    partial.move("Qh4");
    const goodReplay = analyze(partial, "Nxh4", start);
    const wrongReplay = analyze(partial, "Nxh4", new Chess().fen());
    return goodReplay.quality === "great" && goodReplay.opportunity.previousSan === "Qh4" &&
      wrongReplay.quality === "best" && !wrongReplay.opportunity;
  });

  s.check("a great reply can convert a turning point shared by multiple winning moves", () => {
    const choices = replay("e4 e5 Qf3 Nf6 Qxf6");
    const great = analyze(choices, "Qxf6");
    const second = analyze(choices, "gxf6");
    return great.quality === "great" && great.opportunity.kind === "advantage" &&
      great.opportunity.previousSan === "Qxf6" && second.quality === "good" &&
      second.played.scoreCp >= 500 && !second.opportunity;
  });

  s.check("allowing mate gives the mating reply without a centipawn loss", () => {
    const chess = new Chess();
    chess.move("f3"); chess.move("e5");
    const { quality, played, lossCp } = analyze(chess, "g4");
    return quality === "blunder" && played.mateIn === -1 && played.scoreCp === null &&
      lossCp === undefined && played.san.join(" ") === "g4 Qh4#";
  });

  s.check("checkmate takes precedence over reaching the fifty-move threshold", () => {
    const chess = new Chess("7k/8/5KQ1/8/8/8/8/8 w - - 99 1");
    const { quality, played } = analyze(chess, "Qg7#");
    return quality === "best" && played.mateIn === 1 && played.san.length === 1;
  });

  s.check("review distinguishes underpromotion and scores insufficient material as a draw", () => {
    const chess = new Chess("8/3P2k1/8/8/8/8/6K1/8 w - - 0 1");
    const { best, played, quality } = analyze(chess, "d8=N");
    return best.san[0] === "d8=Q" && played.san.join(" ") === "d8=N" &&
      played.scoreCp === 0 && quality === "blunder";
  });

  s.check("analysis worker uses game history to recognize an actual threefold draw", () => {
    const chess = new Chess();
    for (const san of ["Nf3", "Nf6", "Ng1", "Ng8", "Nf3", "Nf6", "Ng1"]) chess.move(san);
    const { played } = analyze(chess, "Ng8");
    return played.scoreCp === 0 && played.mateIn === null && played.san.join(" ") === "Ng8";
  });

  s.check("illegal review input returns a tagged error and the worker remains usable", () => {
    const chess = new Chess();
    worker.onmessage({ data: { type: "analyze", id: 9, fen: chess.fen(), playedSan: "Ke8" } });
    const failure = worker.responses.pop();
    return !failure.ok && failure.id === 9 && Boolean(failure.error) && Boolean(analyze(chess).best);
  });

  {
    const { detectOpening } = load(bookSrc);
    s.check("opening book identifies named openings in English and Russian", () => {
      const ruy = replay("e4 e5 Nf3 Nc6 Bb5");
      return detectOpening(ruy, "en")?.startsWith("Ruy Lopez") &&
        detectOpening(ruy, "ru")?.startsWith("Испанская партия");
    });

    const evalSrc = await bundle("src/evaluation.ts");
    const { evaluate } = load(evalSrc);
    s.check("endgame evaluation rewards centralized kings and passed pawns", () => {
      const centralKing = new Chess("4k3/8/8/3PK3/8/8/8/8 w - - 0 1");
      const cornerKing = new Chess("4k3/8/8/3P4/8/8/8/7K w - - 0 1");
      const passed = new Chess("4k3/8/3P4/8/8/8/8/4K3 w - - 0 1");
      const blocked = new Chess("4k3/3p4/3P4/8/8/8/8/4K3 w - - 0 1");
      return evaluate(centralKing) > evaluate(cornerKing) && evaluate(passed) > evaluate(blocked) + 100;
    });
  }

  return s.report();
}
