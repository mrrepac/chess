import assert from "node:assert/strict";
import { Chess } from "chess.js";
import { bundle, load, suite } from "./harness.mjs";

export default async function run() {
  const s = suite("puzzle series");
  const { applySeriesAction: apply, getSeriesPuzzle: puzzle, restorePuzzleSeries: restore,
    isSeriesPuzzleFinished: finished, SERIES_POINTS, seriesPointsThrough } = load(await bundle("src/puzzle-series.ts"));
  const step = (state, action) => apply(state, state.active, action, []);
  const start = () => step(restore(null), { kind: "start" });
  function complete(state) {
    while (!finished(state.active) || state.active.index !== 11) {
      const run = state.active;
      const action = finished(run) ? { kind: "next" } : { kind: "play", uci: puzzle(run).moves[run.played.length] };
      state = step(state, action);
      assert.notEqual(state.active, run);
    }
    return state;
  }
  function withFirstPuzzle(id) {
    const state = start(), ids = [...state.active.ids];
    const already = ids.indexOf(id);
    if (already >= 0) ids[already] = ids[0];
    ids[0] = id;
    return restore({ active: { ...state.active, ids }, history: [] });
  }
  s.check("sets have 5 easy, 4 medium, 3 hard, with distinct puzzles and no overlap on restart", () => {
    const state = start(), ids = state.active.ids;
    assert.equal(new Set(ids).size, 12);
    assert.deepEqual(ids.map((_, index) => {
      const { rating } = puzzle({ ...state.active, index });
      return rating < 1200 ? 1 : rating < 1600 ? 2 : 3;
    }), [1,1,1,1,1,2,2,2,2,3,3,3]);
    const other = step(state, { kind: "restart" });
    assert.ok(!other.active.ids.some(id => ids.includes(id)));
    assert.equal(apply(other, state.active, { kind: "restart" }, []), other);
    assert.equal(step(state, { kind: "next" }), state);
    assert.deepEqual([5,9,12].map(seriesPointsThrough), [5,13,22]);
    return true;
  });
  s.check("a clean run logs exactly one dated completion, and a new clean run earns another 22", () => {
    const started = start();
    const done = complete(started);
    assert.equal(done.history.length, 1);
    assert.ok(done.history[0].completedAt > 0);
    assert.deepEqual(done.history[0].ids, started.active.ids);
    assert.equal(SERIES_POINTS, 22);
    const saved = restore(JSON.parse(JSON.stringify(done)));
    assert.deepEqual(saved, done);
    assert.equal(step(saved, { kind: "play", uci: "e2e4" }), saved);
    assert.equal(step(saved, { kind: "next" }), saved);
    assert.equal(apply(saved, started.active, { kind: "restart" }, []), saved);
    const twice = complete(step(saved, { kind: "restart" }));
    assert.equal(twice.history.length * SERIES_POINTS, 44);
    return true;
  });
  s.check("a legal miss or revealed move prevents credit after reload, even if all 12 are finished", () => {
    const state = withFirstPuzzle("0071N");
    const board = new Chess(puzzle(state.active).fen);
    const wrong = board.moves({ verbose: true }).find(move => move.lan !== "c2c8" && !move.san.endsWith("#"));
    assert.equal(step(state, { kind: "play", uci: "a1a1" }), state);
    const missed = step(state, { kind: "play", uci: wrong.lan });
    assert.equal(missed.active.wrong, wrong.san);
    assert.deepEqual(missed.active.played, []);
    assert.equal(missed.active.clean, false);
    assert.equal(complete(restore(missed)).history.length, 0);
    const shown = restore(step(state, { kind: "reveal" }));
    assert.deepEqual(shown.active.played, ["c2c8", "d1d8"]);
    assert.equal(shown.active.shown, true);
    assert.equal(apply(shown, state.active, { kind: "reveal" }, []), shown);
    assert.equal(complete(shown).history.length, 0);
    return true;
  });
  s.check("an alternative mating move resumes on the actual board; damaged progress preserves past completions", () => {
    const state = withFirstPuzzle("001KR");
    const mate = step(state, { kind: "play", uci: "d1d8" });
    assert.ok(finished(mate.active) && mate.active.clean);
    assert.deepEqual(restore(mate).active.played, ["d1d8"]);
    const validHistory = [{ completedAt: 10000, ids: state.active.ids }];
    const broken = restore({ history: [...validHistory, null], active: { ...mate.active, played: ["d1d3"] } });
    assert.equal(broken.active, null);
    assert.deepEqual(broken.history, validHistory);
    return true;
  });
  s.check("resuming an alternative mate in two reveals a legal mate on the actual board", () => {
    const state = start();
    const entry = puzzle(state.active);
    // Keep the tier-correct ID for save validation, with a known dual-solution position.
    const original = { ...entry };
    try {
      Object.assign(entry, {
        fen: "7k/6pp/3b4/8/8/8/6PP/3RR1K1 w - - 0 1",
        moves: ["d1d8", "d6f8", "d8f8"]
      });
      const branch = restore(step(state, { kind: "play", uci: "e1e8" }));
      assert.deepEqual(branch.active.played, ["e1e8", "d6f8"]);
      assert.ok(branch.active.clean);
      const wrong = step(branch, { kind: "play", uci: "g1h1" });
      assert.deepEqual(wrong.active.played, branch.active.played);
      assert.equal(wrong.active.clean, false);
      const shown = restore(step(branch, { kind: "reveal" }));
      assert.deepEqual(shown.active.played, ["e1e8", "d6f8", "e8f8"]);
      assert.ok(finished(shown.active) && shown.active.shown && !shown.active.clean);
      const solved = restore(step(branch, { kind: "play", uci: "e8f8" }));
      assert.ok(finished(solved.active) && solved.active.clean);
      return true;
    } finally {
      Object.assign(entry, original);
    }
  });
  return s.report();
}
