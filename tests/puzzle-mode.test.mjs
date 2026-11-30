import assert from "node:assert/strict";
import { Chess } from "chess.js";
import { bundle, load, suite } from "./harness.mjs";

export default async function run() {
  const s = suite("puzzle mode");
  const modules = { obsidian: { moment: { locale: () => "ru" } } };
  const { PuzzleMode } = load(await bundle("src/puzzle-mode.ts"), { modules });
  const { getPuzzles } = load(await bundle("src/puzzle-catalog.ts"));
  const PUZZLES = getPuzzles();
  const { applySeriesAction, getSeriesPuzzle, isSeriesPuzzleFinished, restorePuzzleSeries, seriesPointsThrough } =
    load(await bundle("src/puzzle-series.ts"));
  const initial = new Chess().fen();
  const line = { id: "line", rating: 1020, themes: ["fork"], fen: initial, moves: ["e2e4", "e7e5", "g1f3"] };
  const mate = { id: "mate", rating: 1660, themes: ["mateIn1"], fen: "7k/5K2/8/6Q1/8/8/8/8 w - - 0 1", moves: ["g5g7"] };

  // Isolate only the surrounding app DOM and vault settings. Click the panel's
  // real actions and submit verbose legal moves like the board does.
  function mount(pool = [line, mate], solved = [], series, failed = []) {
    const elements = [];
    const writes = [];
    const root = {
      ownerDocument: { activeElement: null }, dataset: {}, addClass() {}, toggleClass() {},
      setAttribute(name, value) { (this.attr ??= {})[name] = value; },
      contains(el) { return elements.includes(el); },
      focus() { this.ownerDocument.activeElement = this; },
      querySelector(selector) {
        const keys = [...selector.matchAll(/data-puzzle-key="?([\w-]+)"?/g)].map(match => match[1]);
        return elements.find(el => keys.includes(el.dataset.puzzleKey) && !el.disabled);
      },
      empty() { elements.length = 0; },
      createEl(tag, options = {}) {
        const el = Object.assign(Object.create(root), options, { dataset: {}, tag, parentElement: this });
        elements.push(el);
        return el;
      },
      createDiv(options) { return this.createEl("div", options); },
      createSpan(options) { return this.createEl("span", options); },
      setText(text) { this.text = text; }, addEventListener(type, fn) { this[type] = fn; }
    };
    const changes = [];
    const panel = new PuzzleMode(root, external => { changes.push(external); }, () => solved,
      id => { writes.push(id); solved.push(id); const idx = failed.indexOf(id); if (idx >= 0) failed.splice(idx, 1); },
      series, () => failed, id => { if (!failed.includes(id)) failed.push(id); });
    panel.pool = pool;
    const button = key => elements.find(el => el.dataset.puzzleKey === key);
    const byClass = cls => elements.find(el => el.cls?.split(" ").includes(cls));
    const click = key => {
      const el = button(key);
      assert.ok(el && !el.disabled, `missing control ${key}`);
      el.focus();
      el.click();
    };
    const choose = (key, value) => {
      const el = button(key);
      el.value = value;
      el.change();
    };
    const text = () => elements.filter(e => e.tag !== "option").map(e => e.text ?? "").join(" ");
    const play = san => panel.tryMove(new Chess(panel.position.fen()).move(san));
    return { panel, root, click, choose, text, play, writes, solved, failed, button, byClass, changes };
  }

  function store(initialState) {
    let state = restorePuzzleSeries(initialState);
    return { read: () => state, act(expected, action) {
      state = applySeriesAction(state, expected, action, []);
      return state;
    } };
  }

  function playSolution(panel, run) {
    const uci = getSeriesPuzzle(run).moves[run.played.length];
    const board = new Chess(panel.position.fen());
    panel.tryMove(board.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] }));
  }

  s.check("the compact header shows one status and keeps controls, statistics and restart inside an accessible disclosure", () => {
    const ui = mount(undefined, [], store());
    ui.panel.open();
    const containingRow = (el, cls) => {
      while (el && el.cls !== cls) el = el.parentElement;
      return el;
    };
    assert.equal(ui.button("mode"), undefined);
    assert.equal(ui.button("restart"), undefined);
    assert.doesNotMatch(ui.text(), /Всего баллов|Баллы серии|Рейтинг|Вы сыграли/);
    assert.equal(ui.button("details").attr["aria-expanded"], "false");
    assert.ok(containingRow(ui.button("close"), "chess-puzzle-toolbar"));
    assert.ok(containingRow(ui.byClass("chess-review-reason"), "chess-puzzle-play"));
    assert.ok(containingRow(ui.button("hint"), "chess-puzzle-play"));
    assert.equal((ui.text().match(/Ход (белых|чёрных)/g) ?? []).length, 1);
    ui.click("details");
    assert.equal(ui.button("details").attr["aria-expanded"], "true");
    assert.equal(ui.root.ownerDocument.activeElement, ui.button("details"));
    assert.ok(containingRow(ui.button("mode"), "chess-puzzle-details"));
    assert.ok(containingRow(ui.byClass("chess-puzzle-series-score"), "chess-puzzle-details"));
    assert.ok(containingRow(ui.byClass("chess-series-history"), "chess-puzzle-details"));
    ui.click("restart");
    assert.equal(ui.button("reveal"), undefined);
    assert.ok(containingRow(ui.button("keep-series"), "chess-puzzle-play"));
    assert.equal(ui.root.ownerDocument.activeElement, ui.button("keep-series"));
    ui.click("keep-series");
    assert.ok(ui.button("reveal"));
    assert.equal(ui.root.ownerDocument.activeElement, ui.button("restart"));
    ui.choose("mode", "free");
    assert.ok(containingRow(ui.button("theme"), "chess-puzzle-details"));
    assert.ok(containingRow(ui.button("difficulty"), "chess-puzzle-details"));
    assert.ok(containingRow(ui.byClass("chess-review-progress"), "chess-puzzle-details"));
    ui.click("details");
    assert.equal(ui.button("theme"), undefined);
    assert.ok(ui.button("hint"));
    return true;
  });

  s.check("the default series pays exactly once on the twelfth solve; provisional tier points, restart and completed history remain visible", () => {
    const shared = store();
    const ui = mount(undefined, [], shared);
    ui.panel.open();
    assert.match(ui.text(), /Задача 1\/12/);
    assert.ok(!ui.button("next") && !ui.button("theme"));
    assert.match(ui.button("reveal").text, /без зачёта/);
    const first = shared.read().active;
    ui.click("hint");
    assert.ok(ui.panel.hintSquare);
    assert.equal(shared.read().active, first, "source-only hints keep the series eligible");
    ui.click("details");
    for (let i = 0; i < 12; i++) {
      assert.equal(shared.read().active.index, i);
      assert.match(ui.text(), i < 5 ? /Лёгкая/ : i < 9 ? /Средняя/ : /Сложная/);
      while (ui.panel.canAttempt) playSolution(ui.panel, shared.read().active);
      assert.ok(ui.text().includes(`${seriesPointsThrough(i + 1)} / 22`));
      if (i < 11) ui.click("next");
    }
    assert.equal(shared.read().history.length, 1);
    assert.match(ui.text(), /Всего баллов · 22/);
    assert.match(ui.text(), /Последнее прохождение/);
    assert.deepEqual(ui.writes, [], "the shared port is the one place that credits a series puzzle");
    ui.click("close");
    ui.panel.open();
    assert.equal(shared.read().history.length, 1);
    ui.click("new-series");
    const next = shared.read().active;
    assert.ok(next.ids.every(id => !first.ids.includes(id)));
    assert.equal(next.index, 0);
    return true;
  });

  s.check("a wrong move disqualifies the series, rejects a stale second pane, and survives reloading a partially played puzzle", () => {
    // Start at a multi-step puzzle so the save has both an actual solver move and an automatic reply.
    const ids = [
      ...PUZZLES.filter(p => p.rating < 1200 && p.moves.length >= 3).slice(0, 5),
      ...PUZZLES.filter(p => p.rating >= 1200 && p.rating < 1600).slice(0, 4),
      ...PUZZLES.filter(p => p.rating >= 1600).slice(0, 3)
    ].map(p => p.id);
    const shared = store({ active: { ids, index: 0, played: [], clean: true, shown: false, lastShown: false, wrong: null }, history: [] });
    const first = mount(undefined, [], shared), second = mount(undefined, [], shared);
    first.panel.open();
    second.panel.open();
    const current = shared.read().active;
    const wrong = new Chess(first.panel.position.fen()).moves({ verbose: true })
      .find(m => m.lan !== getSeriesPuzzle(current).moves[0] && !m.san.endsWith("#"));
    first.click("hint");
    const source = first.panel.hintSquare;
    first.panel.tryMove(wrong);
    assert.equal(first.panel.hintSquare, source);
    assert.equal(shared.read().active.clean, false);
    assert.equal(shared.read().active.wrong, wrong.san);
    playSolution(second.panel, current);
    assert.deepEqual(shared.read().active.played, []);
    assert.match(second.text(), /Без баллов/);
    assert.equal(first.byClass("chess-review-reason").text, `${wrong.san}? Ход с ${source} · Без баллов`);
    assert.doesNotMatch(first.text(), /Попробуйте другой ход|Ход (белых|чёрных)|Тренировочная серия/);
    first.click("details");
    first.click("restart");
    first.click("keep-series");
    assert.deepEqual(shared.read().active.ids, ids);
    playSolution(first.panel, shared.read().active);
    second.panel.refreshProgress();
    assert.equal(second.changes.at(-1), true, "remote refresh must not take keyboard focus");
    assert.equal(second.panel.position.fen(), first.panel.position.fen());
    const saved = store(JSON.parse(JSON.stringify(shared.read())));
    const restored = mount(undefined, [], saved);
    restored.panel.open();
    assert.equal(restored.panel.position.fen(), first.panel.position.fen());
    assert.match(restored.text(), /Без баллов/);
    restored.click("details");
    restored.choose("mode", "free");
    assert.ok(restored.button("theme"));
    restored.choose("mode", "series");
    assert.equal(restored.panel.position.fen(), first.panel.position.fen());
    for (let i = 0; i < 12; i++) {
      while (restored.panel.canAttempt) playSolution(restored.panel, saved.read().active);
      if (i < 11) restored.click("next");
    }
    assert.equal(saved.read().history.length, 0);
    assert.match(restored.text(), /Тренировочная серия пройдена/);
    assert.match(restored.text(), /Всего баллов · 0/);
    return true;
  });

  s.check("reveal immediately forfeits series credit, and remote advancement or restart invalidates the old buttons", () => {
    const shared = store();
    const one = mount(undefined, [], shared), two = mount(undefined, [], shared);
    one.panel.open();
    two.panel.open();
    const staleReveal = two.button("reveal");
    const previous = shared.read().active;
    one.click("reveal");
    const shown = shared.read().active;
    assert.equal(shown.clean, false);
    assert.ok(shown.shown && shown.lastShown);
    staleReveal.click();
    assert.equal(shared.read().active, shown);
    assert.equal(two.panel.position.fen(), one.panel.position.fen());
    while (!isSeriesPuzzleFinished(shared.read().active)) one.click("reveal");
    one.click("details");
    one.click("restart");
    one.click("confirm-restart");
    assert.ok(shared.read().active.ids.every(id => !previous.ids.includes(id)));
    two.panel.refreshProgress();
    assert.equal(two.panel.position.fen(), one.panel.position.fen());
    assert.doesNotMatch(two.text(), /Без баллов/);
    two.click("details");
    assert.match(two.text(), /Без ошибок/);
    return true;
  });
  s.check("invalid candidates keep the position; a source hint and a complete player/defender line earn exactly one credit", () => {
    const { panel, root, click, text, play, writes, button } = mount();
    assert.ok(root.hidden);
    assert.equal(button("open"), undefined, "the board toolbar supplies the only launcher");
    panel.open();
    assert.equal(panel.playerColor, "w");
    assert.doesNotMatch(text(), /Вилка|Nf3|e4/);
    play("d4");
    assert.equal(panel.position.fen(), initial);
    assert.match(text(), /d4/);
    click("hint");
    assert.equal(panel.hintSquare, "e2");
    assert.doesNotMatch(text(), /e4/);
    play("e4");
    assert.deepEqual(panel.position.history(), ["e4", "e5"]);
    assert.equal(panel.lastMove.san, "e5");
    assert.equal(panel.hintSquare, null);
    panel.tryMove(new Chess(initial).move("e4")); // stale board input
    assert.deepEqual(panel.position.history(), ["e4", "e5"]);
    play("Nf3");
    assert.equal(panel.canAttempt, false);
    assert.deepEqual(writes, ["line"]);
    click("details");
    assert.match(text(), /Решено · 1 \/ 2/);
    assert.match(text(), /Вилка/);
    click("next");
    assert.equal(panel.position.fen(), mate.fen);
    return true;
  });

  s.check("a shown move stays uncredited after close/reopen and later manual moves; replaying from scratch can earn credit", () => {
    const { panel, click, play, writes, button } = mount();
    panel.open();
    click("reveal");
    const fen = panel.position.fen();
    click("close");
    assert.equal(panel.position, null);
    assert.equal(panel.canAttempt, false);
    panel.open();
    assert.equal(panel.position.fen(), fen);
    play("Nf3");
    assert.deepEqual(writes, []);
    assert.ok(button("retry") && button("next"));
    click("retry");
    assert.equal(panel.position.fen(), initial);
    play("e4");
    play("Nf3");
    assert.deepEqual(writes, ["line"]);
    return true;
  });

  s.check("an alternative mating move earns credit; skipping and repeating rotate away from the current puzzle", () => {
    const { panel, click, text, play, solved, writes } = mount();
    panel.open();
    click("next");
    assert.equal(panel.position.fen(), mate.fen);
    click("next");
    assert.equal(panel.position.fen(), initial);
    click("next");
    play("Qh6#"); // the fixture's published solution is Qg7#
    assert.deepEqual(writes, ["mate"]);
    assert.equal(panel.lastMove.san, "Qh6#");
    solved.push("line"); // another leaf just solved the last matching puzzle
    panel.refreshProgress();
    click("details");
    assert.match(text(), /Решено · 2 \/ 2/);
    click("repeat");
    assert.equal(panel.position.fen(), initial);
    play("e4");
    play("Nf3");
    assert.deepEqual(writes, ["mate"], "repetition must not write duplicate credit");
    return true;
  });

  s.check("empty and completed pools have no playable position; theme and rating selectors start matching real catalogue entries", () => {
    const done = mount([mate], ["mate"]);
    done.panel.open();
    assert.equal(done.panel.position, null);
    assert.match(done.text(), /решили все задачи/);
    done.click("repeat");
    assert.equal(done.panel.position.fen(), mate.fen);

    const empty = mount([]);
    empty.panel.open();
    assert.equal(empty.panel.canAttempt, false);
    assert.match(empty.text(), /пока нет/);
    empty.click("reset-filters");
    const fork = PUZZLES.find(p => p.themes.includes("fork"));
    assert.ok(fork);
    empty.click("details");
    empty.choose("theme", "fork");
    empty.choose("difficulty", fork.rating < 1200 ? "easy" : fork.rating < 1600 ? "medium" : "hard");
    const matches = PUZZLES.filter(p => p.fen === empty.panel.position.fen());
    assert.ok(matches.some(p => p.themes.includes("fork") &&
      (p.rating < 1200) === (fork.rating < 1200) && (p.rating >= 1600) === (fork.rating >= 1600)));
    return true;
  });

  s.check("wrong moves and reveals populate the mistakes filter, and clean solves clear it; alternative mate-in-2 lines are accepted", () => {
    const dualMate2 = {
      id: "dual2",
      rating: 1300,
      themes: ["mateIn2"],
      fen: "7k/6pp/3b4/8/8/8/6PP/3RR1K1 w - - 0 1",
      moves: ["d1d8", "d6f8", "d8f8"]
    };
    const realPuzzle = PUZZLES.find(p => p.moves.length >= 3);
    const ui = mount([dualMate2, realPuzzle]);
    ui.panel.open();
    assert.equal(ui.panel.position.fen(), dualMate2.fen);
    ui.play("Re8+"); // alternative forced mate-in-2 instead of Rd8+
    const step1 = ui.panel.consumeTransition();
    assert.equal(step1?.player?.san, "Re8+");
    assert.equal(step1?.reply?.san, "Bf8");
    assert.deepEqual(ui.panel.position.history(), ["Re8+", "Bf8"]);
    const review = mount([dualMate2]);
    review.panel.open();
    review.play("Re8+");
    review.click("hint");
    assert.equal(review.panel.hintSquare, "e8");
    review.click("reveal");
    assert.ok(review.panel.position.isCheckmate());
    assert.deepEqual(review.writes, []);
    ui.play("Rxf8#");
    assert.equal(ui.panel.canAttempt, false);
    assert.ok(ui.writes.includes("dual2"));

    ui.click("next");
    assert.equal(ui.panel.position.fen(), realPuzzle.fen);
    const wrong = new Chess(realPuzzle.fen).moves({ verbose: true })
      .find(m => m.lan !== realPuzzle.moves[0] && !m.san.endsWith("#"));
    ui.panel.tryMove(wrong);
    assert.deepEqual(ui.failed, [realPuzzle.id]);
    assert.equal(ui.panel.consumeTransition()?.wrong, true);
    ui.click("details");
    ui.choose("theme", "mistakes");
    assert.equal(ui.panel.position.fen(), realPuzzle.fen);
    while (ui.panel.canAttempt) {
      const uci = realPuzzle.moves[ui.panel.position.history().length];
      const board = new Chess(ui.panel.position.fen());
      ui.panel.tryMove(board.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] }));
    }
    assert.deepEqual(ui.failed, []);
    return true;
  });
  return s.report();
}
