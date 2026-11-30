import { bundle, load, suite } from "./harness.mjs";

export default async function run() {
  const s = suite("controller");
  const workers = [];
  let workerConstructorThrows = false;
  const workerUrls = [];
  const revokedWorkerUrls = [];
  const URLStub = {
    createObjectURL() {
      const url = `blob:chess-test-${workerUrls.length + 1}`;
      workerUrls.push(url);
      return url;
    },
    revokeObjectURL(url) {
      revokedWorkerUrls.push(url);
    }
  };

  class WorkerStub {
    constructor(url) {
      if (workerConstructorThrows) throw new Error("Worker is not available");
      this.url = url;
      this.terminated = false;
      this.request = null;
      workers.push(this);
    }

    postMessage(request) {
      this.request = request;
    }

    terminate() {
      this.terminated = true;
    }
  }

  const src = await bundle("src/game-controller.ts", {
    ENGINE_WORKER_SOURCE: JSON.stringify("")
  });
  const { GameController, DEFAULT_CLOCK_MINUTES } = load(src, {
    globals: { Worker: WorkerStub, URL: URLStub }
  });

  s.check("restore rebuilds move history and undo state", () => {
    const original = new GameController();
    original.chess.move("e4");
    original.chess.move("e5");
    original.chess.move("Nf3");

    const restored = new GameController();
    restored.restore(original.serialize());
    const historyRestored = restored.chess.history().join(" ") === "e4 e5 Nf3";
    const undoWorked = restored.undoHumanTurn();
    return historyRestored && undoWorked && restored.chess.history().join(" ") === "e4 e5";
  });

  s.check("resignation survives serialization", () => {
    const original = new GameController();
    original.resign();
    const restored = new GameController();
    restored.restore(original.serialize());
    return restored.resigned && restored.isGameOver;
  });

  {
    const c = new GameController();
    c.newGame("w", 0);
    c.openBoard();
    c.openBoard();
    c.applyHumanMove("e2", "e4");
    const pending = c.requestBotMove();
    const firstWorker = workers.at(-1);
    c.closeBoard(true);
    s.check("a puzzle pane lets another game pane finish the bot turn", c.thinking && !firstWorker.terminated);
    c.closeBoard(true);
    firstWorker.onmessage({ data: { id: firstWorker.request.id, ok: true, from: "e7", to: "e5" } });
    s.check("switching every board to puzzles cancels even an immediate unpaced reply",
      (await pending) === null && !c.thinking && c.chess.history().join(" ") === "e4");
    c.openBoard();
    const resumed = c.requestBotMove();
    const newWorker = workers.at(-1);
    newWorker.onmessage({ data: { id: newWorker.request.id, ok: true, from: "e7", to: "e5" } });
    s.check("returning to the game board resumes the move exactly once",
      (await resumed)?.san === "e5" && c.chess.history().join(" ") === "e4 e5");
  }

  s.check("human clock expiry ends and survives the game", () => {
    const original = new GameController();
    original.humanTimeMs = 0;
    original.humanClockStartedAt = Date.now() - 1;
    const expired = original.expireHumanClock();

    const restored = new GameController();
    restored.restore(original.serialize());
    return expired && original.isGameOver && restored.timedOut && restored.remainingHumanTimeMs === 0;
  });

  s.check("the clock does not run while the plugin is not loaded", () => {
    const original = new GameController();
    original.newGame("w");
    original.humanTimeMs = 90_000;
    original.humanClockStartedAt = Date.now();
    const saved = original.serialize();
    // Simulate the vault being closed for a day before the save is read back.
    saved.humanTimeMs = 90_000;

    const restored = new GameController();
    restored.restore(saved);
    return restored.remainingHumanTimeMs === 90_000 && !restored.timedOut;
  });

  s.check("pausing and resuming only counts time at the board", async () => {
    const controller = new GameController();
    controller.newGame("w");
    controller.openBoard();
    controller.applyHumanMove("e2", "e4");
    controller.chess.move("e5");
    controller.humanTimeMs = 60_000;
    controller.humanClockStartedAt = Date.now() - 5_000;
    controller.pauseHumanClock();
    const afterPause = controller.remainingHumanTimeMs;
    await new Promise(resolve => setTimeout(resolve, 30));
    const stillPaused = controller.remainingHumanTimeMs === afterPause;
    controller.resumeHumanClock();
    return stillPaused && afterPause <= 55_000 && controller.humanClockStartedAt !== null;
  });

  s.check("closing one of two boards keeps the shared clock running", () => {
    const controller = new GameController();
    controller.newGame("w");
    controller.applyHumanMove("e2", "e4");
    controller.chess.move("e5");
    controller.openBoard();
    controller.openBoard();
    controller.closeBoard();
    const stillRunning = controller.humanClockStartedAt !== null;
    controller.closeBoard();
    return stillRunning && controller.humanClockStartedAt === null;
  });

  {
    let now = 1_000;
    const { GameController: Controller } = load(src, {
      globals: { Worker: WorkerStub, URL: URLStub, Date: { now: () => now } }
    });
    const controller = new Controller();
    controller.newGame("w", 60_000);
    controller.openBoard();
    controller.applyHumanMove("e2", "e4");
    const pending = controller.requestBotMove();
    const worker = workers.at(-1);
    controller.closeBoard();
    worker.onmessage({
      data: { id: worker.request.id, ok: true, from: "e7", to: "e5", evalCp: 0, depthReached: 1 }
    });
    const reply = await pending;
    now += 120_000;
    s.check("a bot reply after the last board closes preserves the player's time",
      reply?.san === "e5" && controller.serialize().humanTimeMs === 60_000);
    controller.openBoard();
    now += 1_000;
    s.check("reopening after a background reply resumes the saved clock",
      controller.remainingHumanTimeMs === 59_000);

    controller.openBoard();
    controller.applyHumanMove("g1", "f3");
    const nextReply = controller.requestBotMove();
    const nextWorker = workers.at(-1);
    controller.closeBoard();
    nextWorker.onmessage({
      data: { id: nextWorker.request.id, ok: true, from: "b8", to: "c6", evalCp: 0, depthReached: 1 }
    });
    await nextReply;
    now += 1_000;
    s.check("a bot reply restarts the clock when a second board is still open",
      controller.remainingHumanTimeMs === 58_000);
  }

  // --- the clock starts with the first move, not with the game --------------
  s.check("a fresh game does not start the clock", () => {
    const controller = new GameController();
    controller.newGame("w");
    controller.openBoard();
    return !controller.clockStarted
      && controller.humanClockStartedAt === null
      && controller.remainingHumanTimeMs === controller.clockMs;
  });

  s.check("sitting on the initial position costs nothing", async () => {
    const controller = new GameController();
    controller.newGame("w", 60_000);
    controller.openBoard();
    await new Promise(resolve => setTimeout(resolve, 40));
    return controller.remainingHumanTimeMs === 60_000;
  });

  s.check("the clock runs once the person has played", () => {
    const controller = new GameController();
    controller.newGame("w");
    controller.applyHumanMove("e2", "e4");
    controller.chess.move("e5"); // the bot replies, handing the turn back
    controller.openBoard();
    return controller.clockStarted && controller.humanClockStartedAt !== null;
  });

  s.check("playing black, the bot's opening move does not start the clock", () => {
    const controller = new GameController();
    controller.newGame("b");
    controller.chess.move("e4"); // bot opens; the person has still not moved
    controller.openBoard();
    return !controller.clockStarted && controller.humanClockStartedAt === null;
  });

  s.check("a restored mid-game position knows the clock has started", () => {
    const controller = new GameController();
    controller.restore({
      fen: "r2q1rk1/pp2bppp/2n1bn2/2pp4/3P4/2P1PN2/PP1NBPPP/R1BQ1RK1 w - - 0 10",
      sanHistory: [],
      playerColor: "w",
      clockMs: 600_000,
      humanTimeMs: 400_000
    });
    // No SAN history to replay: the ply count has to come from the position.
    controller.openBoard();
    return controller.clockStarted && controller.humanClockStartedAt !== null;
  });

  s.check("a game with no clock never times out", () => {
    const controller = new GameController();
    controller.newGame("w", 0);
    return !controller.clockEnabled
      && controller.remainingHumanTimeMs === Infinity
      && !controller.expireHumanClock()
      && !controller.isGameOver;
  });

  s.check("undo after a loss on time gives back a playable clock", () => {
    const controller = new GameController();
    controller.newGame("w");
    controller.chess.move("e4");
    controller.chess.move("e5");
    controller.humanTimeMs = 0;
    controller.humanClockStartedAt = null;
    controller.timedOut = true;

    const undone = controller.undoHumanTurn();
    // Used to re-expire on the very next clock tick and replay the loss sound.
    return undone && !controller.timedOut && controller.remainingHumanTimeMs > 0;
  });

  s.check("the clock survives a round trip through settings", () => {
    const original = new GameController();
    original.newGame("w", 5 * 60 * 1000);
    const restored = new GameController();
    restored.restore(original.serialize());
    return restored.clockMs === 5 * 60 * 1000 && restored.remainingHumanTimeMs === 5 * 60 * 1000;
  });

  s.check("default clock is the documented ten minutes", DEFAULT_CLOCK_MINUTES === 10);

  // --- Fischer increment ----------------------------------------------------
  s.check("the increment is credited after each of the person's moves", () => {
    const controller = new GameController();
    controller.newGame("w", 60_000, 5_000);
    controller.applyHumanMove("e2", "e4");
    return controller.remainingHumanTimeMs === 65_000;
  });

  s.check("undo takes the increment back", () => {
    // Otherwise a move could be played and taken back over and over to print
    // clock time out of nothing.
    const controller = new GameController();
    controller.newGame("w", 60_000, 5_000);
    for (let i = 0; i < 5; i++) {
      controller.applyHumanMove("e2", "e4");
      controller.undoHumanTurn();
    }
    return controller.remainingHumanTimeMs === 60_000;
  });

  s.check("no clock means no increment", () => {
    const controller = new GameController();
    controller.newGame("w", 0, 5_000);
    controller.applyHumanMove("e2", "e4");
    return controller.remainingHumanTimeMs === Infinity && controller.humanTimeMs === 0;
  });

  s.check("the increment survives a round trip through settings", () => {
    const original = new GameController();
    original.newGame("w", 300_000, 3_000);
    const restored = new GameController();
    restored.restore(original.serialize());
    return restored.incrementMs === 3_000;
  });

  s.check("the game keeps its starting difficulty through serialization", () => {
    const original = new GameController();
    original.newGame("w", 300_000, 0, 8);
    const restored = new GameController();
    restored.restore(original.serialize(), 2);
    return original.serialize().difficulty === 8 && restored.gameDifficulty === 8;
  });

  // --- a save a person can break by hand ------------------------------------
  s.check("a corrupt FEN falls back to a fresh game instead of throwing", () => {
    const controller = new GameController();
    const ok = controller.restore({ fen: "}{ not a fen", sanHistory: [], playerColor: "b" });
    return ok === false
      && controller.chess.fen().startsWith("rnbqkbnr/pppppppp")
      && controller.humanColor === "b";
  });

  s.check("the highlighted move survives a reload without rebuilding the history", () => {
    const original = new GameController();
    original.newGame("w");
    original.applyHumanMove("e2", "e4");
    const restored = new GameController();
    restored.restore(original.serialize());
    return original.lastMove?.san === "e4" && restored.lastMove?.san === "e4";
  });

  s.check("undo puts the highlight back on the move before it", () => {
    const controller = new GameController();
    controller.newGame("w");
    controller.applyHumanMove("e2", "e4");
    controller.chess.move("e5");
    controller.applyHumanMove("g1", "f3");
    controller.chess.move("Nc6");
    controller.undoHumanTurn();
    return controller.lastMove?.san === "e5";
  });

  s.check("history browsing never changes the live game", () => {
    const controller = new GameController();
    controller.newGame("w");
    for (const san of ["e4", "e5", "Nf3", "Nc6"]) controller.chess.move(san);
    const liveFen = controller.chess.fen();
    const viewed = controller.positionAtPly(2);
    return viewed.chess.history().join(" ") === "e4 e5"
      && viewed.lastMove?.san === "e5"
      && controller.chess.fen() === liveFen
      && controller.chess.history().join(" ") === "e4 e5 Nf3 Nc6";
  });

  s.check("reviewing en passant after a FEN-only restore preserves the setup and the live game", () => {
    const controller = new GameController();
    const fen = "4k3/8/8/8/3Pp3/8/8/4K3 b - d3 0 29";
    if (!controller.restore({ fen, playerColor: "b" })) return false;
    const played = controller.applyHumanMove("e4", "d3");
    const live = controller.serialize();
    const before = controller.positionAtPly(0);
    const after = controller.positionAtPly(1);
    return before.chess.fen() === fen && before.lastMove === null
      && after.chess.fen() === "4k3/8/8/8/8/3p4/8/4K3 w - - 0 30"
      && after.lastMove?.isEnPassant() && after.chess.history().join(" ") === "exd3"
      && controller.lastMove === played && JSON.stringify(controller.serialize()) === JSON.stringify(live);
  });

  // --- what the undo button is allowed to say about itself ------------------
  s.check("nothing to undo on a fresh board", () => {
    const controller = new GameController();
    controller.newGame("w");
    return !controller.canUndo && !controller.undoHumanTurn();
  });

  s.check("playing black, the bot's opening move alone is not undoable", () => {
    const controller = new GameController();
    controller.newGame("b");
    controller.chess.move("e4");
    return !controller.canUndo && !controller.undoHumanTurn();
  });

  s.check("a played move is undoable", () => {
    const controller = new GameController();
    controller.newGame("w");
    controller.applyHumanMove("e2", "e4");
    return controller.canUndo;
  });

  s.check("resigning on move one can still be taken back", () => {
    // The button used to refuse — there was no move under the resignation to
    // pop — while the confirmation box promised undo was the way out of it.
    const controller = new GameController();
    controller.newGame("w");
    controller.resign();
    const canUndo = controller.canUndo;
    const undone = controller.undoHumanTurn();
    return canUndo && undone
      && !controller.resigned
      && !controller.isGameOver
      && controller.chess.history().length === 0;
  });

  s.check("lifting a resignation on move one does not print clock time", () => {
    const controller = new GameController();
    controller.newGame("w", 60_000, 5_000);
    controller.resign();
    controller.undoHumanTurn();
    return controller.remainingHumanTimeMs === 60_000;
  });

  // --- the result adaptive difficulty reads ---------------------------------
  s.check("outcome is null while the game is live", () => {
    const controller = new GameController();
    controller.newGame("w");
    return controller.outcome === null;
  });

  s.check("resigning and running out of time both read as a loss", () => {
    const resignation = new GameController();
    resignation.newGame("w");
    resignation.resign();

    const expiry = new GameController();
    expiry.newGame("w");
    expiry.humanTimeMs = 0;
    expiry.expireHumanClock();

    return resignation.outcome === "loss" && expiry.outcome === "loss";
  });

  s.check("checkmate is read from the side that has to move", () => {
    const win = new GameController();
    win.newGame("w");
    win.chess.load("7k/8/6K1/8/8/8/8/3Q4 w - - 0 1");
    win.applyHumanMove("d1", "d8");

    const loss = new GameController();
    loss.newGame("b");
    loss.chess.load("7k/8/6K1/8/8/8/8/3Q4 w - - 0 1");
    loss.chess.move({ from: "d1", to: "d8" });

    return win.outcome === "win" && loss.outcome === "loss";
  });

  s.check("stalemate is a draw", () => {
    const controller = new GameController();
    controller.newGame("w");
    controller.chess.load("7k/8/6K1/8/8/8/8/3Q4 w - - 0 1");
    controller.applyHumanMove("d1", "d5");
    return controller.chess.isStalemate() && controller.outcome === "draw";
  });

  s.check("a save from before the clock rework still loads", () => {
    // data.json written by 0.1.0: no clockMs, and a wall-clock anchor that the
    // old restore() used to subtract elapsed real time from.
    const legacy = {
      fen: "rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2",
      sanHistory: ["e4", "e5"],
      playerColor: "w",
      resigned: false,
      humanTimeMs: 534484,
      humanClockStartedAt: Date.now() - 86_400_000,
      timedOut: false
    };
    const controller = new GameController();
    controller.restore(legacy);
    return controller.chess.history().join(" ") === "e4 e5"
      && controller.clockMs === DEFAULT_CLOCK_MINUTES * 60 * 1000
      && controller.remainingHumanTimeMs === 534484
      && !controller.timedOut;
  });

  {
    const controller = new GameController();
    controller.newGame("b");
    const updates = [];
    controller.onChange(move => updates.push(move));
    const pending = controller.requestBotMove();
    const worker = workers.at(-1);

    controller.newGame("w");
    worker.onmessage({
      data: { id: worker.request.id, ok: true, from: "e2", to: "e4", evalCp: 0, depthReached: 1 }
    });
    const result = await pending;
    s.check("new game cancels a pending bot move", result === null
      && worker.terminated
      && !controller.thinking
      && controller.chess.history().length === 0
      && controller.humanColor === "w");
    s.check("a cancelled reply cannot announce a move in the new game",
      updates.length === 2 && updates.every(move => move === undefined));
  }

  {
    const controller = new GameController();
    controller.newGame("b");
    const pending = controller.requestBotMove();
    const worker = workers.at(-1);
    worker.onmessage({
      data: { id: worker.request.id + 1, ok: true, from: "e2", to: "e4", evalCp: 0, depthReached: 1 }
    });
    const result = await pending;
    s.check("stale or mismatched worker response is ignored",
      result === null && controller.chess.history().length === 0 && !controller.thinking);
  }

  {
    const controller = new GameController();
    controller.newGame("b", controller.clockMs, controller.incrementMs, 3);
    const updates = [];
    controller.onChange(move => updates.push({ move, thinking: controller.thinking }));
    const pending = controller.requestBotMove();
    const worker = workers.at(-1);
    s.check("the bot request carries the game history for repetition detection",
      Array.isArray(worker.request.sanHistory));
    s.check("the bot request uses the level fixed for this game",
      worker.request.profile.depth === 2 && worker.request.profile.timeBudgetMs === 400);
    worker.onmessage({
      data: { id: worker.request.id, ok: true, from: "e2", to: "e4", evalCp: 42, depthReached: 3 }
    });
    const played = await pending;
    s.check("only the completed search update carries the newly played bot move",
      played?.san === "e4" && updates.length === 2
      && updates[0].move === undefined && updates[0].thinking
      && updates[1].move === played && !updates[1].thinking);
    s.check("the engine's evaluation of its move is kept for display",
      controller.lastEval?.cp === 42 && controller.lastEval?.depth === 3);
    const afterBotMove = controller.serialize();
    updates.length = 0;
    controller.applyHumanMove("e7", "e5");
    s.check("a human move clears the previous engine evaluation",
      controller.lastEval === null && controller.lastMoveFromBook === false);

    // An engine error must reach the view even if its presentation never completes.
    const failed = controller.requestBotMove(new Promise(() => {}));
    const failedWorker = workers.at(-1);
    failedWorker.onmessage({ data: { id: failedWorker.request.id, ok: false, error: "search failed" } });
    const failedResult = await Promise.race([failed, new Promise(resolve => setImmediate(resolve))]);
    const undone = controller.undoHumanTurn();
    const restored = controller.restore(afterBotMove);
    const resigned = controller.resign();
    s.check("human play, search failure, undo, restore and resignation never replay a bot move",
      failedResult === null && undone && restored && resigned
      && updates.length === 6 && updates.every(update => update.move === undefined));
  }

  {
    const controller = new GameController();
    controller.newGame("w");
    controller.openBoard();
    const updates = [];
    controller.onChange(move => updates.push(move));
    const illegal = controller.applyHumanMove("e2", "e5", undefined, true);
    const human = controller.applyHumanMove("e2", "e4", undefined, true);
    s.check("an animated human move emits its committed move exactly once",
      illegal === null && human?.san === "e4" && updates.length === 1 && updates[0] === human);

    let finishPresentation;
    const presentation = new Promise(resolve => { finishPresentation = resolve; });
    const pending = controller.requestBotMove(presentation);
    const worker = workers.at(-1);
    s.check("the worker starts while the human move is being presented",
      worker.request.fen === controller.chess.fen() && controller.thinking);
    worker.onmessage({
      data: { id: worker.request.id, ok: true, from: "e7", to: "e5", evalCp: 0, depthReached: 0, fromBook: true }
    });
    await new Promise(resolve => setImmediate(resolve));
    s.check("a fast book reply waits with the human clock paused",
      controller.thinking && controller.historyLength === 1 && controller.humanClockStartedAt === null
      && updates.length === 2 && updates[1] === undefined);
    finishPresentation();
    const reply = await pending;
    s.check("completing the presentation commits the reply and resumes the human clock",
      reply?.san === "e5" && !controller.thinking && controller.humanClockStartedAt !== null
      && updates.length === 4 && updates[2] === undefined && updates[3] === reply);
    const nextHuman = controller.applyHumanMove("g1", "f3");
    s.check("the default human move updates the board without a move to animate",
      nextHuman?.san === "Nf3" && updates.length === 5 && updates[4] === undefined);
  }

  {
    const controller = new GameController();
    controller.newGame("b");
    let finishPresentation;
    const presentation = new Promise(resolve => { finishPresentation = resolve; });
    const pending = controller.requestBotMove(presentation);
    const worker = workers.at(-1);
    worker.onmessage({
      data: { id: worker.request.id, ok: true, from: "e2", to: "e4", evalCp: 0, depthReached: 1 }
    });
    await new Promise(resolve => setImmediate(resolve));
    controller.newGame("w");
    const result = await Promise.race([pending, new Promise(resolve => setImmediate(resolve))]);
    finishPresentation();
    await pending;
    s.check("resetting after a fast reply cancels immediately and never commits its old move",
      result === null && !controller.thinking && worker.terminated && controller.historyLength === 0);
  }

  {
    const controller = new GameController();
    controller.newGame("b");
    const pending = controller.requestBotMove(Promise.reject(new Error("animation interrupted")));
    const worker = workers.at(-1);
    await new Promise(resolve => setImmediate(resolve));
    worker.onmessage({
      data: { id: worker.request.id, ok: true, from: "d2", to: "d4", evalCp: 0, depthReached: 1 }
    });
    const result = await pending;
    s.check("an interrupted presentation still allows the legal worker reply",
      result?.san === "d4" && !controller.thinking && controller.engineError === null);
  }

  {
    // A Worker that cannot even be constructed used to escape as an unhandled
    // rejection, leaving the board stuck on "thinking" with nothing shown.
    workerConstructorThrows = true;
    const controller = new GameController();
    controller.newGame("b");
    const result = await controller.requestBotMove();
    workerConstructorThrows = false;
    s.check("a worker that cannot start reports instead of hanging",
      result === null && !controller.thinking && typeof controller.engineError === "string");
  }

  {
    const controller = new GameController();
    controller.newGame("b");
    const pending = controller.requestBotMove();
    const worker = workers.at(-1);
    const url = worker.url;
    controller.dispose();
    const result = await pending;
    s.check("disposing cancels a pending bot move and releases its Blob URL",
      result === null && worker.terminated && revokedWorkerUrls.includes(url) && !controller.thinking);
  }

  // The presentation and search complete independently. Advance only the
  // scheduler under test, so checking several seconds of reading takes no sleep.
  function pacedBoard() {
    const timers = new Map();
    let now = 10_000;
    let sequence = 0;
    const { GameController: Controller } = load(src, { globals: {
      Worker: WorkerStub, URL: URLStub, Date: { now: () => now },
      setTimeout: (fn, ms) => { timers.set(++sequence, { fn, at: now + ms }); return sequence; },
      clearTimeout: id => timers.delete(id)
    } });
    const c = new Controller();
    c.newGame("w", 60_000);
    c.openBoard();
    c.applyHumanMove("e2", "e4");
    const advance = ms => {
      const end = now + ms;
      for (;;) {
        const task = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];
        if (!task || task[1].at > end) break;
        const [id, { fn, at }] = task;
        timers.delete(id);
        now = at;
        fn();
      }
      now = end;
    };
    const reply = () => {
      const w = workers.at(-1);
      w.onmessage({ data: { id: w.request.id, ok: true, from: "e7", to: "e5",
        evalCp: 0, depthReached: 0, fromBook: true } });
    };
    return { c, timers, advance, reply };
  }
  const flush = () => new Promise(resolve => setImmediate(resolve));

  {
    const { c, timers, advance, reply } = pacedBoard();
    let gradeReady;
    const pending = c.requestBotMove(new Promise(resolve => { gradeReady = resolve; }), 3000);
    const worker = workers.at(-1);
    reply();
    await flush();
    advance(1000);
    gradeReady();
    await flush();
    advance(2999);
    s.check("a completed book search waits the full interval after the grade is presented",
      !worker.terminated && c.pendingBotPresentation && c.thinking && c.historyLength === 1 &&
      c.remainingHumanTimeMs === 60_000);
    advance(1);
    const played = await pending;
    s.check("the human clock resumes only when the graded reply is committed",
      played?.san === "e5" && !c.pendingBotPresentation && c.remainingHumanTimeMs === 60_000 && timers.size === 0);
    c.applyHumanMove("g1", "f3");
    const secondPending = c.requestBotMove();
    const secondWorker = workers.at(-1);
    secondWorker.onmessage({ data: { id: secondWorker.request.id, ok: true, from: "b8", to: "c6", evalCp: 0, depthReached: 1 } });
    const secondPlayed = await secondPending;
    c.dispose();
    s.check("consecutive bot searches reuse the same worker instance until disposed",
      secondWorker === worker && secondPlayed?.san === "Nc6" && worker.terminated);
  }
  {
    const { c, timers, advance, reply } = pacedBoard();
    const pending = c.requestBotMove(new Promise(() => {}), 1000);
    advance(3499);
    s.check("a stalled grade gets a bounded wait followed by the reading interval", c.pendingBotPresentation);
    advance(1);
    const worker = workers.at(-1);
    const duplicate = await c.requestBotMove();
    s.check("the reading gate clears while a slow search continues without duplicate searches",
      !c.pendingBotPresentation && c.thinking && c.historyLength === 1 && duplicate === null &&
      workers.at(-1) === worker && c.remainingHumanTimeMs === 60_000 && timers.size === 0);
    reply();
    s.check("a slow search commits immediately once reading is complete", (await pending)?.san === "e5");
  }
  {
    const { c, timers, advance, reply } = pacedBoard();
    c.openBoard();
    const pending = c.requestBotMove(new Promise(() => {}), "manual");
    advance(60_000);
    c.closeBoard();
    s.check("manual presentation stays paused as long as another board remains open",
      c.pendingBotPresentation && c.thinking && c.remainingHumanTimeMs === 60_000);
    c.releaseBotPresentation();
    c.releaseBotPresentation();
    s.check("releasing from another board still waits for search", c.thinking && !c.pendingBotPresentation);
    reply();
    s.check("manual presentation can advance even when the grade never resolves",
      (await pending)?.san === "e5" && c.historyLength === 2 && timers.size === 0);
  }
  for (const action of ["closeBoard", "undoHumanTurn", "resign", "dispose", "newGame", "restore"]) {
    const { c, timers, advance, reply } = pacedBoard();
    const saved = c.serialize();
    let showGrade;
    const pending = c.requestBotMove(new Promise(resolve => { showGrade = resolve; }), 3000);
    if (action !== "closeBoard") { reply(); await flush(); }
    if (action === "restore") c.restore(saved);
    else if (action === "newGame") c.newGame("b");
    else c[action]();
    const length = c.historyLength;
    showGrade();
    await flush();
    advance(10_000);
    s.check(`${action} cancels a gated reply and releases its timer`,
      await pending === null && !c.thinking && !c.pendingBotPresentation && timers.size === 0 &&
      c.historyLength === length && workers.at(-1).terminated);
    if (action === "closeBoard") {
      c.openBoard();
      const fresh = c.requestBotMove();
      reply();
      s.check("reopening a closed presentation can resume from the same saved position",
        (await fresh)?.san === "e5" && c.historyLength === 2 && c.remainingHumanTimeMs === saved.humanTimeMs);
    }
  }
  {
    const { c, advance, reply } = pacedBoard();
    const firstReply = c.requestBotMove();
    reply();
    await firstReply;
    c.incrementMs = 2000;
    advance(840);
    const before = c.serialize();
    const move = c.applyHumanMove("g1", "f3");
    let grade;
    const thinking = c.requestBotMove(undefined, 1000, new Promise(resolve => { grade = resolve; }));
    const worker = workers.at(-1);
    worker.onmessage({ data: { id: worker.request.id, ok: true, from: "b8", to: "c6", evalCp: 10, depthReached: 1 } });
    c.releaseBotPresentation();
    await flush();
    advance(5000);
    s.check("even a fast reply and expired pacing cannot skip an unresolved coach check",
      c.thinking && c.lastMove === move && !c.pendingBotPresentation && !c.pendingCoachRetry &&
      c.remainingHumanTimeMs === before.humanTimeMs + 2000);
    grade("mistake");
    await flush();
    const offered = c.pendingCoachRetry;
    c.releaseBotPresentation();
    advance(60_000);
    s.check("a mistake offers a decision on its original move with the clock stopped",
      offered?.quality === "mistake" && offered.move === move && c.pendingCoachRetry === offered &&
      c.humanClockStartedAt === null && c.remainingHumanTimeMs === before.humanTimeMs + 2000);
    const accepted = c.retryCoachMove();
    const discarded = await thinking;
    s.check("retry restores the exact prior position and clock without taking back the previous bot move",
      accepted && !c.retryCoachMove() && !c.keepCoachMove() && discarded === null && !c.thinking &&
      c.chess.fen() === before.fen && c.lastMove.san === "e5" && c.historyLength === 2 &&
      c.isHumanTurn && c.remainingHumanTimeMs === before.humanTimeMs);
    const replacement = c.applyHumanMove("f1", "c4");
    worker.onmessage({ data: { id: worker.request.id, ok: true, from: "b8", to: "c6" } });
    s.check("the stale bot response cannot attach to the replacement move",
      replacement?.san === "Bc4" && c.historyLength === 3 && c.lastMove === replacement);
  }
  {
    const { c, advance, reply } = pacedBoard();
    const retained = c.requestBotMove(undefined, "manual", Promise.resolve("blunder"));
    await flush();
    const san = c.pendingCoachRetry?.move.san;
    advance(80_000);
    const playedOn = c.keepCoachMove();
    s.check("keeping a blunder explicitly releases a manual reading pause, and still waits for search",
      san === "e4" && playedOn && !c.keepCoachMove() && !c.pendingCoachRetry && !c.pendingBotPresentation &&
      c.thinking && c.historyLength === 1);
    reply();
    s.check("keeping the move commits exactly one bot reply", (await retained)?.san === "e5" && c.historyLength === 2);
  }
  for (const grade of ["good", "inaccuracy", "miss", undefined]) {
    const { c, reply } = pacedBoard();
    const finished = c.requestBotMove(undefined, "manual", grade ? Promise.resolve(grade) : Promise.reject(Error("unavailable")));
    reply();
    await flush();
    const waiting = c.pendingBotPresentation && !c.pendingCoachRetry;
    c.releaseBotPresentation();
    s.check(`ordinary pace survives a coach grade of ${grade ?? "unavailable"}`,
      waiting && (await finished)?.san === "e5");
  }
  {
    const { c, reply } = pacedBoard();
    let grade;
    const finished = c.requestBotMove(undefined, "manual", new Promise(resolve => { grade = resolve; }));
    reply();
    c.disableCoachRetry();
    grade("blunder");
    await flush();
    const waiting = c.pendingBotPresentation && !c.pendingCoachRetry;
    c.releaseBotPresentation();
    s.check("turning the coach off discards a late grade without overriding manual pace",
      waiting && (await finished)?.san === "e5");
  }
  {
    const { c, reply } = pacedBoard();
    const first = c.requestBotMove(undefined, undefined, Promise.resolve("mistake"));
    await flush();
    const suspended = c.serialize();
    c.closeBoard();
    const cancelled = await first;
    c.restore(suspended);
    c.openBoard();
    const second = c.requestBotMove(undefined, undefined, Promise.resolve("mistake"));
    await flush();
    const restored = c.pendingCoachRetry?.move.san === "e4";
    reply();
    c.disableCoachRetry();
    s.check("a saved game can re-offer the move after reopening with its original history and time",
      cancelled === null && restored && (await second)?.san === "e5" &&
      suspended.sanHistory.join(" ") === "e4" && c.remainingHumanTimeMs === suspended.humanTimeMs);
  }
  for (const accept of [true, false]) {
    const { c, reply } = pacedBoard();
    let grade;
    const pending = c.requestBotMove(undefined, 0, new Promise(resolve => { grade = resolve; }));
    const worker = workers.at(-1);
    if (accept) { grade("mistake"); await flush(); }
    worker.onerror({ message: "bot search crashed" });
    await flush();
    if (!accept) { grade("blunder"); await flush(); }
    const offered = c.pendingCoachRetry?.move.san === "e4";
    if (accept) {
      const undone = c.retryCoachMove();
      s.check("a crashing bot cannot take away the coach's existing undo offer",
        offered && undone && await pending === null && c.historyLength === 0 && c.isHumanTurn && !c.engineError);
    } else {
      const kept = c.keepCoachMove();
      const failure = await pending;
      const message = c.engineError;
      const again = c.requestBotMove(undefined, undefined, Promise.resolve("blunder"));
      reply();
      s.check("a late valid coach grade survives bot failure; keeping it allows search retry without a second decision",
        offered && kept && failure === null && message === "bot search crashed" &&
        (await again)?.san === "e5" && !c.pendingCoachRetry);
    }
  }
  {
    const c = new GameController();
    const fen = "4k3/8/8/8/3Pp3/8/8/4K3 b - d3 0 29";
    c.restore({ fen, playerColor: "b", clockMs: 0 });
    c.applyHumanMove("e4", "d3");
    const pending = c.requestBotMove(undefined, undefined, Promise.resolve("mistake"));
    await flush();
    const undone = c.retryCoachMove();
    s.check("black can retry an en passant capture from a custom board with both pawns restored",
      undone && await pending === null && c.chess.fen() === fen && c.historyLength === 0);
    c.restore({ fen: "7k/8/6K1/8/8/8/8/3Q4 w - - 0 1", playerColor: "w", clockMs: 0 });
    c.applyHumanMove("d1", "d8");
    const priorWorkers = workers.length;
    const terminal = await c.requestBotMove(undefined, "manual", Promise.resolve("blunder"));
    s.check("a terminal human move never requests search or offers to replay a completed game",
      terminal === null && !c.pendingCoachRetry && !c.pendingBotPresentation &&
      !c.retryCoachMove() && c.outcome === "win" && workers.length === priorWorkers);
  }
  return s.report();
}
