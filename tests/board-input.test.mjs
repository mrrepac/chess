import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Chess } from "chess.js";
import { bundle, load, suite } from "./harness.mjs";

export default async function run() {
  const s = suite("board input");
  const { GameController } = load(await bundle("src/game-controller.ts"));
  const obsidian = { ItemView: class {}, Modal: class {}, moment: { locale: () => "en" } };
  const { ChessView } = load(await bundle("src/view.ts"), { modules: { obsidian } });

  // Run the view's pointer handlers and chess rules, with only rendering and
  // the board's surroundings (Obsidian, audio, the bot) left out.
  function board() {
    const controller = new GameController();
    const animatedMoves = [];
    controller.onChange(move => { if (move) animatedMoves.push(move.san); });
    const view = new ChessView({}, { controller, persistGame() {} });
    const doc = new EventTarget();
    view.contentEl = { doc };
    view.boardEl = { contains: () => true, querySelector: () => null, querySelectorAll: () => [], addClass() {}, removeClass() {} };
    view.render = () => {};
    view.playMoveSound = () => {};
    view.maybeTriggerBot = () => {};
    view.createDragPreview = () => null;

    function down(square) {
      const cell = { dataset: { square } };
      view.handlePointerDown({
        button: 0, pointerId: 1, isPrimary: true, clientX: 0, clientY: 0,
        target: { closest: () => cell }, preventDefault() {}
      });
    }

    function pointer(type, x = 0) {
      doc.dispatchEvent(Object.assign(new Event(type), {
        button: 0, pointerId: 1, isPrimary: true, clientX: x, clientY: 0
      }));
    }

    function click(square) {
      down(square);
      pointer("pointerup");
    }

    function drag(from, to) {
      const cell = { dataset: { square: to } };
      doc.elementFromPoint = () => ({ closest: () => cell });
      down(from);
      pointer("pointermove", 40);
      pointer("pointerup", 40);
    }
    return { view, chess: controller.chess, animatedMoves, click, drag };
  }

  s.check("two clicks select a pawn and play e4 exactly once", () => {
    const { view, chess, click } = board();
    click("e2");
    const selected = view.selected === "e2" && view.legalTargets.has("e4");
    click("e4");
    return selected && chess.history().join(" ") === "e4" && view.selected === null;
  });

  s.check("puzzle input plays for the solver even when the live player is the opposite color", () => {
    const { view, chess, drag } = board();
    const position = new Chess();
    for (const san of ["f3", "e5", "g4"]) position.move(san);
    const attempts = [];
    view.puzzles = { isOpen: true, canAttempt: true, playerColor: "b", position,
      tryMove(move) { attempts.push(move.san); } };
    view.controller.humanColor = "w";
    view.reviewPly = 0;
    view.review = { isPracticing: true, tryPracticeMove() { throw Error("puzzle input escaped to review"); } };
    const saved = view.controller.serialize();
    drag("d8", "h4");
    assert.deepEqual(attempts, ["Qh4#"]);
    assert.equal(view.reviewPly, 0);
    assert.equal(chess.history().length, 0);
    assert.deepEqual(view.controller.serialize(), saved);
    return true;
  });

  s.check("returning to the game restores board participation and the selected piece", () => {
    const { view, click } = board();
    const c = view.controller;
    c.openBoard();
    view.plugin.settings = { boardOrientation: "white" };
    view.contentEl.toggleClass = () => {};
    view.puzzleEntry = { focus() {} };
    click("e2");
    view.puzzles = { isOpen: true, canAttempt: true, playerColor: "w", position: new Chess() };
    view.onPuzzleChange();
    assert.equal(c.openBoardCount, 0);
    assert.equal(view.selected, null);
    view.puzzles.isOpen = false;
    view.puzzles.playerColor = null;
    view.puzzles.position = null;
    view.onPuzzleChange();
    assert.equal(c.openBoardCount, 1);
    assert.equal(view.selected, "e2");
    assert.ok(view.legalTargets.has("e4"));
    return true;
  });

  s.check("a shared series restart cancels old input without taking focus from another pane", async () => {
    const { view } = board();
    const fen = "8/P6k/8/8/8/8/8/4K3 w - - 0 1";
    const attempts = [];
    view.puzzles = { isOpen: true, canAttempt: true, playerColor: "w", position: new Chess(fen),
      tryMove(move) { attempts.push(move.san); } };
    view.gamePaneBeforePuzzles = { game: view.controller.chess, fen: view.controller.chess.fen(), square: null, selected: null };
    view.plugin.settings = { boardOrientation: "white" };
    view.contentEl.toggleClass = () => {};
    view.contentEl.contains = () => false;
    view.contentEl.doc.activeElement = { dataset: { puzzleKey: "next" } }; // Button in another pane
    view.boardEl.contains = () => false;
    let focusMoves = 0;
    view.boardEl.querySelector = selector => selector.includes("gridcell") ? { focus() { focusMoves++; } } : null;
    let choose;
    view.pickPromotion = () => new Promise(resolve => { choose = resolve; });
    await view.handleSquareClick("a7");
    const oldChoice = view.handleSquareClick("a8");

    // The new run can present the same puzzle. Even reselecting the same pawn
    // must not let a promotion from the old run count as the new answer.
    view.puzzles.position = new Chess(fen);
    view.onPuzzleChange(true);
    assert.equal(view.selected, null);
    assert.equal(view.legalTargets.size, 0);
    assert.equal(focusMoves, 0);
    await view.handleSquareClick("a7");
    choose("q");
    await oldChoice;
    assert.deepEqual(attempts, []);
    assert.equal(view.selected, "a7");
    return true;
  });

  s.check("the coach checks the live player's move even with immediate replies", async () => {
    for (const coachEnabled of [true, false]) {
      const controller = new GameController();
      const playerMove = controller.applyHumanMove("e2", "e4");
      const view = new ChessView({}, { controller, settings: { coachEnabled, replyDelaySeconds: 0 } });
      let evaluations = 0;
      view.analysis = { analyzeMove(move, history) {
        evaluations++;
        assert.equal(move, playerMove);
        assert.deepEqual(history, []);
        return Promise.resolve({ quality: "mistake" });
      } };
      let requests = 0;
      controller.requestBotMove = async (_animation, pace, grade) => {
        requests++;
        assert.equal(pace, undefined);
        assert.equal(await grade, coachEnabled ? "mistake" : undefined);
        return null;
      };
      await view.maybeTriggerBot();
      assert.equal(requests, 1);
      assert.equal(evaluations, coachEnabled ? 1 : 0);
    }
    return true;
  });

  s.check("Enter starts another game from the finished board only after leaving the review", () => {
    const { view } = board();
    view.controller.resign();
    let starts = 0;
    view.startNewGame = () => { starts++; };
    const enter = { key: "Enter", target: { closest: () => null }, preventDefault() {}, stopPropagation() {} };
    view.review = { isOpen: true };
    view.handleViewKeyDown(enter);
    assert.equal(starts, 0);
    view.review = { isOpen: false };
    view.handleViewKeyDown(enter);
    assert.equal(starts, 1);
    return true;
  });

  s.check("clicking another friendly piece switches selection, clicking it again clears it", () => {
    const { view, chess, click } = board();
    click("e2");
    click("g1");
    const switched = view.selected === "g1" && view.legalTargets.has("f3");
    click("g1");
    return switched && view.selected === null && view.legalTargets.size === 0 && chess.history().length === 0;
  });

  s.check("two clicks capture an enemy piece", () => {
    const { chess, click } = board();
    chess.move("e4");
    chess.move("d5");
    click("e4");
    click("d5");
    return chess.history().join(" ") === "e4 d5 exd5";
  });

  s.check("practice accepts clicks, dragging and keyboard moves from the historical board without playing them", () => {
    const { view, chess, click, drag } = board();
    view.controller.humanColor = "b";
    for (const san of ["e4", "e5", "Nf3", "Nc6", "Bb5", "a6", "Bxc6", "dxc6"]) {
      view.controller.lastMove = chess.move(san);
    }
    view.controller.resign();
    const saved = view.controller.serialize();
    const ply = 5; // Black's knight was on c6 then. It has since been captured.
    view.reviewPly = ply;
    view.reviewGame = chess;
    view.viewedChess = view.controller.positionAtPly(ply).chess;
    const before = view.viewedChess.fen();
    const attempts = [];
    view.review = { isOpen: true, isPracticing: true, canAttempt: true,
      tryPracticeMove(move) { attempts.push([move.before, move.san]); } };
    const liveActions = [];
    view.plugin.persistGame = () => liveActions.push("save");
    view.maybeTriggerBot = () => liveActions.push("bot");
    view.stepHistory = () => liveActions.push("history");
    const press = (key, square) => {
      const cell = { dataset: { square } };
      view.handleBoardKeyDown({ key, target: { closest: () => cell }, preventDefault() {} });
    };

    click("c6");
    assert.ok(view.legalTargets.has("a5"));
    click("a5");
    drag("c6", "a5");
    press("Enter", "c6");
    press(" ", "a5");
    assert.deepEqual(attempts, Array.from({ length: 3 }, () => [before, "Na5"]));
    assert.equal(view.viewedChess.fen(), before);

    view.review.canAttempt = false;
    click("c6");
    click("a5");
    assert.equal(attempts.length, 3);
    assert.deepEqual(liveActions, []);
    assert.deepEqual(view.controller.serialize(), saved);
    return true;
  });

  s.check("practice keeps an underpromotion and discards a choice made after leaving its position", async () => {
    const { view, chess } = board();
    chess.load("8/P6k/8/8/8/8/8/4K3 w - - 0 1");
    view.controller.lastMove = chess.move("a8=Q");
    view.controller.resign();
    const saved = view.controller.serialize();
    view.viewedChess = view.controller.positionAtPly(0).chess;
    view.reviewPly = 0;
    const attempts = [];
    view.review = { isPracticing: true, canAttempt: true, tryPracticeMove(move) { attempts.push(move.san); } };
    view.pickPromotion = async () => "n";
    await view.handleSquareClick("a7");
    await view.handleSquareClick("a8");
    assert.deepEqual(attempts, ["a8=N"]);

    let choose;
    view.pickPromotion = () => new Promise(resolve => { choose = resolve; });
    await view.handleSquareClick("a7");
    const pendingMove = view.handleSquareClick("a8");
    view.review.isPracticing = false;
    view.reviewPly = null;
    choose("q");
    await pendingMove;
    assert.deepEqual(attempts, ["a8=N"]);
    assert.deepEqual(view.controller.serialize(), saved);
    return true;
  });

  s.check("only the completed click-to-move gesture requests a slide", () => {
    const tapped = board();
    tapped.click("e2");
    const pickedUpSilently = tapped.animatedMoves.length === 0;
    tapped.click("e4");

    const dragged = board();
    dragged.drag("e2", "e4");
    return pickedUpSilently && tapped.animatedMoves.join(" ") === "e4" &&
      dragged.chess.history().join(" ") === "e4" && dragged.animatedMoves.length === 0;
  });

  s.check("dragging another piece after selecting a pawn moves the dragged piece", () => {
    const { chess, click, drag } = board();
    click("e2");
    drag("g1", "f3");
    return chess.history().join(" ") === "Nf3";
  });

  s.check("dropping a pawn back on its square keeps it selected for another attempt", () => {
    const { view, chess, click, drag } = board();
    drag("e2", "e2");
    const selected = view.selected === "e2" && chess.history().length === 0;
    click("e4");
    return selected && chess.history().join(" ") === "e4";
  });

  s.check("history animates the traversed move in both directions, including the return to live play", async () => {
    // Keep the real history and move handlers; replace only the visual effect.
    const { outputFiles } = await build({
      entryPoints: [fileURLToPath(new URL("../src/view.ts", import.meta.url))],
      bundle: true, write: false, format: "cjs", external: ["obsidian", "./move-animation"]
    });
    const slides = [];
    let lastMotion;
    function animateMove(_board, move, direction, interrupted) {
      slides.push([move.san, direction, view.reviewPly]);
      assert.equal(view.viewedChess.fen(), direction === "backward" ? move.before : move.after);
      if (lastMotion?.move.after === move.after && lastMotion.direction !== direction) {
        assert.equal(interrupted, lastMotion, "a reversal receives the interrupted slide");
      }
      lastMotion = { move, direction, reverseTime: 120 };
    }
    const modules = { obsidian, "./move-animation": { animateMove } };
    const { ChessView: HistoryView } = load(outputFiles[0].text, { modules });
    const controller = new GameController();
    for (const san of ["e4", "d5", "exd5"]) controller.lastMove = controller.chess.move(san);
    const liveFen = controller.chess.fen();
    const view = new HistoryView({}, { controller });
    view.finishDrag = () => {};
    view.render = () => {
      const { chess, lastMove } = view.reviewPly === null ? controller : controller.positionAtPly(view.reviewPly);
      view.viewedChess = chess;
      view.viewedLastMove = lastMove;
      return lastMotion;
    };
    view.render();
    for (const step of [-1, 1, 1, -1, -1, -1, -1]) view.stepHistory(step);
    assert.deepEqual(slides, [
      ["exd5", "backward", 2], ["exd5", "forward", null], ["exd5", "backward", 2],
      ["d5", "backward", 1], ["e4", "backward", 0]
    ]);
    assert.equal(controller.chess.fen(), liveFen);
    return true;
  });

  s.check("right-click marks squares and arrows, jumpToPly navigates history, and left-click clears annotations", () => {
    const { view, chess, click } = board();
    const doc = view.contentEl.doc;
    const rightGesture = (from, to) => {
      const fromCell = { dataset: { square: from } };
      const toCell = { dataset: { square: to } };
      doc.elementFromPoint = () => ({ closest: () => toCell });
      view.handlePointerDown({
        button: 2, pointerId: 2, isPrimary: true, clientX: 0, clientY: 0,
        target: { closest: () => fromCell }, preventDefault() {}
      });
      doc.dispatchEvent(Object.assign(new Event("pointerup"), {
        button: 2, pointerId: 2, isPrimary: true, clientX: 10, clientY: 10
      }));
    };
    rightGesture("e4", "e4");
    rightGesture("e2", "e4");
    assert.ok(view.markedSquares.has("e4") && view.markedArrows.has("e2-e4"));
    rightGesture("e4", "e4");
    assert.ok(!view.markedSquares.has("e4") && view.markedArrows.has("e2-e4"));
    click("e2");
    assert.equal(view.markedArrows.size, 0);
    click("e4");
    assert.equal(chess.history().join(" "), "e4");
    view.jumpToPly(0);
    assert.equal(view.reviewPly, 0);
    view.jumpToPly(null);
    assert.equal(view.reviewPly, null);
    assert.ok(view.undoMove());
    assert.equal(chess.history().length, 0);
    return true;
  });

  return s.report();
}
