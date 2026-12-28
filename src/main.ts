import { Notice, Plugin } from "obsidian";
import { ChessSettingTab } from "./settings";
import { GameController } from "./game-controller";
import { ChessView, VIEW_TYPE_CHESS } from "./view";
import { applySeriesAction, isSeriesPuzzleFinished, restorePuzzleSeries, type PuzzleSeriesPort } from "./puzzle-series";
import { describeRecord, t } from "./i18n";
import {
  formatBotRating, MAX_COACH_HISTORY, sanitizeCoachHistory, sanitizePlayerRating, updatePlayerRating
} from "./rating";
import {
  clampAdaptiveThreshold, clampDifficulty, DEFAULT_SETTINGS, MAX_DIFFICULTY,
  MIN_DIFFICULTY, parseReplyDelay, sanitizeLevelStats
} from "./types";
import type { ChessBotSettings, CoachGameRecord, Difficulty, GameOutcome, LevelRecord } from "./types";

/** Well past the longest the settings tab offers. Only there to keep a nonsense
 *  value out of the clock arithmetic; the dropdown tops out at an hour. */
const MAX_TIME_CONTROL_MINUTES = 180;

export default class ChessBotPlugin extends Plugin {
  settings: ChessBotSettings;
  controller: GameController;
  private pendingSave: Promise<void> | null = null;

  readonly puzzleSeries: PuzzleSeriesPort = {
    read: () => this.settings.puzzleSeries,
    act: (expected, action) => {
      const previous = this.settings.puzzleSeries;
      const next = applySeriesAction(previous, expected, action, this.settings.solvedPuzzles);
      if (next !== previous) {
        this.settings.puzzleSeries = next;
        const run = next.active;
        if (run) {
          const id = run.ids[run.index];
          if (action.kind === "play" && isSeriesPuzzleFinished(run) && !run.shown && !run.wrong && run.clean) {
            if (!this.settings.solvedPuzzles.includes(id)) this.settings.solvedPuzzles.push(id);
            this.removeFailedPuzzle(id);
          } else if (action.kind === "play" && isSeriesPuzzleFinished(run) && !run.shown) {
            if (!this.settings.solvedPuzzles.includes(id)) this.settings.solvedPuzzles.push(id);
          } else if (action.kind === "reveal" || (action.kind === "play" && run.wrong !== null)) {
            if (!this.settings.failedPuzzles.includes(id)) this.settings.failedPuzzles.push(id);
          }
        }
        // The run, clean finish and individual credit reach disk in one write.
        void this.saveSettings();
      }
      return next;
    }
  };

  async onload() {
    await this.loadSettings();

    this.controller = new GameController();
    if (this.settings.savedGame) this.controller.restore(this.settings.savedGame, this.settings.difficulty);
    else {
      this.controller.newGame(
        this.settings.playerColor === "b" ? "b" : "w",
        this.timeControlMs,
        this.incrementMs,
        this.settings.difficulty
      );
    }
    this.controller.onChange(() => this.onGameChanged());

    this.registerView(VIEW_TYPE_CHESS, (leaf) => new ChessView(leaf, this));
    this.addRibbonIcon("crown", t("ribbonOpen"), () => this.activateView());

    this.addCommand({
      id: "open-board",
      name: t("cmdOpen"),
      callback: () => this.activateView()
    });
    this.addCommand({
      id: "open-puzzles",
      name: t("cmdOpenPuzzles"),
      callback: () => this.activateView(true)
    });
    this.addCommand({
      id: "undo-move",
      name: t("cmdUndo"),
      checkCallback: (checking) => {
        const leaf = this.app.workspace.activeLeaf?.view instanceof ChessView
          ? this.app.workspace.activeLeaf
          : this.app.workspace.getLeavesOfType(VIEW_TYPE_CHESS)[0];
        const view = leaf?.view instanceof ChessView ? leaf.view : null;
        if (!view || !view.canTriggerUndo()) return false;
        if (!checking) view.undoMove();
        return true;
      }
    });

    this.addSettingTab(new ChessSettingTab(this.app, this));
  }

  onunload(): void {
    this.controller?.dispose();
  }

  async activateView(puzzles = false) {
    const { workspace } = this.app;
    let leaf = puzzles && workspace.activeLeaf?.view instanceof ChessView
      ? workspace.activeLeaf : workspace.getLeavesOfType(VIEW_TYPE_CHESS)[0];
    if (!leaf) {
      leaf = workspace.getLeaf(true);
      await leaf.setViewState({ type: VIEW_TYPE_CHESS, active: true });
    }
    await workspace.revealLeaf(leaf);
    if (puzzles && leaf.view instanceof ChessView) leaf.view.openPuzzles();
  }

  get timeControlMs(): number {
    return this.settings.timeControlMinutes * 60 * 1000;
  }

  get incrementMs(): number {
    return this.settings.incrementSeconds * 1000;
  }

  private removeFailedPuzzle(id: string): boolean {
    const idx = this.settings.failedPuzzles.indexOf(id);
    if (idx < 0) return false;
    this.settings.failedPuzzles.splice(idx, 1);
    return true;
  }

  markPuzzleSolved(id: string): void {
    const added = !this.settings.solvedPuzzles.includes(id);
    if (added) this.settings.solvedPuzzles.push(id);
    const cleared = this.removeFailedPuzzle(id);
    if (added || cleared) void this.saveSettings();
  }

  markPuzzleFailed(id: string): void {
    if (this.settings.failedPuzzles.includes(id)) return;
    this.settings.failedPuzzles.push(id);
    void this.saveSettings();
  }

  /** Setting the level by hand is a statement about where you want to play, so
   *  it also wipes the streak — otherwise two old wins would immediately push
   *  the level past the one just chosen. */
  async setDifficulty(level: Difficulty): Promise<void> {
    this.settings.difficulty = clampDifficulty(level);
    this.settings.resultStreak = 0;
    // The explicit choice now owns both values. If the just-finished game is
    // undone later, its older adaptive snapshot must not overwrite them.
    if (this.controller.resultApplied) this.controller.resultApplied.superseded = true;
    await this.saveSettings();
  }

  /** "Wins 4 · losses 2 · draws 1" at one level, for the board and the settings
   *  tab. Empty for a level with no finished games behind it. */
  describeLevelRecord(level: Difficulty): string {
    return describeRecord(this.settings.levelStats[level]);
  }

  /** " · wins in a row: 2 of 3" for the difficulty button's tooltip. */
  describeStreak(): string {
    if (!this.settings.adaptiveDifficulty) return "";
    const streak = this.settings.resultStreak;
    if (streak === 0) return "";
    return t(streak > 0 ? "streakWins" : "streakLosses", {
      run: Math.abs(streak),
      threshold: this.settings.adaptiveThreshold
    });
  }

  /**
   * Runs on every controller notification. The tally is settled before adaptive
   * difficulty gets a look in, so a game is counted against the level it was
   * actually played at rather than the one its own result just moved it to.
   */
  private onGameChanged(): void {
    const counted = this.syncLevelStats();
    const levelMoved = this.syncAdaptiveDifficulty();
    if (counted || levelMoved) void this.persistGame();
  }

  /**
   * Keeps the per-level tally in step with the game on the board, on the same
   * terms as adaptive difficulty: a result counts once, a game that was already
   * over when the vault opened counts for nothing, and undoing back into a live
   * position takes the result back out of the counters.
   *
   * Returns whether anything changed, so the caller can decide to save.
   */
  private syncLevelStats(): boolean {
    const recorded = this.controller.statsRecorded;

    if (!this.controller.isGameOver) {
      if (!recorded) return false;
      this.adjustLevelRecord(recorded.level, recorded.outcome, -1);
      if (recorded.ratingBefore !== undefined) {
        this.settings.playerRating = recorded.ratingBefore;
        this.settings.ratedGames = recorded.ratedGamesBefore ?? 0;
      }
      this.controller.statsRecorded = null;
      return true;
    }

    if (recorded) return false;
    const outcome = this.controller.outcome;
    if (!outcome) return false; // e.g. the engine failed to start: not a result

    const level = this.controller.gameDifficulty;
    this.adjustLevelRecord(level, outcome, 1);
    const ratingBefore = this.settings.playerRating;
    const ratedGamesBefore = this.settings.ratedGames;
    const updated = updatePlayerRating(ratingBefore, ratedGamesBefore, level, outcome);
    this.settings.playerRating = updated.rating;
    this.settings.ratedGames = updated.ratedGames;
    this.controller.statsRecorded = {
      level,
      outcome,
      ratingBefore,
      ratedGamesBefore,
      ratingDelta: updated.delta
    };
    return true;
  }

  /** Stores one post-game coach digest per unique finished game so recurring
   *  strengths and habits can be tracked across recent sessions. */
  recordCoachSummary(record: CoachGameRecord): void {
    if (!record.key) return;
    if (this.settings.coachHistory.some(entry => entry.key === record.key)) return;
    this.settings.coachHistory = [...this.settings.coachHistory, record].slice(-MAX_COACH_HISTORY);
    void this.saveSettings();
  }

  /** Moves one counter by one game. A level of 0 is the "belongs to no bucket"
   *  marker a pre-existing finished game carries, and touches nothing. */
  private adjustLevelRecord(level: number, outcome: GameOutcome, delta: 1 | -1): void {
    if (!Number.isInteger(level) || level < MIN_DIFFICULTY || level > MAX_DIFFICULTY) return;
    const key = level as Difficulty;
    const record: LevelRecord = this.settings.levelStats[key] ?? { wins: 0, losses: 0, draws: 0 };
    const counter = outcome === "win" ? "wins" : outcome === "loss" ? "losses" : "draws";
    record[counter] = Math.max(0, record[counter] + delta);
    if (record.wins + record.losses + record.draws === 0) delete this.settings.levelStats[key];
    else this.settings.levelStats[key] = record;
  }

  /**
   * Adaptive difficulty: the level moves a step once the same result comes up
   * `adaptiveThreshold` games in a row. A draw of any kind — stalemate
   * included — breaks the streak without moving anything.
   *
   * Driven off controller notifications rather than the view, so it also fires
   * for a game that ends while the board is not the active tab. What it did is
   * recorded on the game itself: reopening the vault must not count the same
   * result a second time, and undoing back into a live position takes it back.
   */
  private syncAdaptiveDifficulty(): boolean {
    if (!this.settings.adaptiveDifficulty) return false;
    const applied = this.controller.resultApplied;

    if (!this.controller.isGameOver) {
      if (!applied) return false;
      if (applied.superseded) {
        this.controller.resultApplied = null;
        return true;
      }
      // Undo turned a finished game back into a live one. Put the level back
      // only if it is still where this result left it; the streak always.
      if (applied.to !== applied.from && this.settings.difficulty === applied.to) {
        this.settings.difficulty = clampDifficulty(applied.from);
      }
      this.settings.resultStreak = applied.streakBefore;
      this.controller.resultApplied = null;
      return true;
    }

    if (applied) return false;
    const outcome = this.controller.outcome;
    if (!outcome) return false; // e.g. the engine failed to start: not a result

    const from = this.controller.gameDifficulty;
    const streakBefore = this.settings.resultStreak;
    const threshold = this.settings.adaptiveThreshold;

    // A level chosen while this game was in progress is explicitly for the
    // next game. Keep that newer choice and its reset streak intact.
    if (this.settings.difficulty !== from) {
      this.controller.resultApplied = { from, to: from, streakBefore, superseded: true };
      return true;
    }

    let streak: number;
    if (outcome === "win") streak = streakBefore > 0 ? streakBefore + 1 : 1;
    else if (outcome === "loss") streak = streakBefore < 0 ? streakBefore - 1 : -1;
    else streak = 0;

    const runLength = Math.abs(streak);
    const reached = runLength >= threshold;
    let to = from;
    if (reached) to = clampDifficulty(from + (streak > 0 ? 1 : -1));
    // The streak has done its job once it is spent; the next step needs a fresh
    // run of results rather than one more game on top of the old one.
    if (reached) streak = 0;

    this.settings.difficulty = to;
    this.settings.resultStreak = streak;
    this.controller.resultApplied = { from, to, streakBefore };

    let notice = "";
    if (to > from) notice = t("adaptUp", { to: formatBotRating(to) });
    else if (to < from) notice = t("adaptDown", { to: formatBotRating(to) });
    else if (outcome === "draw") {
      if (streakBefore !== 0) notice = t("adaptDraw");
    } else if (reached) {
      // The streak filled up but the level had nowhere left to go.
      notice = outcome === "win"
        ? t("adaptMax", { max: formatBotRating(MAX_DIFFICULTY) })
        : t("adaptMin", { min: formatBotRating(MIN_DIFFICULTY) });
    } else {
      notice = outcome === "win"
        ? t("adaptWinRun", { run: runLength, threshold })
        : t("adaptLossRun", { run: runLength, threshold });
    }
    if (notice) new Notice(notice, 5000);
    return true;
  }

  /** Pushes settings the board mirrors (level, colour, sound, move arrow) back
   *  into any open board, so nothing there sits on a stale value. */
  private refreshBoards(): void {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_CHESS)) {
      // A deferred leaf hands back a placeholder rather than the real view.
      if (leaf.view instanceof ChessView) leaf.view.refreshFromSettings();
    }
  }

  async persistGame() {
    this.settings.savedGame = this.controller.serialize();
    await this.saveSettings();
  }

  /**
   * data.json is a plain file the person can edit, and a value out of range is
   * not harmless: a difficulty with no profile behind it left the bot silently
   * refusing to move, with the status line stuck on "the bot's move".
   */
  async loadSettings() {
    const raw = (await this.loadData()) as (Partial<ChessBotSettings> & { showEvaluation?: unknown }) | null;
    // Removed UI preference from older versions; do not keep writing a dead
    // setting back to data.json forever.
    if (raw) delete raw.showEvaluation;
    this.settings = { ...DEFAULT_SETTINGS, ...(raw ?? {}) };
    this.settings.difficulty = clampDifficulty(this.settings.difficulty);
    this.settings.coachEnabled = this.settings.coachEnabled === true;

    const minutes = Math.round(Number(this.settings.timeControlMinutes));
    this.settings.timeControlMinutes = Number.isFinite(minutes)
      ? Math.min(MAX_TIME_CONTROL_MINUTES, Math.max(0, minutes))
      : DEFAULT_SETTINGS.timeControlMinutes;

    const increment = Math.round(Number(this.settings.incrementSeconds));
    this.settings.incrementSeconds = Number.isFinite(increment)
      ? Math.min(60, Math.max(0, increment))
      : DEFAULT_SETTINGS.incrementSeconds;

    const volume = Math.round(Number(this.settings.soundVolume));
    this.settings.soundVolume = Number.isFinite(volume)
      ? Math.min(100, Math.max(0, volume))
      : DEFAULT_SETTINGS.soundVolume;

    this.settings.adaptiveThreshold = clampAdaptiveThreshold(this.settings.adaptiveThreshold);
    this.settings.replyDelaySeconds = parseReplyDelay(this.settings.replyDelaySeconds);

    const streak = Math.round(Number(this.settings.resultStreak));
    this.settings.resultStreak = Number.isFinite(streak) ? streak : 0;

    this.settings.levelStats = sanitizeLevelStats(this.settings.levelStats);
    const sanitizedRating = sanitizePlayerRating(
      raw?.playerRating,
      raw?.ratedGames,
      this.settings.levelStats,
      this.settings.difficulty
    );
    this.settings.playerRating = sanitizedRating.playerRating;
    this.settings.ratedGames = sanitizedRating.ratedGames;
    this.settings.coachHistory = sanitizeCoachHistory(raw?.coachHistory);
    this.settings.puzzleSeries = restorePuzzleSeries(raw?.puzzleSeries);
    const solved = this.settings.solvedPuzzles;
    this.settings.solvedPuzzles = Array.isArray(solved)
      ? [...new Set(solved.filter(id => typeof id === "string" && /^[a-zA-Z0-9]{5}$/.test(id)))]
      : [];
    const failed = this.settings.failedPuzzles;
    this.settings.failedPuzzles = Array.isArray(failed)
      ? [...new Set(failed.filter(id => typeof id === "string" && /^[a-zA-Z0-9]{5}$/.test(id)))]
      : [];

    if (!["w", "b", "random"].includes(this.settings.playerColor)) {
      this.settings.playerColor = DEFAULT_SETTINGS.playerColor;
    }
    if (!["player", "white", "black"].includes(this.settings.boardOrientation)) {
      this.settings.boardOrientation = DEFAULT_SETTINGS.boardOrientation;
    }
  }

  async saveSettings() {
    // A retry may arrive while the rejected move is still being saved.
    const save = () => this.saveData(this.settings);
    const write = this.pendingSave ? this.pendingSave.then(save, save) : save();
    this.pendingSave = write;
    try {
      await write;
    } finally {
      if (this.pendingSave === write) this.pendingSave = null;
    }
    this.refreshBoards();
  }
}
