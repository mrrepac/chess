import assert from "node:assert/strict";
import { Chess } from "chess.js";
import { bundle, load, suite } from "./harness.mjs";

// Obsidian's element helpers, with only the selectors the rendered badges use.
class Element {
  constructor(parentElement = null, { cls = "", text = "", attr = {} } = {}) {
    this.parentElement = parentElement;
    this.classes = new Set(cls.split(" "));
    this.text = text;
    this.attributes = { ...attr };
    this.children = [];
    this.dataset = {};
    this.style = {};
  }
  createEl(_tag, options) {
    const child = new Element(this, options);
    this.children.push(child);
    return child;
  }
  createDiv(options) { return this.createEl("div", options); }
  createSpan(options) { return this.createEl("span", options); }
  addClass(name) { this.classes.add(name); }
  toggleClass(name, value) { if (value) this.classes.add(name); else this.classes.delete(name); }
  setAttribute(name, value) { this.attributes[name] = value; }
  empty() { this.children = []; this.text = ""; }
  setText(text) { this.empty(); this.text = text; }
  remove() { this.parentElement.children = this.parentElement.children.filter(child => child !== this); }
  get textContent() { return this.text + this.children.map(child => child.textContent).join(" "); }
  querySelector(selector) {
    const square = selector.match(/^\[data-square="([a-h][1-8])"\]$/)?.[1];
    for (const child of this.children) {
      if (square ? child.dataset.square === square : child.classes.has(selector.slice(1))) return child;
      const nested = child.querySelector(selector);
      if (nested) return nested;
    }
    return null;
  }
}

const flush = () => new Promise(resolve => setImmediate(resolve));
const line = (san, cp, mateIn = null) => ({ san: [san], scoreCp: cp, mateIn });
function graded(san, quality, cp = 0, mateIn = null) {
  const played = line(san, cp, mateIn);
  return { best: played, played, quality, depth: 3 };
}

export default async function run() {
  const s = suite("board analysis");
  const modules = { obsidian: { moment: { locale: () => "ru" },
    setTooltip: (el, message) => el.setAttribute("aria-label", message) } };
  const { BoardAnalysis, whiteEvaluation } = load(await bundle("src/board-analysis.ts"), { modules });
  const { EvaluationBar } = load(await bundle("src/evaluation-bar.ts"), { modules });

  function setup(reviewed = () => undefined) {
    const frame = new Element(), board = new Element(), rows = new Element();
    for (const file of "abcdefgh") for (const rank of "12345678") {
      board.createDiv().dataset.square = file + rank;
    }
    const view = new BoardAnalysis(rows, board, new EvaluationBar(frame), reviewed);
    const jobs = [];
    for (const client of Object.values(view.clients)) {
      client.analyze = request => new Promise((resolve, reject) => jobs.push({ request, resolve, reject }));
    }
    return { view, board, rows, jobs, bar: frame.querySelector(".chess-eval"),
      label: frame.querySelector(".chess-eval-number"), fill: frame.querySelector(".chess-eval-white") };
  }

  s.check("a fast bot reply retains both visible move grades without duplicating the player's search", async () => {
    const { view, board, rows, jobs, bar, label, fill } = setup();
    const game = new Chess();
    const human = game.move("e4");
    view.sync(game, game, human, null, [], false);
    const subscribed = view.analyzeMove(human, []);
    assert.equal(view.analyzeMove(human, []), subscribed);
    const bot = game.move("c5");
    view.sync(game, game, bot, null, [], false);
    assert.deepEqual(jobs.map(job => job.request.playedSan), ["e4", "c5"]);
    assert.deepEqual(jobs[1].request.sanHistory, ["e4"]);
    assert.match(rows.textContent, /1\.e4.*1…c5/);
    jobs[1].resolve(graded("c5", "good", 80));
    await flush();
    jobs[0].resolve(graded("e4", "book", 35));
    await subscribed;
    await flush();
    assert.match(rows.children[0].textContent, /1\.e4.+Дебютный ход/);
    assert.match(rows.children[1].textContent, /1…c5.+Хороший ход/);
    assert.deepEqual(rows.children.map(el => el.dataset.quality), ["book", "good"]);
    assert.match(rows.children[0].textContent, /Вы.+1\.e4/);
    assert.match(rows.children[1].textContent, /Бот.+1…c5/);
    assert.equal(board.querySelector(".chess-previous-grade").parentElement.dataset.square, "e4");
    assert.equal(board.querySelector(".chess-square-grade").parentElement.dataset.square, "c5");
    assert.equal(board.querySelector(".chess-square-grade").textContent, "✓");
    assert.equal(label.textContent, "−0,8");
    assert.equal(bar.dataset.leader, "black");
    assert.ok(parseFloat(fill.style.height) < 50);
    view.sync(game, game, bot, null, [], true);
    assert.equal(jobs.length, 2);
    assert.ok(bar.classes.has("flipped"));
    assert.equal(label.textContent, "−0,8");
    return true;
  });

  s.check("a capture removes the previous owner's badge, including en passant with the player as Black", async () => {
    const { view, rows, board, jobs } = setup();
    const game = new Chess();
    for (const san of ["e4", "a6", "e5"]) game.move(san);
    game.move("d5");
    const capture = game.move("exd6");
    view.sync(game, game, capture, null, [], true, "b");
    for (const job of jobs) job.resolve(graded(job.request.playedSan, "good"));
    await flush();
    assert.match(rows.children[0].textContent, /Вы.+2…d5/);
    assert.match(rows.children[1].textContent, /Бот.+3\.exd6/);
    assert.equal(board.querySelector(".chess-previous-grade"), null);
    assert.equal(board.querySelector(".chess-square-grade").parentElement.dataset.square, "d6");
    return true;
  });

  s.check("mate and stalemate immediately show their terminal result and still grade the final move", async () => {
    const endings = [
      { game: new Chess(), moves: ["f3", "e5", "g4", "Qh4#"], text: "0–1", fill: "0%", side: "black" },
      { game: new Chess("7k/5K2/8/6Q1/8/8/8/8 w - - 0 1"), moves: ["Qg6"], text: "½–½", fill: "50%", side: "neutral" }
    ];
    for (const ending of endings) {
      const { view, board, rows, jobs, label, fill, bar } = setup();
      const last = ending.moves.map(san => ending.game.move(san)).pop();
      view.sync(ending.game, ending.game, last, null, [], true);
      assert.equal(label.textContent, ending.text);
      assert.equal(fill.style.height, ending.fill);
      for (const job of jobs) job.resolve(graded(job.request.playedSan, "best", 315));
      await flush();
      assert.equal(label.textContent, ending.text);
      assert.equal(bar.dataset.leader, ending.side);
      assert.equal(rows.children.at(-1).dataset.quality, "best");
      assert.equal(board.querySelector(".chess-square-grade").parentElement.dataset.square, last.to);
    }
    return true;
  });

  s.check("an adjacent live move keeps the previous estimate marked as updating until its own result arrives", async () => {
    const { view, jobs, bar, label } = setup();
    const game = new Chess();
    const white = game.move("d4");
    view.sync(game, game, white, null, [], false);
    jobs[0].resolve(graded("d4", "book", 40));
    await flush();
    assert.equal(label.textContent, "+0,4");
    const black = game.move("Nf6");
    view.sync(game, game, black, null, [], false);
    view.sync(game, game, black, null, [], true);
    assert.equal(label.textContent, "+0,4");
    assert.equal(bar.attributes["aria-busy"], "true");
    assert.match(bar.attributes["aria-label"], /Уточняется/);
    jobs[1].resolve(graded("Nf6", "book", -20));
    await flush();
    assert.equal(label.textContent, "+0,2");
    assert.equal(bar.attributes["aria-busy"], "false");
    assert.doesNotMatch(bar.attributes["aria-label"], /Уточняется/);
    return true;
  });

  s.check("historical positions ignore later replies and reuse the pending calculation for the selected move", async () => {
    const { view, rows, board, label, jobs } = setup();
    const game = new Chess();
    const first = game.move("d4");
    view.sync(game, game, first, null, [], false);
    const second = game.move("d5");
    view.sync(game, game, second, null, [], false);
    const replay = new Chess();
    const sameMove = replay.move("d4");
    view.sync(game, replay, sameMove, 1, [], false);
    assert.equal(jobs.length, 2);
    jobs[0].resolve(graded("d4", "book", 70));
    await flush();
    jobs[1].resolve(graded("d5", "blunder", -445));
    await flush();
    assert.equal(rows.children.length, 1);
    assert.match(rows.textContent, /d4.+Дебютный ход/);
    assert.equal(label.textContent, "+0,7");
    assert.equal(board.querySelector(".chess-square-grade").parentElement.dataset.square, "d4");
    return true;
  });

  s.check("a completed review supplies the main-line grade immediately and a hypothetical line is evaluated independently", async () => {
    const lookups = [];
    const { view, rows, jobs } = setup((ply, move) => {
      lookups.push([ply, move.san]);
      return graded(move.san, "good", 10);
    });
    const game = new Chess();
    const move = game.move("Nf3");
    view.sync(game, game, move, 1, [], false);
    assert.deepEqual(lookups, [[1, "Nf3"]]);
    assert.equal(jobs.length, 0);
    assert.equal(rows.children[0].dataset.quality, "good");
    const variation = new Chess();
    const alternate = variation.move("Nc3");
    view.sync(game, variation, alternate, 0, ["Nc3"], false);
    assert.equal(lookups.length, 1);
    assert.equal(jobs[0].request.playedSan, "Nc3");
    jobs[0].resolve(graded("Nc3", "best"));
    await flush();
    assert.equal(rows.children[0].dataset.quality, "best");
    return true;
  });

  s.check("mating distances are relative to the position displayed, with White positive in both orientations", () => {
    assert.deepEqual(whiteEvaluation(line("Qg8+", null, 2), "w", false), { mateIn: 2 });
    assert.deepEqual(whiteEvaluation(line("Qg8+", null, 2), "w", true), { mateIn: 1 });
    assert.deepEqual(whiteEvaluation(line("Qg2+", null, 2), "b", true), { mateIn: -1 });
    assert.deepEqual(whiteEvaluation(line("Kh1", null, -2), "w", true), { mateIn: -2 });
    assert.deepEqual(whiteEvaluation(line("Qh4#", null, 1), "b", true), { winner: "b" });
    return true;
  });
  return s.report();
}
