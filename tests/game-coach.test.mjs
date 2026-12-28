import assert from "node:assert/strict";
import { bundle, load, suite } from "./harness.mjs";

class ElementStub {
  children = [];
  handlers = {};
  classes = new Set();
  constructor(doc = { activeElement: null }, options = {}) {
    this.ownerDocument = doc;
    this.text = options.text ?? "";
    if (options.cls) options.cls.split(/\s+/).filter(Boolean).forEach(c => this.classes.add(c));
  }
  createEl(_tag, options) { const child = new ElementStub(this.ownerDocument, options); this.children.push(child); return child; }
  createDiv(options) { return this.createEl("div", options); }
  focus() { this.ownerDocument.activeElement = this; }
  contains(el) { return el === this || this.children.some(child => child.contains(el)); }
  setText(text) { this.text = text; }
  addEventListener(name, fn) { this.handlers[name] = fn; }
  setAttribute(name, value) { this[name] = value; }
  addClass(name) { this.classes.add(name); }
  removeClass(...names) { names.forEach(name => this.classes.delete(name)); }
  toggleClass(name, value) { if (value) this.addClass(name); else this.removeClass(name); }
}

export default async function run() {
  const s = suite("game coach");
  const modules = { obsidian: { moment: { locale: () => "ru" } } };
  const { GameCoach } = load(await bundle("src/game-coach.ts"), { modules });
  const { GameController } = load(await bundle("src/game-controller.ts"));
  function setup(analyzePlayed, onRetried) {
    const controller = new GameController();
    const host = new ElementStub();
    const cells = new Map();
    const rebuildBoard = () => {
      for (const square of ["e2", "e4", "g1", "f3"]) cells.set(square, new ElementStub(host.ownerDocument));
    };
    rebuildBoard();
    const board = {
      querySelectorAll: selector => [...cells.values()].filter(cell =>
        selector.split(", ").some(cls => cell.classes.has(cls.slice(1)))),
      querySelector: selector => selector.includes("tabindex") ? cells.get("e2") : cells.get(selector.match(/"(.+)"/)[1])
    };
    const coach = new GameCoach(host, board, controller, () => {}, analyzePlayed, onRetried);
    coach.sync(true, false);
    return { coach, board, controller, rebuildBoard };
  }
  const best = { san: ["e4", "e5"], scoreCp: 35, mateIn: null };
  s.check("the first hint marks only the piece after a repaint, and reveal marks both ends without playing the move", async () => {
    const { coach, board, controller, rebuildBoard } = setup();
    const original = controller.chess.fen();
    coach.client.analyze = async ({ fen }) => {
      assert.equal(fen, original);
      return { best, depth: 2 };
    };
    await coach.ask();
    assert.match(coach.message.text, /e2/);
    assert.doesNotMatch(coach.message.text, /e4/);
    assert.equal(coach.action.text, "Показать ход");
    assert.ok(coach.host.classes.has("chess-coach-visual-hint")); // The status text remains available to screen readers.
    assert.deepEqual(board.querySelectorAll(".chess-coach-piece"), [board.querySelector('[data-square="e2"]')]);
    assert.equal(board.querySelectorAll(".chess-coach-square").length, 0);
    rebuildBoard();
    coach.paint();
    assert.deepEqual(board.querySelectorAll(".chess-coach-piece"), [board.querySelector('[data-square="e2"]')]);
    assert.equal(board.querySelectorAll(".chess-coach-square").length, 0);
    coach.action.handlers.click();
    assert.match(coach.message.text, /e2 → e4/);
    assert.equal(coach.host.classes.has("chess-coach-visual-hint"), false);
    assert.equal(board.querySelectorAll(".chess-coach-piece").length, 0);
    assert.deepEqual(board.querySelectorAll(".chess-coach-square"), [
      board.querySelector('[data-square="e2"]'), board.querySelector('[data-square="e4"]')
    ]);
    coach.sync(false, false);
    assert.equal(board.querySelectorAll(".chess-coach-piece, .chess-coach-square").length, 0);
    assert.equal(controller.chess.fen(), original);
    return true;
  });
  s.check("a tactical hint keeps its text visible and clears its source marker on the next human move", async () => {
    const { coach, board, controller } = setup(async () => ({ best, played: best, quality: "good", depth: 2 }));
    coach.client.analyze = async () => ({ best: { san: ["Nf3"] }, depth: 2 });
    await coach.ask();
    assert.ok(!coach.host.classes.has("chess-coach-visual-hint"));
    assert.match(coach.message.text, /g1/);
    assert.deepEqual(board.querySelectorAll(".chess-coach-piece"), [board.querySelector('[data-square="g1"]')]);
    assert.equal(board.querySelectorAll(".chess-coach-square").length, 0);
    controller.applyHumanMove("e2", "e4");
    coach.sync(true, false);
    coach.paint();
    assert.equal(board.querySelectorAll(".chess-coach-piece, .chess-coach-square").length, 0);
    return true;
  });

  s.check("a stale hint cannot replace feedback, even when the bot has already replied", async () => {
    const { coach, controller } = setup();
    const jobs = [];
    coach.client.analyze = request => new Promise(resolve => jobs.push({ request, resolve }));
    const pending = coach.ask();
    controller.applyHumanMove("e2", "e4");
    coach.sync(true, false);
    controller.lastMove = controller.chess.move("e5");
    coach.sync(true, false);
    assert.equal(jobs.length, 2);
    assert.equal(jobs[1].request.playedSan, "e4");
    assert.deepEqual(jobs[1].request.sanHistory, []);
    jobs[1].resolve({ best, played: best, quality: "best", depth: 2 });
    jobs[0].resolve({ best });
    await pending;
    assert.match(coach.message.text, /1\.e4 · Лучший ход/);
    assert.equal(coach.action.text, "Нужен намёк");
    assert.equal(coach.action.disabled, false);
    return true;
  });

  const flush = () => new Promise(resolve => setImmediate(resolve));
  const feedback = {
    quality: "mistake", best: { san: ["exd5"], scoreCp: 100, mateIn: null },
    played: { san: ["a3", "dxe4"], scoreCp: -90, mateIn: null }, lossCp: 190, depth: 3
  };
  function practice(onRetried) {
    const analyzed = [];
    const { controller, coach, board } = setup(async move => { analyzed.push(move.san); return feedback; }, onRetried);
    controller.chess.move("e4");
    controller.lastMove = controller.chess.move("d5");
    const before = controller.chess.fen();
    controller.onChange(() => coach.sync(true, false));
    const bad = controller.applyHumanMove("a2", "a3");
    return { controller, coach, board, before, bad, analyzed };
  }

  s.check("retry hides the solution, undoes only the held move, and leaves the coach ready for a requested hint", async () => {
    let restored;
    const { controller, coach, before, bad, analyzed } = practice(move => { restored = move; });
    await flush(); // The evaluation arrives before the controller announces its offer.
    assert.match(coach.message.text, /2\.a3 · Ошибка.+взять на e4/);
    assert.doesNotMatch(coach.message.text, /exd5/);
    const held = controller.waitForCoachDecision(bad, Promise.resolve("mistake"));
    await flush();
    assert.equal(coach.choices.hidden, false);
    assert.equal(coach.action.hidden, true);
    assert.equal(coach.choices.children[0].text, "Попробовать другой ход");
    assert.equal(coach.choices.children[1].text, "Оставить мой ход");
    coach.choices.children[0].handlers.click();
    await held;
    assert.equal(restored, bad);
    assert.equal(controller.chess.fen(), before);
    assert.deepEqual(controller.chess.history(), ["e4", "d5"]);
    coach.sync(true, false);
    assert.equal(coach.choices.hidden, true);
    assert.equal(coach.message.text, "Попробуйте другой ход.");
    assert.equal(coach.action.hidden, false);
    assert.deepEqual(analyzed, ["a3"]);
    coach.client.analyze = async () => ({ best: feedback.best, depth: 3 });
    await coach.ask();
    assert.doesNotMatch(coach.message.text, /exd5/);
    assert.equal(coach.action.text, "Показать ход");
    coach.sync(true, false);
    assert.doesNotMatch(coach.message.text, /Попробуйте другой ход/);
    return true;
  });

  s.check("keeping a move restores board focus, clears both choices, and enables full feedback", async () => {
    const { coach, controller, bad, board } = practice();
    const held = controller.waitForCoachDecision(bad, Promise.resolve("mistake"));
    await flush();
    const keep = coach.choices.children[1];
    keep.focus();
    keep.handlers.click();
    await held;
    assert.equal(controller.lastMove, bad);
    assert.equal(controller.pendingCoachRetry, null);
    assert.equal(coach.choices.hidden, true);
    assert.equal(coach.host.ownerDocument.activeElement, board.querySelector('[role="gridcell"][tabindex="0"]'));
    assert.match(coach.message.text, /exd5/);
    return true;
  });
  s.check("a retry in another pane survives history browsing and a late local grade", async () => {
    const { coach, board, controller, bad } = practice();
    let settle;
    const second = new GameCoach(new ElementStub(), board, controller, () => {},
      () => new Promise(resolve => { settle = resolve; }));
    let browsing = false;
    controller.onChange(() => second.sync(true, browsing));
    second.sync(true, browsing);
    const held = controller.waitForCoachDecision(bad, Promise.resolve("mistake"));
    await flush();
    assert.equal(second.choices.hidden, false);
    browsing = true;
    second.sync(true, browsing);
    coach.choices.children[0].handlers.click();
    await held;
    browsing = false;
    second.sync(true, browsing);
    settle(feedback);
    await flush();
    assert.equal(second.message.text, "Попробуйте другой ход.");
    assert.equal(second.choices.hidden, true);
    assert.equal(second.action.hidden, false);
    return true;
  });

  s.check("finished games automatically trigger a post-game coach debrief, reuse cached grades, and jump to cited moves", async () => {
    const controller = new GameController();
    const host = new ElementStub();
    const board = { querySelectorAll: () => [], querySelector: () => null };
    const cachedMoves = new Map();
    const recorded = [];
    const jumpedPlies = [];

    for (const san of ["e4", "e5", "Nf3", "Nc6", "Bc4", "Nf6", "Ng5", "Bc5", "Nxf7", "Qe7", "Nxh8"]) {
      controller.lastMove = controller.chess.move(san);
    }
    controller.resign();
    controller.statsRecorded = { level: 5, outcome: "loss", ratingBefore: 900, ratedGamesBefore: 5, ratingDelta: -14 };

    const history = controller.chess.history({ verbose: true });
    // Pre-cache the first human move to prove peekAnalysis is reused without worker calls.
    cachedMoves.set("e4", Promise.resolve({
      best: { san: ["e4"], scoreCp: 30, mateIn: null },
      played: { san: ["e4"], scoreCp: 30, mateIn: null },
      quality: "book",
      lossCp: 0,
      depth: 3
    }));

    const coach = new GameCoach(host, board, controller, () => {}, undefined, undefined, {
      peekAnalysis: move => cachedMoves.get(move.san),
      rememberAnalysis: (move, _before, res) => cachedMoves.set(move.san, Promise.resolve(res)),
      playerRating: () => 886,
      recentHistory: () => [],
      onRecordSummary: rec => recorded.push(rec),
      onSelectPly: ply => jumpedPlies.push(ply)
    });

    const workerCalls = [];
    coach.client.analyze = async req => {
      workerCalls.push(req.playedSan);
      if (req.playedSan === "Nxf7") {
        return {
          best: { san: ["Bxf7+"], scoreCp: 220, mateIn: null },
          played: { san: ["Nxf7", "Rf8"], scoreCp: -90, mateIn: null },
          quality: "mistake",
          lossCp: 310,
          depth: 3
        };
      }
      return {
        best: { san: [req.playedSan], scoreCp: 40, mateIn: null },
        played: { san: [req.playedSan], scoreCp: 40, mateIn: null },
        quality: "best",
        lossCp: 0,
        depth: 3
      };
    };

    coach.sync(true, false, false, history.length);
    for (let i = 0; i < 12; i++) await flush();

    assert.equal(host.hidden, false);
    assert.equal(coach.summaryEl.hidden, false);
    assert.ok(!workerCalls.includes("e4"), "cached move e4 must not be re-analyzed");
    assert.deepEqual(workerCalls, ["Nf3", "Bc4", "Ng5", "Nxf7", "Nxh8"]);
    assert.equal(recorded.length, 1);

    const collectText = el => [el.text, ...el.children.map(collectText)].filter(Boolean).join(" ");
    const allText = collectText(coach.summaryEl);
    assert.match(allText, /Эта партия/);
    assert.match(allText, /Точность/);
    assert.match(allText, /~886 \(−14\)/);
    assert.match(allText, /Что получилось хорошо/);
    assert.match(allText, /Над чем поработать/);

    const findChip = el => (el.classes?.has("chess-coach-move-chip") ? el : el.children.map(findChip).find(Boolean));
    const chip = findChip(coach.summaryEl);
    assert.ok(chip, "expected clickable move chip in post-game summary");
    chip.handlers.click();
    assert.equal(jumpedPlies.length, 1);

    // Blind mistake practice hides the coach summary so solutions are never spoiled.
    coach.sync(true, true, true, 8);
    assert.equal(host.hidden, true);
    coach.sync(true, true, false, 8);
    assert.equal(host.hidden, false);
    return true;
  });
  return s.report();
}
