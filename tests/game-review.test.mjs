import assert from "node:assert/strict";
import { Chess } from "chess.js";
import { bundle, load, suite } from "./harness.mjs";

export default async function run() {
  const s = suite("game review");
  const modules = { obsidian: { moment: { locale: () => "ru" } } };
  const { GameReview } = load(await bundle("src/game-review.ts"), { modules });
  const explanations = await bundle("src/analysis-explanation.ts");
  const { describeAnalysis, qualityLabel, qualityGlyph } = load(explanations, { modules });
  const line = (san, scoreCp = 0, mateIn = null) => ({ san, scoreCp, mateIn });
  const result = (move, quality) => ({ best: line([move]), played: line([move]), quality, depth: 3 });
  const review = () => {
    const visits = [];
    const panel = new GameReview({ addClass() {}, setAttribute() {}, empty() {} },
      (ply, variation) => visits.push([ply, variation]));
    // Retain the real selection, worker lifecycle and game history, skip painting in Node.
    panel.render = () => {};
    return { panel, visits };
  };

  // Exercise the actual buttons and all visible panel text. Board callbacks echo
  // the chosen position back to the panel, just as a ChessView repaint does.
  function practicePanel(game, human, analyze) {
    const elements = [];
    const host = {
      ownerDocument: { activeElement: null }, contains: () => false, addClass() {}, toggleClass() {},
      setAttribute() {}, empty() { elements.length = 0; },
      createEl(_tag, options = {}) {
        const el = Object.assign(Object.create(host), options, { dataset: {}, textContent: options.text ?? "" });
        elements.push(el);
        return el;
      },
      createDiv(options) { return this.createEl("div", options); },
      createSpan(options) { return this.createEl("span", options); },
      addEventListener(event, handler) { this[event] = handler; }
    };
    const visits = [];
    const panel = new GameReview(host, (ply, variation = []) => {
      visits.push([ply, variation]);
      panel.sync(game, human, true, ply, variation);
    });
    panel.client.analyze = analyze;
    panel.sync(game, human, true, null);
    const click = key => {
      const button = elements.find(el => el.dataset.reviewKey === key);
      assert.ok(button && !button.disabled, `missing or disabled button ${key}`);
      button.click();
    };
    return { panel, visits, click, visible: () => elements.map(el => el.textContent).join(" ") };
  }

  s.check("blind practice walks only Black's missed improvements and reveals solutions on demand", async () => {
    const game = new Chess();
    const moves = ["e4", "e5", "Nf3", "Nc6", "Bb5", "a6", "Ba4", "Nf6"].map(san => game.move(san));
    const pgn = game.pgn();
    const grades = { e4: ["blunder", "d4"], e5: ["mistake", "c5"], a6: ["miss", "Nf6"], Nf6: ["mistake", "Nf6"] };
    let searches = 0;
    const { panel, click, visits, visible } = practicePanel(game, "b", async ({ playedSan }) => {
      searches++;
      const [quality, best] = grades[playedSan] ?? ["good", playedSan];
      return { ...result(playedSan, quality), best: line([best]) };
    });
    click("practice");
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(panel.isPracticing, true);
    assert.equal(panel.canAttempt, true);
    assert.deepEqual(visits.at(-1), [1, []]);
    assert.doesNotMatch(visible(), /c5|Nf6|Вариант движка/);
    panel.tryPracticeMove(new Chess(moves[1].before).move("d5"));
    assert.equal(panel.canAttempt, true);
    assert.deepEqual(visits.at(-1), [1, []]);
    assert.match(visible(), /d5/);
    assert.doesNotMatch(visible(), /c5/);
    click("practice-hint");
    assert.equal(panel.practiceHint, "c7");
    assert.doesNotMatch(visible(), /c5/);
    panel.tryPracticeMove(new Chess(moves[1].before).move("c5"));
    assert.equal(panel.canAttempt, false);
    assert.deepEqual(visits.at(-1), [1, ["c5"]]);
    click("practice-next");
    assert.equal(panel.canAttempt, true);
    assert.equal(panel.practiceHint, null);
    assert.deepEqual(visits.at(-1), [5, []]);
    assert.doesNotMatch(visible(), /Nf6/);
    click("practice-reveal");
    assert.equal(panel.canAttempt, false);
    assert.deepEqual(visits.at(-1), [5, ["Nf6"]]);
    click("practice-finish");
    assert.equal(panel.isPracticing, false);
    assert.match(visible(), /Вариант движка/);
    click("practice");
    assert.deepEqual(visits.at(-1), [1, []]);
    assert.equal(searches, moves.length, "reopening practice reuses the completed review");
    click("toggle");
    assert.deepEqual(visits.at(-1), [null, []]);
    assert.equal(panel.isOpen, false);
    assert.equal(game.pgn(), pgn);
    return true;
  });

  s.check("retrying a failed blind analysis preserves its progress and handles an empty practice queue", async () => {
    const game = new Chess();
    game.move("e4");
    game.move("e5");
    const calls = [];
    const { panel, click, visible } = practicePanel(game, "w", async ({ playedSan }) => {
      calls.push(playedSan);
      if (calls.length === 2) throw new Error("worker interrupted");
      return playedSan === "e5" ? { ...result("e5", "mistake"), best: line(["c5"]) } : result("e4", "good");
    });
    click("practice");
    await new Promise(resolve => setImmediate(resolve));
    click("retry");
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls, ["e4", "e5", "e5"]);
    assert.equal(panel.isPracticing, true);
    assert.equal(panel.canAttempt, false);
    assert.doesNotMatch(visible(), /c5|Вариант движка/);
    click("practice-finish");
    assert.equal(panel.isPracticing, false);
    return true;
  });

  s.check("a drill from a custom starting position accepts another immediate mate", async () => {
    const fen = "7k/5K2/8/6Q1/8/8/8/8 w - - 0 1";
    const game = new Chess(fen);
    game.move("Qf6+");
    const { panel, click, visits, visible } = practicePanel(game, "w", async () =>
      ({ ...result("Qf6+", "miss"), best: line(["Qg7#"], null, 1) }));
    click("practice");
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(visits.at(-1), [0, []]);
    panel.tryPracticeMove(new Chess().move("d4"));
    assert.equal(panel.canAttempt, true);
    assert.doesNotMatch(visible(), /d4|Qg7/);
    panel.tryPracticeMove(new Chess(fen).move("Qh6#"));
    assert.equal(panel.canAttempt, false);
    assert.deepEqual(visits.at(-1), [0, ["Qh6#"]]);
    assert.deepEqual(game.history(), ["Qf6+"]);
    return true;
  });

  s.check("review analyzes both colors from the right position and opens the human's first error", async () => {
    const game = new Chess();
    const sans = ["e4", "e5", "Nf3", "Nc6"];
    const history = sans.map(san => game.move(san));
    const fen = game.fen();
    const { panel, visits } = review();
    const calls = [];
    panel.client.analyze = async (request) => {
      calls.push(request);
      return result(request.playedSan, ["blunder", "inaccuracy", "best", "mistake"][calls.length - 1]);
    };
    panel.sync(game, "b", true, null);
    await panel.start();
    assert.deepEqual(calls.map(c => c.fen), history.map(move => move.before));
    assert.deepEqual(calls.map(c => c.sanHistory), sans.map((_, i) => sans.slice(0, i)));
    assert.equal(panel.index, 3);
    assert.equal(panel.analysisAt(4, history[3]).quality, "mistake");
    assert.equal(panel.analysisAt(1, { ...history[0], before: history[2].before }), undefined);
    assert.equal(panel.analysisAt(1, { ...history[0], san: "d4" }), undefined);
    assert.equal(panel.analysisAt(0, history[0]), undefined);
    assert.deepEqual(visits.pop(), [null, undefined]); // Black's last move is the final position.

    panel.select(3, ["Nf6"]);
    assert.deepEqual(visits.pop(), [3, ["Nf6"]]);
    panel.sync(game, "b", true, 3, []); // External board navigation back to the main line.
    assert.equal(panel.index, 2);
    assert.deepEqual(panel.variation, []);
    panel.close();
    assert.deepEqual(visits.pop(), [null, undefined]);
    assert.equal(game.fen(), fen);
    assert.deepEqual(game.history(), sans);
    return true;
  });

  s.check("a failed review resumes from the unverified move, and an undo discards late results", async () => {
    const game = new Chess();
    game.move("e4");
    game.move("e5");
    const { panel, visits } = review();
    panel.sync(game, "w", true, null);
    panel.client.analyze = async ({ playedSan }) => {
      if (playedSan === "e5") throw Error("worker error");
      return result(playedSan, "good");
    };
    await panel.start();
    assert.equal(panel.status, "failed");
    assert.equal(panel.results.length, 1);
    let finish;
    panel.client.analyze = ({ playedSan }) => {
      assert.equal(playedSan, "e5");
      return new Promise(resolve => { finish = resolve; });
    };
    const pending = panel.start();
    panel.sync(game, "w", false, null);
    finish(result("e5", "good"));
    await pending;
    assert.equal(panel.results.length, 0);
    assert.equal(panel.host.hidden, true);
    assert.deepEqual(visits, []);
    return true;
  });

  s.check("the explanation names a real capture and uses the mover's side for a mating reply", () => {
    const game = new Chess();
    game.move("e4");
    game.move("d5");
    const text = describeAnalysis(game.fen(), { best: line(["exd5"]), played: line(["a3", "dxe4"]),
      quality: "mistake", lossCp: 190, depth: 3 });
    assert.match(text, /dxe4.+чёрные берут пешку на e4/);
    const mate = describeAnalysis(game.fen(),
      { best: line(["exd5"]), played: line(["a3"], null, -1), quality: "blunder", depth: 3 });
    assert.match(mate, /у чёрных.+мат в 1 ход\./);
    return true;
  });
  s.check("a recapture is described as an exchange and the reviewed alternative saves the attacked bishop", () => {
    const fen = "r3k3/p5pp/2p1P3/1p4B1/B3K3/2N4P/PPP2rPb/3R4 w q - 0 23";
    const text = describeAnalysis(fen, { best: line(["Bb3", "Rxg2"]), played: line(["Rd8+", "Rxd8", "Bxd8"]),
      quality: "mistake", depth: 3, lossCp: 285 });
    assert.match(text, /Rd8\+ Rxd8 Bxd8.+размен/);
    assert.match(text, /Bb3.+уводят слона с a4 из-под удара/);
    const good = describeAnalysis(new Chess().fen(), { best: line(["Nc3", "Nc6"]), played: line(["e4", "Nc6"]),
      quality: "good", depth: 3, lossCp: 10 });
    assert.match(good, /e4.+центр/);
    return true;
  });
  s.check("6.f3 permits the knight fork on f2, while a discovered check with two attackers is not a fork", () => {
    const text = describeAnalysis("rnb1kb1r/ppp1pppp/8/4P3/4n3/8/PPP2PPP/RNBK1BNR w kq - 1 6", {
      best: line(["Be3", "Nc6"]), played: line(["f3", "Nf2+", "Kd2"]), quality: "blunder", depth: 2, lossCp: 420
    });
    assert.match(text, /Nf2\+.+конь с f2.+вилку.+короля на d1.+ладью на h1/);
    const discovered = describeAnalysis("4k3/8/8/7r/8/8/4N3/K3R3 w - - 0 1", {
      best: line(["Nf4+"]), depth: 2
    });
    assert.match(discovered, /шах/);
    assert.doesNotMatch(discovered, /вилк/);
    return true;
  });
  s.check("book and brilliant have distinct RU/EN labels, glyphs and explanations grounded in the played move", () => {
    const en = load(explanations, { modules: { obsidian: { moment: { locale: () => "en" } } } });
    assert.equal(qualityLabel("book"), "Дебютный ход");
    assert.equal(qualityLabel("brilliant"), "Бриллиантовый ход");
    assert.equal(en.qualityLabel("book"), "Book move");
    assert.equal(en.qualityLabel("brilliant"), "Brilliant move");
    assert.notEqual(qualityGlyph("book"), qualityGlyph("good"));
    assert.equal(qualityGlyph("brilliant"), "!!");
    assert.equal(qualityGlyph("blunder"), "??");
    const book = { best: line(["Nc3"]), played: line(["e4"]), quality: "book", depth: 3 };
    assert.match(describeAnalysis(new Chess().fen(), book), /e4.+дебютную книгу.+центр/);
    assert.match(en.describeAnalysis(new Chess().fen(), book), /e4.+opening book/);
    const mate = line(["Qg8+", "Rxg8", "Nf7#"], null, 2);
    const brilliant = { best: mate, played: mate, quality: "brilliant", depth: 3 };
    const fen = "5r1k/6pp/4Q2N/8/8/8/8/K7 w - - 0 1";
    assert.match(describeAnalysis(fen, brilliant), /Qg8\+.+в жертву ферзя.+мат в 2 хода/);
    assert.match(en.describeAnalysis(fen, brilliant), /Qg8\+.+queen sacrifice.+mate in 2/);
    return true;
  });
  s.check("a forced move explains the legal restriction both in check and outside check", () => {
    const en = load(explanations, { modules: { obsidian: { moment: { locale: () => "en" } } } });
    assert.equal(qualityLabel("forced"), "Вынужденный ход");
    assert.equal(en.qualityLabel("forced"), "Forced move");
    assert.equal(qualityGlyph("forced"), "→");
    const inCheck = "1Q2kb1r/p2n1ppp/4q3/4p1B1/4P3/8/PPP2PPP/2KR4 b k - 1 16";
    assert.deepEqual(new Chess(inCheck).moves(), ["Nxb8"]);
    assert.match(describeAnalysis(inCheck, result("Nxb8", "forced")), /чёрных.+один ответ на шах.+Nxb8/);
    assert.match(en.describeAnalysis(inCheck, result("Nxb8", "forced")), /Nxb8.+only legal reply to the check/);
    const quiet = "7k/4K3/8/8/8/8/8/6R1 b - - 0 1";
    assert.deepEqual(new Chess(quiet).moves(), ["Kh7"]);
    assert.match(describeAnalysis(quiet, result("Kh7", "forced")), /один допустимый ход.+Kh7/);
    return true;
  });
  s.check("the only good move is an engine estimate with a runner-up from the mover's perspective", () => {
    const en = load(explanations, { modules: { obsidian: { moment: { locale: () => "en" } } } });
    assert.equal(qualityLabel("onlyGood"), "Единственный верный ход");
    assert.equal(en.qualityLabel("onlyGood"), "Only good move");
    assert.equal(qualityGlyph("onlyGood"), "!");
    assert.equal(qualityLabel("good"), "Хороший ход");
    assert.equal(qualityGlyph("good"), "✓");
    const fen = "3rk3/8/8/8/8/8/8/3QK3 b - - 0 12";
    assert.ok(new Chess(fen).moves().length > 1);
    const decision = { ...result("Rxd1+", "onlyGood"), alternative: line(["Rc8", "Qd7+"], -405) };
    assert.match(describeAnalysis(fen, decision), /По оценке движка.+только Rxd1\+.+чёрных.+Rc8 Qd7\+.+перевес белых в 4,05 пешки/);
    assert.match(en.describeAnalysis(fen, decision), /engine.+only Rxd1\+.+Black.+Rc8 Qd7\+.+White an advantage of 4.05 pawns/);
    const matingAlternative = { ...decision, alternative: line(["Rc8"], null, -2) };
    assert.match(describeAnalysis(fen, matingAlternative), /После Rc8 у белых есть мат в 2 хода/);
    return true;
  });
  s.check("excellent, great and missed opportunities explain the actual response and the opponent's preceding error", () => {
    const en = load(explanations, { modules: { obsidian: { moment: { locale: () => "en" } } } });
    assert.equal(qualityLabel("excellent"), "Отличный ход");
    assert.equal(qualityLabel("great"), "Переломный ход");
    assert.equal(qualityLabel("miss"), "Упущенная возможность");
    assert.equal(en.qualityLabel("excellent"), "Excellent move");
    assert.equal(en.qualityLabel("great"), "Great move");
    assert.equal(en.qualityLabel("miss"), "Missed opportunity");
    assert.notEqual(qualityGlyph("excellent"), qualityGlyph("miss"));
    assert.equal(qualityGlyph("great"), "!");
    const game = new Chess();
    const excellent = { best: line(["Nc3"], 40), played: line(["Nf3"], 25), quality: "excellent", lossCp: 15, depth: 3 };
    assert.match(describeAnalysis(game.fen(), excellent), /Nf3.+Nc3.+0,15 пешки.+развивают коня/);
    assert.match(en.describeAnalysis(game.fen(), excellent), /Nf3.+0.15 pawns.+Nc3/);

    for (const san of ["f3", "e5", "g4"]) game.move(san);
    const fen = game.fen();
    const best = line(["Qh4#"], null, 1);
    const opportunity = { previousSan: "g4", previousBest: line(["Nc3", "Nc6"]), kind: "mate" };
    const great = { best, played: best, quality: "great", opportunity, depth: 3 };
    assert.match(describeAnalysis(fen, great), /После g4 у чёрных.+мат в 1 ход.+Qh4#/);
    const miss = { ...great, played: line(["Nc6"]), quality: "miss" };
    assert.match(describeAnalysis(fen, miss), /g4.+мат.+Qh4#.+Nc6.+упущена/);
    assert.match(en.describeAnalysis(fen, miss), /g4.+Black.+mate in 1.+Qh4#.+Nc6/);
    return true;
  });
  s.check("review counts only the player's misses, cycles them, and opens the opponent's alternative at the preceding ply", async () => {
    const game = new Chess();
    for (const san of ["e4", "e5", "Nf3", "Qh4", "Nc3", "Nf6", "d4"]) game.move(san);
    const savedFen = game.fen();
    const { panel, visits } = review();
    panel.client.analyze = async ({ playedSan }) => {
      if (playedSan === "Nc3") return {
        ...result(playedSan, "miss"), best: line(["Nxh4"]), opportunity: {
          previousSan: "Qh4", previousBest: line(["Nc6", "Nc3"]), kind: "advantage"
        }
      };
      return result(playedSan, ["Qh4", "d4"].includes(playedSan) ? "miss" : "good");
    };
    panel.sync(game, "w", true, null);
    await panel.start();
    assert.equal(panel.index, 4);

    // Exercise the panel's real buttons while replacing only their DOM surface.
    const elements = [];
    const node = options => {
      const el = { ...options, dataset: {}, createEl: (_tag, o) => node(o), createSpan: node, createDiv: node,
        setAttribute() {}, addEventListener(event, fn) { this[event] = fn; } };
      elements.push(el);
      return el;
    };
    panel.host = node();
    panel.renderResults();
    const button = key => elements.find(el => el.dataset.reviewKey === key);
    assert.match(button("miss").text, /Упущенные возможности · 2/);
    button("miss").click();
    assert.equal(panel.index, 6);
    button("miss").click();
    assert.equal(panel.index, 4);
    assert.ok(elements.some(el => el.text === "Вместо 2… Qh4"));
    button("instead-1").click();
    assert.deepEqual(visits.pop(), [3, ["Nc6", "Nc3"]]);
    const replay = new Chess();
    for (const san of ["e4", "e5", "Nf3"]) replay.move(san); // before Black played Qh4
    for (const san of panel.variation) replay.move(san);
    assert.deepEqual(replay.history(), ["e4", "e5", "Nf3", "Nc6", "Nc3"]);
    panel.sync(game, "w", true, 3, ["Nc6"]); // External selection within that same line
    assert.equal(panel.index, 4);
    button("played").click();
    assert.deepEqual(visits.pop(), [5, undefined]);
    panel.close();
    assert.deepEqual(visits.pop(), [null, undefined]);
    assert.equal(game.fen(), savedFen);
    return true;
  });
  return s.report();
}
