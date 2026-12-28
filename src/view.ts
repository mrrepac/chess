import { ItemView, Menu, WorkspaceLeaf, setIcon, setTooltip } from "obsidian";
import { Chess, type Move, type PieceSymbol, type Square } from "chess.js";
import type ChessBotPlugin from "./main";
import type { GameController } from "./game-controller";
import { clampDifficulty, formatRecord, MAX_DIFFICULTY, MIN_DIFFICULTY } from "./types";
import { formatBotRating, formatRating } from "./rating";
import { describeDifficulty, t } from "./i18n";
import type { I18nKey } from "./i18n";
import type { Difficulty, PlayerColor } from "./types";
import {
  FILES, RANKS, findKing, illegalMoveReason, isLightSquare, legalMovesFrom, squareAt, statusText
} from "./rules";
import { createPieceImage } from "./pieces";
import { animateMove, stopMoveAnimation, type InterruptedMotion } from "./move-animation";
import { confirm } from "./confirm";
import { ChessSounds } from "./sound";
import { GameCoach } from "./game-coach";
import { GameReview } from "./game-review";
import { PuzzleMode } from "./puzzle-mode";
import { BoardAnalysis } from "./board-analysis";
import { AnalysisClient } from "./analysis-client";
import type { MoveQuality } from "./engine-analysis";
import { EvaluationBar } from "./evaluation-bar";
import { detectOpening } from "./opening-book";
import { moment } from "obsidian";

export const VIEW_TYPE_CHESS = "chess-bot-view";

/** How long the "you cannot go there" flash lasts. Must match the animations
 *  on `.chess-bot-square.illegal` in styles.css. */
const ILLEGAL_FLASH_MS = 340;
// A second game pane can close after its neighbour has already switched to puzzles.
const puzzlePanes = new Set<ChessView>();

interface DragState {
  from: Square;
  pointerId: number;
  startX: number;
  startY: number;
  moved: boolean;
  preview: HTMLElement | null;
}

interface AnnotationDragState {
  from: Square;
  pointerId: number;
}

export class ChessView extends ItemView {
  private plugin: ChessBotPlugin;
  private controller: GameController;
  private topbarEl: HTMLElement;
  private statusDotEl: HTMLElement;
  private boardEl: HTMLElement;
  private ranksEl: HTMLElement;
  private filesEl: HTMLElement;
  private statusEl: HTMLElement;
  private clockEl: HTMLElement;
  private clockValueEl: HTMLElement;
  private scoreEl: HTMLElement;
  private scorePiecesEl: HTMLElement;
  private scoreValueEl: HTMLElement;
  private lastScorePiecesKey = "";
  private historyHostEl: HTMLElement | null = null;
  private historyTitleEl: HTMLElement | null = null;
  private historyOpeningEl: HTMLElement | null = null;
  private historyListEl: HTMLElement | null = null;
  private historyFirstBtn: HTMLButtonElement | null = null;
  private historyPrevBtn: HTMLButtonElement | null = null;
  private historyNextBtn: HTMLButtonElement | null = null;
  private historyLastBtn: HTMLButtonElement | null = null;
  private lastHistoryKey = "";
  private lastActivePly: number | null = -1;
  private analysis: BoardAnalysis | null = null;
  private retryBtn: HTMLButtonElement;
  private showReplyBtn: HTMLButtonElement;
  private coachDecisionBtn: HTMLButtonElement;
  private reviewPly: number | null = null;
  private reviewGame: Chess | null = null;
  private variation: readonly string[] = [];
  private coach: GameCoach | null = null;
  private review: GameReview | null = null;
  private puzzles: PuzzleMode | null = null;
  private puzzleEntry: HTMLButtonElement;
  private puzzleMoveSource: "click" | "drag" | null = null;
  private puzzleReplyTimer: number | null = null;
  private puzzleMidState: { chess: Chess; lastMove: Move } | null = null;
  private gamePaneBeforePuzzles: { game: Chess; fen: string; square: Square | null; selected: Square | null } | null = null;
  private viewedChess: Chess;
  private viewedLastMove: Move | null = null;
  private selected: Square | null = null;
  private legalTargets = new Set<Square>();
  private markedSquares = new Set<Square>();
  private markedArrows = new Map<string, { from: Square; to: Square }>();
  private annotationDrag: AnnotationDragState | null = null;
  private flipped = false;
  private unsubscribe: (() => void) | null = null;
  private sounds: ChessSounds;
  private drag: DragState | null = null;
  private clickMotion?: Promise<void>;
  private clockTimer: number | null = null;
  private boardResize: ResizeObserver | null = null;
  private keyboardSquare: Square | null = null;
  private transientHint: string | null = null;
  private hintTimer: number | null = null;
  private newGamePromptOpen = false;
  /** Dismisses a promotion picker that was mounted outside the view root. */
  private finishPromotion: ((result: PieceSymbol | undefined) => void) | null = null;
  /** The level and contextual action can change behind the view's back. */
  private syncToolbar: () => void = () => {};

  constructor(leaf: WorkspaceLeaf, plugin: ChessBotPlugin) {
    super(leaf);
    this.plugin = plugin;
    this.controller = plugin.controller;
    this.viewedChess = this.controller.chess;
    this.sounds = new ChessSounds(() =>
      this.plugin.settings?.soundEnabled ? this.plugin.settings.soundVolume / 100 : 0
    );
  }

  getViewType(): string {
    return VIEW_TYPE_CHESS;
  }

  getDisplayText(): string {
    return t("viewTitle");
  }

  openPuzzles(): void {
    if (!this.puzzles?.isOpen) this.puzzles?.open();
  }

  canTriggerUndo(): boolean {
    return !this.puzzles?.isOpen && this.reviewPly === null && !this.review?.isPracticing && this.controller.canUndo;
  }

  undoMove(): boolean {
    if (!this.canTriggerUndo()) return false;
    if (!this.controller.undoHumanTurn()) return false;
    this.selected = null;
    this.legalTargets.clear();
    this.clearAnnotations();
    if (this.hintTimer !== null) this.win?.clearTimeout(this.hintTimer);
    this.hintTimer = null;
    this.transientHint = null;
    this.sounds.play("undo");
    void this.plugin.persistGame();
    return true;
  }

  /** The view's own document/window, so a popped-out pane keeps working:
   *  a bare `document` there points at the main window, not this one. */
  private get doc(): Document {
    return this.contentEl.doc;
  }

  private get win(): Window {
    return this.contentEl.win;
  }

  getIcon(): string {
    // Lucide (bundled with Obsidian) has no chess-pawn glyph; crown reads as
    // "chess" clearly enough and is a real icon id (confirmed in obsidian.asar).
    return "crown";
  }

  async onOpen() {
    const root = this.contentEl;
    root.empty();
    root.addClass("chess-bot-view");
    root.removeEventListener("keydown", this.handleViewKeyDown);
    root.addEventListener("keydown", this.handleViewKeyDown);

    const layout = root.createDiv({ cls: "chess-bot-layout" });
    this.topbarEl = layout.createDiv({ cls: "chess-bot-topbar" });
    const statusGroup = this.topbarEl.createDiv({ cls: "chess-bot-status-group" });
    this.statusDotEl = statusGroup.createSpan({ cls: "chess-bot-status-dot" });
    this.statusDotEl.setAttribute("aria-hidden", "true");
    this.statusEl = statusGroup.createDiv({ cls: "chess-bot-status" });
    this.statusEl.setAttribute("role", "status");
    this.statusEl.setAttribute("aria-live", "polite");
    this.retryBtn = statusGroup.createEl("button", { cls: "chess-bot-retry-button" });
    setIcon(this.retryBtn, "refresh-cw");
    setTooltip(this.retryBtn, t("tipRetry"));
    this.retryBtn.addEventListener("click", () => void this.maybeTriggerBot());
    this.showReplyBtn = statusGroup.createEl("button", {
      cls: "chess-bot-show-reply hidden", text: t("showBotReply"), attr: { type: "button" }
    });
    this.showReplyBtn.addEventListener("click", () => {
      const returnToBoard = this.doc.activeElement === this.showReplyBtn;
      this.controller.releaseBotPresentation();
      if (returnToBoard) this.boardEl.querySelector<HTMLElement>('[role="gridcell"][tabindex="0"]')?.focus({ preventScroll: true });
    });
    this.coachDecisionBtn = statusGroup.createEl("button", {
      cls: "chess-bot-coach-decision hidden", text: t("coachDecisionLink"), attr: { type: "button" }
    });
    this.coachDecisionBtn.addEventListener("click", () => {
      this.contentEl.querySelector<HTMLButtonElement>(".chess-coach-try")?.focus();
    });

    const controls = this.topbarEl.createDiv({ cls: "chess-bot-controls" });
    const grades = this.topbarEl.createDiv({ cls: "chess-move-grades" });
    this.clockEl = controls.createSpan({ cls: "chess-bot-clock" });
    setIcon(this.clockEl, "clock-3");
    this.clockValueEl = this.clockEl.createSpan();
    this.scoreEl = controls.createSpan({ cls: "chess-bot-score" });
    setIcon(this.scoreEl, "scale");
    this.scorePiecesEl = this.scoreEl.createSpan({ cls: "chess-bot-captured", attr: { "aria-hidden": "true" } });
    this.scoreValueEl = this.scoreEl.createSpan();
    this.lastScorePiecesKey = "";
    this.puzzleEntry = controls.createEl("button", { text: t("puzzleEntry"), attr: { type: "button", "data-puzzle-entry": "" } });
    this.puzzleEntry.addEventListener("click", () => this.openPuzzles());

    // Obsidian draws its own tooltip for anything carrying an aria-label, so an
    // element with both that and a `title` gets two of them, one over the other.
    // setTooltip is the one mechanism: it sets the aria-label and leaves the
    // native tooltip out of it.
    const iconButton = (icon: string, label: string): HTMLButtonElement => {
      const button = controls.createEl("button", { cls: "chess-bot-icon-button" });
      setIcon(button, icon);
      setTooltip(button, label);
      return button;
    };

    const undoBtn = iconButton("undo-2", t("tipUndo"));
    undoBtn.addEventListener("click", () => {
      this.undoMove();
    });

    const actionBtn = iconButton("plus", t("tipNewGame"));
    actionBtn.addEventListener("click", () => {
      if (this.puzzles?.isOpen || this.reviewPly !== null || this.review?.isPracticing) return;
      if (!this.controller.isGameOver && this.controller.historyLength > 0) {
        void this.resignWithConfirmation();
      } else {
        void this.startNewGame();
      }
    });

    const difficultyBtn = controls.createEl("button", {
      cls: "chess-bot-difficulty-button",
      text: formatBotRating(this.plugin.settings.difficulty)
    });
    const updateDifficultyLabel = () => {
      const currentLevel = this.controller.gameDifficulty;
      const nextLevel = this.plugin.settings.difficulty;
      const current = formatBotRating(currentLevel);
      const next = formatBotRating(nextLevel);
      const playerRating = this.plugin.settings.playerRating;
      difficultyBtn.empty();
      difficultyBtn.createSpan({ text: currentLevel === nextLevel ? current : `${current}→${next}` });
      // One line: the tooltip is a single run of text, so a newline in here
      // would come out as a space anyway.
      setTooltip(difficultyBtn, [
        t("tipLevelCurrent", { current }),
        nextLevel === currentLevel ? t("tipLevelNextSame") : t("tipLevelNext", { next }),
        playerRating !== null ? t("tipPlayerRating", { rating: formatRating(playerRating) }) : "",
        this.plugin.describeLevelRecord(currentLevel),
        t("tipLevelPick", { streak: this.plugin.describeStreak() })
      ].filter(Boolean).join(". "));
    };
    difficultyBtn.addEventListener("click", () => {
      const current = this.plugin.settings.difficulty;
      void this.plugin.setDifficulty((current === MAX_DIFFICULTY ? MIN_DIFFICULTY : current + 1) as Difficulty);
    });
    // Clicking through nine levels to drop from 10 to 1 is the only way down
    // that a single cycling button offers, so the wheel steps either way and
    // right-click opens the whole ladder at once.
    difficultyBtn.addEventListener("wheel", (event) => {
      event.preventDefault();
      this.stepDifficulty(event.deltaY < 0 ? 1 : -1);
    }, { passive: false });
    difficultyBtn.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.showDifficultyMenu(event);
    });

    const updateButtonStates = () => {
      const lockedByReview = this.reviewPly !== null || !!this.review?.isPracticing;
      undoBtn.disabled = lockedByReview || !this.controller.canUndo;
      setTooltip(undoBtn, lockedByReview ? t("tipReviewFirst") : t("tipUndo"));

      const canResign = !this.controller.isGameOver && this.controller.historyLength > 0;
      const finished = this.controller.isGameOver;
      actionBtn.empty();
      setIcon(actionBtn, canResign ? "flag" : "plus");
      actionBtn.toggleClass("finished", finished);
      if (finished) actionBtn.createSpan({ cls: "chess-bot-action-label", text: t("tipNewGame") });
      actionBtn.disabled = lockedByReview;
      setTooltip(actionBtn, actionBtn.disabled
        ? t("tipReviewFirst")
        : canResign ? t("tipResign") : finished ? t("tipNewGameEnter") : t("tipNewGame"));
    };

    this.syncToolbar = () => {
      updateDifficultyLabel();
      updateButtonStates();
    };
    this.syncToolbar();
    const frame = layout.createDiv({ cls: "chess-bot-board-frame" });
    this.ranksEl = frame.createDiv({ cls: "chess-bot-ranks", attr: { "aria-hidden": "true" } });
    this.boardEl = frame.createDiv({ cls: "chess-bot-board" });
    this.filesEl = frame.createDiv({ cls: "chess-bot-files", attr: { "aria-hidden": "true" } });
    for (const rank of RANKS) this.ranksEl.createSpan({ text: String(rank) });
    for (const file of FILES) this.filesEl.createSpan({ text: file });
    this.flipped = false;
    this.boardEl.setAttribute("role", "grid");
    this.boardEl.setAttribute("aria-label", t("ariaBoard"));
    this.boardEl.setAttribute("aria-rowcount", "8");
    this.boardEl.setAttribute("aria-colcount", "8");
    this.boardEl.addEventListener("pointerdown", this.handlePointerDown);
    this.boardEl.addEventListener("keydown", this.handleBoardKeyDown);
    this.boardEl.addEventListener("contextmenu", event => {
      event.preventDefault();
      event.stopPropagation();
    });
    // The move arrow is drawn in pixels off the squares it connects, so every
    // resize of the pane needs it drawn again. It also covers the first paint:
    // a board with no layout yet has nothing to measure, and this fires as soon
    // as it does. The constructor comes from the view's own window, so a
    // popped-out board observes with that window's implementation.
    const win = this.win as unknown as { ResizeObserver: typeof ResizeObserver };
    this.boardResize = new win.ResizeObserver(() => {
      this.drawBotMoveArrow();
      this.paintAnnotations();
    });
    this.boardResize.observe(this.boardEl);

    const analysis = new BoardAnalysis(grades, this.boardEl, new EvaluationBar(frame),
      (ply, move) => this.review?.analysisAt(ply, move));
    this.analysis = analysis;
    const lessons = layout.createDiv({ cls: "chess-bot-lessons" });
    this.mountMoveHistory(lessons);
    this.puzzles = new PuzzleMode(
      this.topbarEl.createDiv(),
      external => this.onPuzzleChange(external),
      () => this.plugin.settings.solvedPuzzles,
      id => this.plugin.markPuzzleSolved(id),
      this.plugin.puzzleSeries,
      () => this.plugin.settings.failedPuzzles,
      id => this.plugin.markPuzzleFailed(id)
    );
    this.coach = new GameCoach(lessons.createDiv(), this.boardEl, this.controller, enabled => {
      this.plugin.settings.coachEnabled = enabled;
      if (!enabled) this.controller.disableCoachRetry();
      this.syncLearning();
      void this.plugin.saveSettings();
    }, (move, history) => analysis.analyzeMove(move, history), move => {
      this.keyboardSquare = move.from;
      if (this.hintTimer !== null) this.win.clearTimeout(this.hintTimer);
      this.hintTimer = null;
      this.transientHint = null;
      if (move && this.reviewPly === null) this.clearAnnotations();
      this.render();
      this.boardEl.querySelector<HTMLElement>(`[data-square="${move.from}"]`)?.focus({ preventScroll: true });
      void this.plugin.persistGame();
    }, {
      peekAnalysis: (move, history) => analysis.peekMove(move, history),
      rememberAnalysis: (move, history, result) => analysis.rememberMove(move, history, result),
      playerRating: () => this.plugin.settings.playerRating,
      recentHistory: () => this.plugin.settings.coachHistory,
      onRecordSummary: record => this.plugin.recordCoachSummary(record),
      onSelectPly: ply => this.jumpToPly(ply)
    });
    this.review = new GameReview(lessons.createDiv(), (ply, variation = []) => {
      this.reviewGame = this.controller.chess;
      this.reviewPly = ply;
      this.variation = variation;
      if (this.puzzles?.isOpen) return;
      const focusedReview = this.doc.activeElement?.closest(".chess-game-review");
      const focusDrill = this.review?.canAttempt && focusedReview && lessons.contains(focusedReview);
      this.finishPromotion?.(undefined);
      if (this.hintTimer !== null) this.win.clearTimeout(this.hintTimer);
      this.hintTimer = null;
      this.transientHint = null;
      this.selected = null;
      this.legalTargets.clear();
      this.finishDrag();
      if (focusDrill) this.keyboardSquare = this.review?.practiceHint ?? this.keyboardSquare;
      this.clearAnnotations();
      this.render();
      if (focusDrill) this.boardEl.querySelector<HTMLElement>('[role="gridcell"][tabindex="0"]')?.focus({ preventScroll: true });
    }, {
      peekMove: (move, history) => analysis.peekMove(move, history),
      rememberMove: (move, history, result) => analysis.rememberMove(move, history, result)
    });

    this.clearAncestorWidthCaps();
    this.unsubscribe = this.controller.onChange(move => {
      if (this.puzzles?.isOpen) return;
      const wasFlipped = this.flipped;
      this.applyOrientation();
      // A live reply extends the game without changing the position under review.
      if (this.reviewPly !== null && this.reviewPly < this.controller.historyLength &&
          wasFlipped === this.flipped && (move || this.controller.thinking)) {
        this.updateStatus(this.controller.historyLength);
        this.syncToolbar();
        this.syncLearning();
        return;
      }
      // Starting the search changes the status, but the board still shows
      // the same human move. Rebuilding its squares would cancel the slide.
      if (!move && this.clickMotion && this.controller.thinking && this.viewedLastMove === this.controller.lastMove) {
        this.updateStatus(this.controller.historyLength);
        this.syncLearning();
        return;
      }
      if (move && this.reviewPly === null) this.clearAnnotations();
      this.render();
      if (move && this.reviewPly === null && this.viewedLastMove === move) {
        const finished = animateMove(this.boardEl, move);
        if (move.color === this.controller.humanColor) this.clickMotion = finished;
      }
    });
    this.applyOrientation();
    this.controller.openBoard();
    this.render();
    // Only the clock changes between repaints; everything else on that row is
    // driven by controller notifications, so it does not belong on a timer.
    this.clockTimer = this.win.setInterval(() => this.updateClock(), 250);
    void this.maybeTriggerBot();
  }

  /** Called by the plugin when a setting the board mirrors changed elsewhere. */
  refreshFromSettings(): void {
    if (!this.boardEl) return;
    // A shared series update can change the side to move and repaint this pane.
    if (this.puzzles?.isOpen) this.puzzles.refreshProgress();
    const wasFlipped = this.flipped;
    this.applyOrientation();
    if (this.puzzles?.isOpen) {
      if (wasFlipped !== this.flipped) this.render();
      else this.drawBotMoveArrow();
      return;
    }
    this.syncToolbar();
    if (wasFlipped !== this.flipped) this.render();
    else {
      this.drawBotMoveArrow();
      this.syncLearning();
    }
  }

  private cancelPuzzleReply(): void {
    if (this.puzzleReplyTimer !== null) {
      this.win?.clearTimeout(this.puzzleReplyTimer);
      this.puzzleReplyTimer = null;
    }
    this.puzzleMidState = null;
  }

  private onPuzzleChange(external = false): void {
    const puzzles = this.puzzles;
    if (!puzzles) return;
    this.cancelPuzzleReply();
    const transition = !external ? puzzles.consumeTransition?.() ?? null : null;
    const moveSource = this.puzzleMoveSource;
    const open = puzzles.isOpen;
    const previous = this.gamePaneBeforePuzzles;
    const entering = open && !previous;
    if (entering) {
      this.gamePaneBeforePuzzles = { game: this.controller.chess, fen: this.viewedChess.fen(),
        square: this.keyboardSquare, selected: this.drag ? null : this.selected };
      puzzlePanes.add(this);
      this.controller.closeBoard(true);
    }
    this.finishPromotion?.(undefined);
    this.finishDrag();
    this.finishAnnotationDrag();
    this.clearAnnotations();
    if (this.hintTimer !== null) this.win?.clearTimeout(this.hintTimer);
    this.hintTimer = null;
    this.transientHint = null;
    this.selected = null;
    this.legalTargets.clear();
    if (!open && previous) {
      this.gamePaneBeforePuzzles = null;
      puzzlePanes.delete(this);
      this.controller.openBoard();
      this.keyboardSquare = previous.square;
      // Restore a selected piece only while the same game position is still
      // accepting moves. A second open game pane may have continued playing.
      if (previous.selected && previous.game === this.controller.chess && this.canPlayOnBoard) {
        const position = this.reviewPly === null ? this.controller.chess : this.controller.positionAtPly(this.reviewPly).chess;
        if (previous.fen === position.fen()) {
          this.selected = previous.selected;
          this.legalTargets = new Set(legalMovesFrom(position, this.selected).map(move => move.to));
        }
      }
    }
    const active = this.doc.activeElement as HTMLElement | null;
    const focusKey = active && this.contentEl.contains(active) ? active.dataset.puzzleKey : undefined;
    const boardWasFocused = active && this.boardEl.contains(active);
    const focusBoard = !external && open && puzzles.canAttempt && (entering ||
      ["next", "hint", "repeat", "retry", "reset-filters", "new-series", "confirm-restart"].includes(focusKey ?? ""));
    if (entering) this.keyboardSquare = null;
    if (focusKey === "hint" && puzzles.hintSquare) this.keyboardSquare = puzzles.hintSquare;
    this.contentEl.toggleClass("chess-solving-puzzle", open);
    this.contentEl.toggleClass("chess-puzzle-empty", open && !puzzles.position);
    this.applyOrientation();

    const animatePlayer = moveSource !== "drag";
    const canStageReply = Boolean(open && transition?.player && transition.reply && this.win && this.boardEl?.clientWidth);
    if (canStageReply && transition?.player && transition.reply) {
      const midChess = new Chess(transition.player.after);
      this.puzzleMidState = { chess: midChess, lastMove: transition.player };
      this.render();
      this.sounds.playMove(transition.player, midChess.isCheck(), null);
      if (animatePlayer) void animateMove(this.boardEl, transition.player);
      const reply = transition.reply;
      const finished = transition.finished;
      this.puzzleReplyTimer = this.win.setTimeout(() => {
        this.puzzleReplyTimer = null;
        this.puzzleMidState = null;
        if (!this.puzzles?.isOpen || !this.puzzles.position) return;
        this.render();
        this.sounds.playMove(reply, this.puzzles.position.isCheck(), finished ? "win" : null);
        void animateMove(this.boardEl, reply);
        if (boardWasFocused && this.puzzles.canAttempt) {
          this.boardEl.querySelector<HTMLElement>('[role="gridcell"][tabindex="0"]')?.focus({ preventScroll: true });
        }
      }, animatePlayer ? 360 : 220);
      return;
    }

    this.render();
    if (open && transition) {
      if (transition.wrong) {
        this.sounds.play("undo");
      } else if (transition.player) {
        const current = puzzles.position;
        this.sounds.playMove(transition.reply ?? transition.player, current?.isCheck() ?? false, transition.finished ? "win" : null);
        if (animatePlayer && !transition.reply && this.boardEl?.clientWidth) {
          void animateMove(this.boardEl, transition.player);
        }
      }
    }
    if (!open && previous) {
      this.puzzleEntry.focus({ preventScroll: true });
      if (!this.controller.engineError) void this.maybeTriggerBot();
    } else if (focusBoard) {
      this.boardEl.querySelector<HTMLElement>('[role="gridcell"][tabindex="0"]')?.focus({ preventScroll: true });
    } else if (!external && open && !puzzles.canAttempt && (entering || boardWasFocused)) {
      queueMicrotask(() => {
        if (!this.puzzles?.isOpen || this.puzzles.canAttempt) return;
        const focused = this.doc.activeElement;
        if (focused && focused !== this.doc.body && !this.contentEl.contains(focused)) return;
        const action = this.contentEl.querySelector<HTMLElement>(
          '[data-puzzle-key="next"], [data-puzzle-key="new-series"], [data-puzzle-key="repeat"], [data-puzzle-key="reset-filters"]'
        ) ?? this.contentEl.querySelector<HTMLElement>('[data-puzzle-key="close"]');
        action?.focus({ preventScroll: true });
      });
    }
  }

  private mountMoveHistory(parent: HTMLElement): void {
    const host = parent.createDiv({ cls: "chess-move-history" });
    host.hidden = true;
    const header = host.createDiv({ cls: "chess-history-header" });
    this.historyTitleEl = header.createDiv({ cls: "chess-history-title", text: t("movesTitle") });
    const nav = header.createDiv({ cls: "chess-history-nav" });
    const navButton = (icon: string, tip: string, onClick: () => void): HTMLButtonElement => {
      const btn = nav.createEl("button", { cls: "chess-history-nav-btn", attr: { type: "button" } });
      setIcon(btn, icon);
      setTooltip(btn, tip);
      btn.addEventListener("click", onClick);
      return btn;
    };
    this.historyFirstBtn = navButton("chevrons-left", t("tipFirstMove"), () => this.jumpToPly(0));
    this.historyPrevBtn = navButton("chevron-left", t("tipPrevMove"), () => this.stepHistory(-1));
    this.historyNextBtn = navButton("chevron-right", t("tipNextMove"), () => this.stepHistory(1));
    this.historyLastBtn = navButton("chevrons-right", t("tipLivePosition"), () => this.jumpToPly(null));
    this.historyOpeningEl = host.createDiv({ cls: "chess-history-opening" });
    this.historyOpeningEl.hidden = true;
    this.historyListEl = host.createDiv({ cls: "chess-history-list" });
    this.historyHostEl = host;
  }

  private syncMoveHistory(): void {
    const host = this.historyHostEl;
    const list = this.historyListEl;
    const titleEl = this.historyTitleEl;
    if (!host || !list || !titleEl) return;
    const practice = !!this.review?.isPracticing;
    const moves = this.controller.chess.history();
    const total = moves.length;
    if (this.puzzles?.isOpen || practice || total === 0) {
      host.hidden = true;
      return;
    }
    host.hidden = false;
    const locale = moment.locale() === "ru" ? "ru" : "en";
    const opening = detectOpening(this.viewedChess, locale) ?? detectOpening(this.controller.chess, locale);
    titleEl.setText(t("movesTitle"));
    if (this.historyOpeningEl) {
      this.historyOpeningEl.hidden = !opening;
      this.historyOpeningEl.setText(opening ?? "");
    }

    const effectivePly = this.reviewPly ?? total;
    if (this.historyFirstBtn) this.historyFirstBtn.disabled = effectivePly <= 0;
    if (this.historyPrevBtn) this.historyPrevBtn.disabled = effectivePly <= 0;
    if (this.historyNextBtn) this.historyNextBtn.disabled = this.reviewPly === null && this.variation.length === 0;
    if (this.historyLastBtn) this.historyLastBtn.disabled = this.reviewPly === null && this.variation.length === 0;

    const startFen = this.controller.chess.getHeaders().FEN ?? "";
    const startBlack = startFen ? startFen.split(" ")[1] === "b" : false;
    const startMoveNum = startFen ? Number(startFen.split(" ")[5] || 1) : 1;
    const key = `${startFen}|${total}|${moves[total - 1] ?? ""}`;
    const activePly = this.variation.length > 0 ? (this.reviewPly ?? total) : effectivePly;

    if (key !== this.lastHistoryKey) {
      this.lastHistoryKey = key;
      this.lastActivePly = -1;
      list.empty();
      let moveNum = startMoveNum;
      let i = 0;
      if (startBlack && total > 0) {
        const pair = list.createDiv({ cls: "chess-history-pair" });
        pair.createSpan({ cls: "chess-history-num", text: `${moveNum}…` });
        pair.createSpan({ cls: "chess-history-placeholder" });
        const ply = 1;
        const btn = pair.createEl("button", { cls: "chess-history-ply", text: moves[0], attr: { type: "button" } });
        btn.dataset.ply = String(ply);
        btn.addEventListener("click", () => this.jumpToPly(ply));
        i = 1;
        moveNum++;
      }
      while (i < total) {
        const pair = list.createDiv({ cls: "chess-history-pair" });
        pair.createSpan({ cls: "chess-history-num", text: `${moveNum}.` });
        const whitePly = i + 1;
        const wBtn = pair.createEl("button", { cls: "chess-history-ply", text: moves[i], attr: { type: "button" } });
        wBtn.dataset.ply = String(whitePly);
        wBtn.addEventListener("click", () => this.jumpToPly(whitePly));
        if (i + 1 < total) {
          const blackPly = i + 2;
          const bBtn = pair.createEl("button", { cls: "chess-history-ply", text: moves[i + 1], attr: { type: "button" } });
          bBtn.dataset.ply = String(blackPly);
          bBtn.addEventListener("click", () => this.jumpToPly(blackPly));
        }
        i += 2;
        moveNum++;
      }
    }

    if (activePly !== this.lastActivePly) {
      this.lastActivePly = activePly;
      for (const el of Array.from(list.querySelectorAll<HTMLElement>(".chess-history-ply.active"))) {
        el.removeClass("active");
        el.removeAttribute("aria-current");
      }
      if (activePly > 0) {
        const activeEl = list.querySelector<HTMLElement>(`.chess-history-ply[data-ply="${activePly}"]`);
        if (activeEl) {
          activeEl.addClass("active");
          activeEl.setAttribute("aria-current", "step");
          this.scrollHistoryItemIntoView(list, activeEl);
        }
      }
    }
  }

  /** Scroll only the move-history box itself; Element.scrollIntoView also
   *  scrolls outer containers (.chess-bot-view) and yanks the board on phones. */
  private scrollHistoryItemIntoView(list: HTMLElement, item: HTMLElement): void {
    const listRect = list.getBoundingClientRect?.();
    const itemRect = item.getBoundingClientRect?.();
    if (!listRect || !itemRect || listRect.height <= 0) return;
    if (itemRect.top < listRect.top) {
      list.scrollTop += itemRect.top - listRect.top;
    } else if (itemRect.bottom > listRect.bottom) {
      list.scrollTop += itemRect.bottom - listRect.bottom;
    }
  }

  private syncLearning(): void {
    if (this.puzzles?.isOpen) return;
    this.review?.sync(this.controller.chess, this.controller.humanColor, this.controller.isGameOver,
      this.reviewPly, this.variation);
    const practice = !!this.review?.isPracticing;
    this.contentEl.toggleClass("chess-practicing", practice);
    this.syncMoveHistory();
    if (!practice) {
      this.analysis?.sync(this.controller.chess, this.viewedChess, this.viewedLastMove, this.reviewPly,
        this.variation, this.flipped, this.controller.humanColor);
    }
    const activeSummaryPly = this.variation.length === 0
      ? (this.reviewPly ?? this.controller.historyLength)
      : null;
    this.coach?.sync(this.plugin.settings.coachEnabled, this.reviewPly !== null, practice, activeSummaryPly);
  }

  private applyOrientation(): void {
    const orientation = this.plugin.settings.boardOrientation;
    const flipped = orientation === "black"
      || (orientation === "player" && this.inputColor === "b");
    if (flipped === this.flipped) return;
    this.flipped = flipped;
    for (const axis of [this.ranksEl, this.filesEl]) {
      axis.replaceChildren(...Array.from(axis.children).reverse());
    }
  }

  private stepDifficulty(step: 1 | -1): void {
    const next = clampDifficulty(this.plugin.settings.difficulty + step);
    if (next !== this.plugin.settings.difficulty) void this.plugin.setDifficulty(next);
  }

  jumpToPly(target: number | null): void {
    if (this.puzzles?.isOpen || this.review?.isPracticing) return;
    const total = this.controller.historyLength;
    if (total === 0) return;
    const normalized = target === null || target >= total ? null : Math.max(0, Math.trunc(target));
    const nextEffective = normalized ?? total;
    const currentEffective = this.reviewPly ?? total;
    if (this.variation.length === 0 && nextEffective === currentEffective) return;
    const delta = nextEffective - currentEffective;
    const previousMove = this.viewedLastMove;
    const wasVariation = this.variation.length > 0;
    this.variation = [];
    this.reviewGame = this.controller.chess;
    this.reviewPly = normalized;
    this.selected = null;
    this.legalTargets.clear();
    this.clearAnnotations();
    this.finishDrag();
    const interrupted = this.render();
    if (!wasVariation && Math.abs(delta) === 1) {
      const move = delta < 0 ? previousMove : this.viewedLastMove;
      if (move) void animateMove(this.boardEl, move, delta < 0 ? "backward" : "forward", interrupted);
    }
  }

  private stepHistory(step: 1 | -1): void {
    if (this.puzzles?.isOpen || this.review?.isPracticing) return;
    const total = this.controller.historyLength;
    if (total === 0) return;
    const current = this.reviewPly ?? total;
    const target = Math.min(total, Math.max(0, current + step));
    if (target === current) return;
    const previousMove = this.viewedLastMove;
    const wasVariation = this.variation.length > 0;
    this.variation = [];
    this.reviewGame = this.controller.chess;
    this.reviewPly = target === total ? null : target;
    this.selected = null;
    this.legalTargets.clear();
    this.clearAnnotations();
    this.finishDrag();
    const interrupted = this.render();
    const move = step < 0 ? previousMove : this.viewedLastMove;
    if (move && !wasVariation) void animateMove(this.boardEl, move, step < 0 ? "backward" : "forward", interrupted);
  }

  /** The whole ladder in one menu, each bot rating with what it plays like and
   *  how the games against it have gone. */
  private showDifficultyMenu(event: MouseEvent): void {
    const menu = new Menu();
    const playerRating = this.plugin.settings.playerRating;
    if (playerRating !== null) {
      menu.addItem(item => item
        .setTitle(t("tipPlayerRating", { rating: formatRating(playerRating) }))
        .setDisabled(true));
      menu.addSeparator();
    }
    const current = this.plugin.settings.difficulty;
    for (let level = MIN_DIFFICULTY; level <= MAX_DIFFICULTY; level++) {
      const value = level as Difficulty;
      const record = formatRecord(this.plugin.settings.levelStats[value]);
      menu.addItem(item => item
        .setTitle(record ? `${describeDifficulty(value)}  ·  ${record}` : describeDifficulty(value))
        .setChecked(value === current)
        .onClick(() => void this.plugin.setDifficulty(value)));
    }
    menu.showAtMouseEvent(event);
  }

  /**
   * Obsidian's readable-line-length machinery can cap a pane's content width
   * well below what's actually available (same symptom hit in md-calendar).
   * Since this view owns its whole pane, strip any max-width it inherited
   * from ancestors up to .view-content — inline styles win outright, no need
   * to reverse-engineer which selector is responsible.
   */
  private clearAncestorWidthCaps(): void {
    let el: HTMLElement | null = this.contentEl;
    while (el) {
      el.setCssStyles({ maxWidth: "none" });
      if (el.hasClass("view-content")) break;
      el = el.parentElement;
    }
  }

  async onClose() {
    const liveBoardOpen = !this.gamePaneBeforePuzzles;
    this.cancelPuzzleReply();
    puzzlePanes.delete(this);
    this.puzzles?.dispose();
    this.puzzles = null;
    this.gamePaneBeforePuzzles = null;
    this.analysis?.dispose();
    this.analysis = null;
    this.coach?.dispose();
    this.review?.dispose();
    this.coach = null;
    this.review = null;
    stopMoveAnimation(this.boardEl);
    this.contentEl.removeEventListener("keydown", this.handleViewKeyDown);
    this.finishPromotion?.(undefined);
    this.finishDrag();
    this.finishAnnotationDrag();
    this.sounds.close();
    this.boardResize?.disconnect();
    this.boardResize = null;
    if (this.clockTimer !== null) this.win.clearInterval(this.clockTimer);
    this.clockTimer = null;
    if (this.hintTimer !== null) this.win.clearTimeout(this.hintTimer);
    this.hintTimer = null;
    // The clock belongs to time spent at the board, not to wall time.
    if (liveBoardOpen) this.controller.closeBoard([...puzzlePanes].some(pane => pane.controller === this.controller));
    void this.plugin.persistGame();
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  /**
   * Pointer events rather than mouse events: they are what a touchscreen
   * actually emits, so dragging a piece works on mobile instead of only
   * producing a synthesised click after the fact.
   */
  private get canPlayOnBoard(): boolean {
    if (this.puzzleMidState) return false;
    if (this.puzzles?.isOpen) return this.puzzles.canAttempt;
    return this.review?.isPracticing ? this.review.canAttempt : this.reviewPly === null && this.controller.isHumanTurn;
  }

  private get inputColor(): PlayerColor {
    return this.puzzles?.playerColor ?? this.controller.humanColor;
  }

  private get inputPosition(): Chess {
    if (this.puzzleMidState) return this.puzzleMidState.chess;
    if (this.puzzles?.position) return this.puzzles.position;
    return this.review?.isPracticing ? this.viewedChess : this.controller.chess;
  }

  private handlePointerDown = (event: PointerEvent): void => {
    const cell = (event.target as HTMLElement).closest<HTMLElement>(".chess-bot-square");
    const square = cell?.dataset.square as Square | undefined;
    if (event.button === 2) {
      if (this.drag || !cell || !square || !this.boardEl.contains(cell)) return;
      event.preventDefault();
      this.annotationDrag = { from: square, pointerId: event.pointerId };
      this.doc.addEventListener("pointerup", this.handleAnnotationUp);
      this.doc.addEventListener("pointercancel", this.handleAnnotationCancel);
      return;
    }
    if (event.button !== 0 || this.drag) return;

    if (!cell || !square || !this.boardEl.contains(cell)) return;
    if (this.markedSquares.size > 0 || this.markedArrows.size > 0) {
      this.clearAnnotations();
      this.paintAnnotations();
    }
    this.keyboardSquare = square;
    if (this.reviewPly !== null && !this.puzzles?.isOpen && !this.review?.isPracticing) {
      event.preventDefault();
      this.stepHistory(1);
      return;
    }
    if (!this.canPlayOnBoard) return;

    event.preventDefault();
    this.drag = {
      from: square,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      moved: false,
      preview: null
    };
    this.doc.addEventListener("pointerup", this.handlePointerUp);
    this.doc.addEventListener("pointercancel", this.handlePointerCancel);
    const piece = this.inputPosition.get(square);
    if (!piece || piece.color !== this.inputColor) return;
    this.doc.addEventListener("pointermove", this.handlePointerMove);
    // Right-click aborts the drag wherever the cursor happens to be — while
    // dragging it is usually well outside the board, so listening on the board
    // alone would only cancel on the rare occasion it is still over a square.
    // Capture phase, so nothing downstream sees the click first.
    this.doc.addEventListener("pointerdown", this.handleDragAbort, true);
    this.doc.addEventListener("contextmenu", this.handleDragAbort, true);
  };

  /** Roving keyboard focus keeps the board to one Tab stop. Arrow keys move in
   *  screen order, so they remain intuitive when the board is flipped. */
  private handleBoardKeyDown = (event: KeyboardEvent): void => {
    const cell = (event.target as HTMLElement).closest<HTMLElement>(".chess-bot-square");
    if (!cell || !this.boardEl.contains(cell)) return;
    const cells = Array.from(this.boardEl.querySelectorAll<HTMLElement>(".chess-bot-square"));
    const index = cells.indexOf(cell);
    let next = index;
    if (event.key === "ArrowLeft" && index % 8 > 0) next--;
    else if (event.key === "ArrowRight" && index % 8 < 7) next++;
    else if (event.key === "ArrowUp" && index >= 8) next -= 8;
    else if (event.key === "ArrowDown" && index < 56) next += 8;
    else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      const square = cell.dataset.square as Square | undefined;
      if (square) void this.handleSquareClick(square, true);
      return;
    } else if (event.key === "Escape") {
      event.preventDefault();
      if (!this.puzzles?.isOpen && !this.review?.isPracticing) {
        this.reviewPly = null;
        this.variation = [];
      }
      this.selected = null;
      this.legalTargets.clear();
      this.clearAnnotations();
      this.render();
      return;
    } else return;

    event.preventDefault();
    const destination = cells[next];
    this.keyboardSquare = destination.dataset.square as Square;
    cell.tabIndex = -1;
    destination.tabIndex = 0;
    destination.focus({ preventScroll: true });
  };

  /** Once the result is on the board, Enter deals the next game. Keep native
   *  button/input activation intact when focus is on an actual control. */
  private handleViewKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== "Enter" || this.puzzles?.isOpen || this.reviewPly !== null || this.review?.isOpen || !this.controller.isGameOver) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest("button, input, select, textarea")) return;
    event.preventDefault();
    event.stopPropagation();
    void this.startNewGame();
  };

  /** Puts a dragged piece back and clears the move hints, without moving.
   *  Checked by event type rather than `instanceof PointerEvent`: in a popped
   *  out window that class comes from the other window and never matches. */
  private handleDragAbort = (event: Event): void => {
    if (event.type === "pointerdown" && (event as PointerEvent).button !== 2) return;
    event.preventDefault();
    event.stopPropagation();
    this.cancelDrag();
  };

  private cancelDrag(): void {
    this.finishDrag();
    this.selected = null;
    this.legalTargets.clear();
    this.render();
  }

  private handlePointerMove = (event: PointerEvent): void => {
    const drag = this.drag;
    if (!drag || event.pointerId !== drag.pointerId) return;

    if (!drag.moved && Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < 4) return;

    if (!drag.moved) {
      drag.moved = true;
      // A tap toggles the selection on release. Only a drag picks the piece
      // up early, once the pointer has actually travelled.
      this.selected = drag.from;
      this.legalTargets = new Set(legalMovesFrom(this.inputPosition, drag.from).map(m => m.to));
      this.render();
      drag.preview = this.createDragPreview(drag.from);
      this.boardEl.addClass("dragging");
      this.boardEl.querySelector<HTMLElement>(`[data-square="${drag.from}"]`)?.addClass("drag-source");
    }

    drag.preview?.setCssStyles({ left: `${event.clientX}px`, top: `${event.clientY}px` });
  };

  private handlePointerUp = (event: PointerEvent): void => {
    const drag = this.drag;
    if (!drag || event.pointerId !== drag.pointerId) return;
    const target = drag.moved ? this.squareUnderPointer(event.clientX, event.clientY) : drag.from;
    this.finishDrag();

    if (drag.moved && (!target || !this.legalTargets.has(target))) {
      // Keep the source selected after a missed drop so the player can aim again.
      this.render();
      if (target && target !== drag.from) {
        this.flashIllegal(target);
        this.explainIllegalMove(drag.from, target);
      }
      return;
    }
    if (target) void this.handleSquareClick(target, !drag.moved);
  };

  private handlePointerCancel = (event: PointerEvent): void => {
    if (event.pointerId !== this.drag?.pointerId) return;
    this.finishDrag();
    this.render();
  };

  private createDragPreview(square: Square): HTMLElement | null {
    const piece = this.inputPosition.get(square);
    const source = this.boardEl.querySelector<HTMLElement>(`[data-square="${square}"]`);
    if (!piece || !source) return null;

    // Plain createElement, for the reason spelled out in pieces.ts: Obsidian's
    // createSpan on a *document* tries to append the span to the document
    // itself and throws.
    const preview = this.doc.createElement("span");
    preview.className = "chess-bot-drag-preview";
    const size = source.getBoundingClientRect().width * 0.88;
    preview.setCssStyles({ width: `${size}px`, height: `${size}px` });
    preview.appendChild(createPieceImage(piece.type, piece.color, this.doc));
    this.doc.body.appendChild(preview);
    return preview;
  }

  private squareUnderPointer(x: number, y: number): Square | null {
    const cell = (this.doc.elementFromPoint(x, y) as HTMLElement | null)
      ?.closest<HTMLElement>(".chess-bot-square");
    if (!cell || !this.boardEl.contains(cell)) return null;
    return (cell.dataset.square as Square | undefined) ?? null;
  }

  private handleAnnotationUp = (event: PointerEvent): void => {
    const gesture = this.annotationDrag;
    if (!gesture || event.pointerId !== gesture.pointerId) return;
    const to = this.squareUnderPointer(event.clientX, event.clientY);
    this.finishAnnotationDrag();
    if (!to) return;
    if (to === gesture.from) {
      if (this.markedSquares.has(to)) this.markedSquares.delete(to);
      else this.markedSquares.add(to);
    } else {
      const key = `${gesture.from}-${to}`;
      if (this.markedArrows.has(key)) this.markedArrows.delete(key);
      else this.markedArrows.set(key, { from: gesture.from, to });
    }
    this.paintAnnotations();
  };

  private handleAnnotationCancel = (event: PointerEvent): void => {
    if (event.pointerId !== this.annotationDrag?.pointerId) return;
    this.finishAnnotationDrag();
  };

  private finishAnnotationDrag(): void {
    if (!this.annotationDrag) return;
    this.doc.removeEventListener("pointerup", this.handleAnnotationUp);
    this.doc.removeEventListener("pointercancel", this.handleAnnotationCancel);
    this.annotationDrag = null;
  }

  clearAnnotations(): void {
    this.markedSquares.clear();
    this.markedArrows.clear();
  }

  private paintAnnotations(): void {
    if (!this.boardEl?.querySelectorAll) return;
    for (const el of Array.from(this.boardEl.querySelectorAll<HTMLElement>(".chess-user-marked"))) {
      el.removeClass("chess-user-marked");
    }
    this.boardEl.querySelector(".chess-user-arrows")?.remove();
    for (const sq of this.markedSquares) {
      this.boardEl.querySelector<HTMLElement>(`[data-square="${sq}"]`)?.addClass("chess-user-marked");
    }
    if (this.markedArrows.size === 0 || !this.boardEl.createSvg) return;
    const sample = this.boardEl.querySelector<HTMLElement>(".chess-bot-square");
    const cell = sample?.offsetWidth ?? 0;
    if (cell <= 0) return;
    const svg = this.boardEl.createSvg("svg", { cls: "chess-user-arrows" });
    svg.setAttribute("viewBox", `0 0 ${this.boardEl.clientWidth} ${this.boardEl.clientHeight}`);
    svg.setAttribute("preserveAspectRatio", "none");
    const centre = (el: HTMLElement) => ({
      x: el.offsetLeft + el.offsetWidth / 2,
      y: el.offsetTop + el.offsetHeight / 2
    });
    for (const { from, to } of this.markedArrows.values()) {
      const fromEl = this.boardEl.querySelector<HTMLElement>(`[data-square="${from}"]`);
      const toEl = this.boardEl.querySelector<HTMLElement>(`[data-square="${to}"]`);
      if (!fromEl || !toEl) continue;
      const start = centre(fromEl);
      const end = centre(toEl);
      const length = Math.hypot(end.x - start.x, end.y - start.y);
      if (length === 0) continue;
      const ux = (end.x - start.x) / length;
      const uy = (end.y - start.y) / length;
      const tipX = end.x - ux * cell * 0.22;
      const tipY = end.y - uy * cell * 0.22;
      const head = cell * 0.27;
      const halfHead = cell * 0.16;
      const baseX = tipX - ux * head;
      const baseY = tipY - uy * head;
      svg.createSvg("line", {
        attr: {
          x1: start.x, y1: start.y, x2: baseX, y2: baseY,
          "stroke-width": cell * 0.11, "stroke-linecap": "round"
        }
      });
      svg.createSvg("polygon", {
        attr: {
          points: [
            `${tipX},${tipY}`,
            `${baseX - uy * halfHead},${baseY + ux * halfHead}`,
            `${baseX + uy * halfHead},${baseY - ux * halfHead}`
          ].join(" ")
        }
      });
    }
  }

  private finishDrag(): void {
    this.doc.removeEventListener("pointermove", this.handlePointerMove);
    this.doc.removeEventListener("pointerup", this.handlePointerUp);
    this.doc.removeEventListener("pointercancel", this.handlePointerCancel);
    this.doc.removeEventListener("pointerdown", this.handleDragAbort, true);
    this.doc.removeEventListener("contextmenu", this.handleDragAbort, true);
    this.drag?.preview?.remove();
    this.drag = null;
    this.boardEl?.removeClass("dragging");
    this.boardEl?.querySelector(".drag-source")?.removeClass("drag-source");
  }

  private async startNewGame(): Promise<void> {
    if (this.puzzles?.isOpen) return;
    if (this.newGamePromptOpen) return;
    if (!this.controller.isGameOver && this.controller.chess.history().length > 0) {
      this.newGamePromptOpen = true;
      let agreed: boolean;
      try {
        agreed = await confirm(
          this.app,
          t("newGameTitle"),
          t("newGameBody"),
          t("newGameConfirm")
        );
      } finally {
        this.newGamePromptOpen = false;
      }
      if (!agreed || this.puzzles?.isOpen) return;
    }
    if (this.hintTimer !== null) this.win.clearTimeout(this.hintTimer);
    this.hintTimer = null;
    this.transientHint = null;
    this.reviewPly = null;
    this.variation = [];
    const pref = this.plugin.settings.playerColor;
    const humanColor: PlayerColor = pref === "random" ? (Math.random() < 0.5 ? "w" : "b") : pref;
    this.selected = null;
    this.legalTargets.clear();
    this.clearAnnotations();
    this.controller.newGame(
      humanColor,
      this.plugin.timeControlMs,
      this.plugin.incrementMs,
      this.plugin.settings.difficulty
    );
    this.sounds.play("start");
    void this.plugin.persistGame();
    void this.maybeTriggerBot();
  }

  private async resignWithConfirmation(): Promise<void> {
    if (this.controller.isGameOver) return;
    const cost = this.plugin.settings.adaptiveDifficulty ? t("resignCost") : "";
    const agreed = await confirm(
      this.app,
      t("resignTitle"),
      t("resignBody", { cost }),
      t("resignConfirm")
    );
    // The clock kept running while the box was open, so the game can have
    // ended underneath it.
    if (!agreed || this.puzzles?.isOpen || !this.controller.resign()) return;
    this.sounds.play("loss");
    void this.plugin.persistGame();
  }

  private async maybeTriggerBot(): Promise<void> {
    const c = this.controller;
    if (this.puzzles?.isOpen || c.isGameOver || c.thinking || c.chess.turn() === c.humanColor) return;
    const humanMove = c.lastMove?.color === c.humanColor ? c.lastMove : null;
    const { replyDelaySeconds: delay, coachEnabled } = this.plugin.settings;
    let ready = this.clickMotion;
    let retryGrade: Promise<MoveQuality | undefined> | undefined;
    if (humanMove && this.analysis && (coachEnabled || delay !== 0)) {
      const history = c.chess.history().slice(0, -1);
      const grade = this.analysis.analyzeMove(humanMove, history);
      if (delay !== 0) ready = Promise.all([ready, grade.catch(() => {})]).then(() => {});
      if (coachEnabled) {
        retryGrade = grade.then(result => result.quality, async error => {
          // Browsing history or closing one of two panes can cancel its visual
          // analysis. The shared game still needs the live move's grade.
          if (error?.name !== "AbortError" || !c.thinking || c.lastMove !== humanMove ||
              !this.plugin.settings.coachEnabled) return undefined;
          const client = new AnalysisClient();
          try {
            const result = await client.analyze({ fen: humanMove.before, startFen: c.chess.getHeaders().FEN,
              playedSan: humanMove.san, sanHistory: history });
            return result.quality;
          } finally {
            client.dispose();
          }
        });
      }
    }
    const readTime = humanMove && delay !== 0 ? (delay === "manual" ? delay : delay * 1000) : undefined;
    const move = await c.requestBotMove(ready, readTime, retryGrade);
    if (move) {
      if (!this.puzzles?.isOpen) this.playMoveSound(move);
      void this.plugin.persistGame();
    }
  }

  private async handleSquareClick(square: Square, animate = false): Promise<void> {
    if (!this.canPlayOnBoard) return;
    const chess = this.inputPosition;
    const piece = chess.get(square);

    if (this.selected && this.legalTargets.has(square)) {
      const from = this.selected;
      const candidates = legalMovesFrom(chess, from);
      const target = candidates.find(m => m.to === square);
      const puzzle = this.puzzles?.isOpen ? this.puzzles : null;
      const drill = !puzzle && this.review?.isPracticing ? this.review : null;
      let promotion: PieceSymbol | undefined;
      if (target?.promotion) {
        const fen = chess.fen();
        const ply = this.reviewPly;
        promotion = await this.pickPromotion();
        if (this.selected !== from || !this.canPlayOnBoard || this.reviewPly !== ply ||
            !!this.puzzles?.isOpen !== !!puzzle || (!puzzle && !!this.review?.isPracticing !== !!drill) ||
            (puzzle && this.inputPosition !== chess) || this.inputPosition.fen() !== fen) return;
        if (!promotion) {
          this.selected = null;
          this.legalTargets.clear();
          this.render();
          return;
        }
      }

      this.selected = null;
      this.legalTargets.clear();
      if (puzzle || drill) {
        const attempt = candidates.find(m => m.to === square && m.promotion === promotion);
        if (attempt && puzzle) {
          this.puzzleMoveSource = animate ? "click" : "drag";
          try {
            puzzle.tryMove(attempt);
          } finally {
            this.puzzleMoveSource = null;
          }
        } else if (attempt && drill) {
          drill.tryPracticeMove(attempt);
          const solved = !drill.canAttempt && this.variation[0] === attempt.san;
          if (solved) {
            this.sounds.playMove(attempt, new Chess(attempt.after).isCheck(), "win");
            if (animate) void animateMove(this.boardEl, attempt);
          } else {
            this.sounds.play("undo");
          }
        }
        return;
      }
      const move = this.controller.applyHumanMove(from, square, promotion, animate);
      if (move) {
        this.playMoveSound(move);
        void this.plugin.persistGame();
        void this.maybeTriggerBot();
      } else {
        this.render();
      }
      return;
    }

    // Clicking the piece that is already picked up puts it back down.
    if (square === this.selected) {
      this.selected = null;
      this.legalTargets.clear();
      this.render();
      return;
    }

    if (piece && piece.color === this.inputColor) {
      const moves = legalMovesFrom(chess, square);
      this.selected = square;
      this.legalTargets = new Set(moves.map(m => m.to));
      this.render();
      // A piece with nowhere to go looks exactly like one the click missed.
      if (moves.length === 0) {
        this.flashIllegal(square, this.checkedKingSquare(square));
        this.showHint(t(chess.isCheck() ? "hintNoDefence" : "hintNoMoves"));
      }
      return;
    }

    // An empty square or one of the bot's, with a piece already in hand: the
    // move was aimed somewhere it cannot go. The piece stays picked up so the
    // next click can aim again — the same thing a dropped drag does.
    if (this.selected) {
      this.flashIllegal(square);
      this.explainIllegalMove(this.selected, square);
      return;
    }

    this.selected = null;
    this.legalTargets.clear();
    this.render();
  }

  private playMoveSound(move: Move): void {
    const { chess, humanColor } = this.controller;
    let outcome: "win" | "loss" | "draw" | null = null;
    if (chess.isCheckmate()) outcome = chess.turn() === humanColor ? "loss" : "win";
    else if (chess.isGameOver()) outcome = "draw";
    this.sounds.playMove(move, chess.isCheck(), outcome);
  }

  private defaultKeyboardSquare(): Square {
    return this.flipped ? "h1" : "a8";
  }

  private squareLabel(
    square: Square,
    piece: { type: PieceSymbol; color: "w" | "b" } | undefined,
    hinted: boolean
  ): string {
    const parts: string[] = [square];
    if (piece) {
      const name = t(`piece${piece.type.toUpperCase()}` as I18nKey);
      parts.push(`${t(piece.color === "w" ? "colorWhite" : "colorBlack")}, ${name}`);
    } else parts.push(t("squareEmpty"));
    if (square === this.selected) parts.push(t("squareSelected"));
    else if (this.legalTargets.has(square)) parts.push(t(piece ? "squareCapture" : "squareMove"));
    if (hinted) parts.push(t("practiceHintPiece"));
    return parts.join(", ");
  }

  private explainIllegalMove(from: Square | null, to: Square): void {
    if (!from) return;
    this.showHint(illegalMoveReason(this.inputPosition, from, to));
  }

  private showHint(text: string): void {
    this.transientHint = text;
    this.statusEl.setText(text);
    if (this.hintTimer !== null) this.win.clearTimeout(this.hintTimer);
    this.hintTimer = this.win.setTimeout(() => {
      this.hintTimer = null;
      this.transientHint = null;
      this.updateStatus(this.controller.historyLength);
    }, 1800);
  }

  /** A small overlay with the four promotion choices; resolves to undefined if dismissed. */
  private pickPromotion(): Promise<PieceSymbol | undefined> {
    return new Promise(resolve => {
      const color = this.inputColor;
      const overlay = this.doc.body.createDiv({ cls: "chess-bot-promo-overlay" });
      const box = overlay.createDiv({ cls: "chess-bot-promo-choices" });
      const options: PieceSymbol[] = ["q", "r", "b", "n"];
      let settled = false;
      const finish = (result: PieceSymbol | undefined) => {
        if (settled) return;
        settled = true;
        this.doc.removeEventListener("keydown", onKey);
        overlay.remove();
        if (this.finishPromotion === finish) this.finishPromotion = null;
        resolve(result);
      };
      const onKey = (e: Event) => {
        if ((e as KeyboardEvent).key === "Escape") finish(undefined);
      };
      this.finishPromotion = finish;
      for (const type of options) {
        const btn = box.createEl("button");
        setTooltip(btn, this.promotionLabel(type));
        btn.appendChild(createPieceImage(type, color, this.doc));
        btn.addEventListener("click", () => finish(type));
      }
      overlay.addEventListener("click", (e) => {
        if (e.target === overlay) finish(undefined);
      });
      this.doc.addEventListener("keydown", onKey);
    });
  }

  private promotionLabel(type: PieceSymbol): string {
    return t("promoteTo", { piece: t(`promo${type.toUpperCase()}` as I18nKey) });
  }

  private updateStatus(total: number): void {
    if (this.puzzles?.isOpen) {
      const turn = t(this.inputColor === "w" ? "practiceWhite" : "practiceBlack");
      this.boardEl.setAttribute("aria-label", `${t("puzzleBoard")} · ${this.puzzles.canAttempt ? turn : t("puzzleFinished")}`);
      // The puzzle panel already describes the turn. Keep this live region for
      // feedback from board input, such as a blocked path or a king left in check.
      this.statusEl.setText(this.transientHint ?? "");
      this.statusEl.removeClass("hidden");
      this.statusDotEl.className = "chess-bot-status-dot review";
      this.topbarEl.removeClass("finished");
      this.retryBtn.addClass("hidden");
      this.showReplyBtn.addClass("hidden");
      this.coachDecisionBtn.addClass("hidden");
      return;
    }
    const { humanColor, thinking, resigned } = this.controller;
    const practice = this.review?.isPracticing;
    this.boardEl.setAttribute("aria-label", practice ? t("practiceBoard") : this.reviewPly === null
      ? t("ariaBoard")
      : t("ariaReview", { ply: this.reviewPly, total }));
    let status: string;
    if (this.variation.length) status = t("reviewVariation", { moves: this.variation.join(" ") });
    else if (practice && this.review?.canAttempt) status = t(humanColor === "w" ? "practiceWhite" : "practiceBlack");
    else if (practice) status = t("practiceBoard");
    else if (this.reviewPly !== null) status = t("statusReview", { ply: this.reviewPly, total });
    else status = this.currentStatusText(this.controller.chess, humanColor, thinking, resigned);
    this.statusEl.setText(this.transientHint ?? status);
    const outcome = this.controller.outcome;
    const deciding = this.reviewPly === null && !!this.controller.pendingCoachRetry;
    const tone = practice || this.reviewPly !== null || deciding
      ? "review"
      : this.controller.engineError
        ? "alert"
        : outcome
          ? `result-${outcome}`
          : this.controller.chess.isCheck() && this.controller.isHumanTurn
            ? "alert"
            : this.controller.isHumanTurn ? "ready" : "bot";
    this.statusDotEl.className = `chess-bot-status-dot ${tone}`;
    this.topbarEl.toggleClass("finished", outcome !== null);
    this.retryBtn.toggleClass("hidden", deciding || this.reviewPly !== null || !this.controller.engineError);
    const waiting = this.reviewPly === null && this.controller.pendingBotPresentation;
    // Keep the status row in place while the person reads a move. The
    // advance button occupies the same grid cell as the turn indicator.
    this.showReplyBtn.toggleClass("hidden", !waiting);
    this.coachDecisionBtn.toggleClass("hidden", !deciding);
    this.statusEl.toggleClass("hidden", waiting || deciding);
  }

  private selectGamePosition(total: number): void {
    if (this.review?.isPracticing && (!this.controller.isGameOver ||
        (this.reviewGame && this.reviewGame !== this.controller.chess))) {
      this.reviewPly = null;
      this.variation = [];
      this.selected = null;
      this.legalTargets.clear();
      this.finishPromotion?.(undefined);
      this.finishDrag();
      this.review.sync(this.controller.chess, this.controller.humanColor, this.controller.isGameOver, null);
    }
    if (this.reviewPly !== null && (this.reviewPly >= total || this.reviewGame !== this.controller.chess ||
        (this.variation.length && !this.controller.isGameOver))) {
      this.reviewPly = null;
      this.variation = [];
    }
    if (this.reviewPly === null) {
      this.viewedChess = this.controller.chess;
      this.viewedLastMove = this.controller.lastMove;
    } else {
      const viewed = this.controller.positionAtPly(this.reviewPly);
      this.viewedChess = viewed.chess;
      this.viewedLastMove = viewed.lastMove;
      for (const san of this.variation) this.viewedLastMove = this.viewedChess.move(san);
    }
  }

  private render(): InterruptedMotion | undefined {
    const interrupted = stopMoveAnimation(this.boardEl);
    this.clickMotion = undefined;
    const puzzle = this.puzzles?.isOpen ? this.puzzles : null;
    const total = puzzle ? 0 : this.controller.historyLength;
    if (puzzle) {
      if (this.puzzleMidState) {
        this.viewedChess = this.puzzleMidState.chess;
        this.viewedLastMove = this.puzzleMidState.lastMove;
      } else {
        this.viewedLastMove = puzzle.lastMove;
        if (!puzzle.position) {
          this.boardEl.empty();
          this.updateStatus(total);
          return interrupted;
        }
        this.viewedChess = puzzle.position;
      }
    } else this.selectGamePosition(total);
    const chess = this.viewedChess;
    this.boardEl.toggleClass("reviewing", !puzzle && this.reviewPly !== null);
    const restoreFocus = this.boardEl?.contains(this.doc.activeElement) ?? false;
    this.updateStatus(total);
    if (!puzzle) {
      this.syncToolbar();
      this.updateGameInfo();
    }

    this.boardEl.empty();
    const last = this.viewedLastMove;
    const canPlay = this.canPlayOnBoard;
    const hint = puzzle ? puzzle.hintSquare : this.review?.practiceHint;
    const kingInCheck = chess.isCheck() ? findKing(chess, chess.turn()) : null;

    for (let r = 0; r < 8; r++) {
      for (let f = 0; f < 8; f++) {
        const rank = this.flipped ? 7 - r : r;
        const file = this.flipped ? 7 - f : f;
        const square = squareAt(file, rank);

        const cellEl = this.boardEl.createDiv({ cls: "chess-bot-square" });
        cellEl.dataset.square = square;
        cellEl.setAttribute("role", "gridcell");
        cellEl.setAttribute("aria-rowindex", String(r + 1));
        cellEl.setAttribute("aria-colindex", String(f + 1));
        cellEl.setAttribute("aria-selected", square === this.selected ? "true" : "false");
        cellEl.setAttribute("aria-disabled", String(!canPlay));
        cellEl.tabIndex = square === (this.keyboardSquare ?? this.defaultKeyboardSquare()) ? 0 : -1;
        cellEl.addClass(isLightSquare(file, rank) ? "light" : "dark");
        if (square === this.selected) cellEl.addClass("selected");
        if (square === hint) cellEl.addClass("chess-practice-piece");
        if (last && (square === last.from || square === last.to)) cellEl.addClass("last-move");
        if (square === kingInCheck) cellEl.addClass("in-check");

        const piece = chess.get(square);
        cellEl.setAttribute("aria-label", this.squareLabel(square, piece, square === hint));
        if (this.legalTargets.has(square)) {
          cellEl.addClass(piece ? "legal-capture" : "legal-target");
        }
        if (piece) {
          const figure = cellEl.createSpan({ cls: "chess-bot-piece" });
          figure.appendChild(createPieceImage(piece.type, piece.color, this.doc));
        }
      }
    }

    this.drawBotMoveArrow();
    this.paintAnnotations();
    if (!puzzle) {
      this.syncLearning();
      this.coach?.paint();
    }
    if (restoreFocus) {
      const square = this.keyboardSquare ?? this.defaultKeyboardSquare();
      const cell = this.boardEl.querySelector<HTMLElement>(`[data-square="${square}"]`);
      this.win.setTimeout(() => {
        if (!cell || !this.boardEl.contains(cell) || (this.doc.activeElement !== this.doc.body &&
            !this.boardEl.contains(this.doc.activeElement))) return;
        cell.focus({ preventScroll: true });
      }, 0);
    }
    return interrupted;
  }

  /**
   * The bot's last move, drawn as an arrow across the board. Two squares tinted
   * the same colour do not say which of them the piece came from, and on a full
   * board the pair is easy to miss entirely. Only the bot's move gets one: the
   * person already knows what they just played.
   *
   * Use the rendered square centres so the arrow follows the board as its
   * pane resizes.
   */
  private drawBotMoveArrow(): void {
    // Reachable from the settings tab, which can hold a view that has not been
    // opened yet and so has no board to draw on.
    if (!this.boardEl) return;
    this.boardEl.querySelector(".chess-bot-move-arrow")?.remove();
    if (!this.plugin.settings.showMoveArrow) return;

    const move = this.viewedLastMove;
    if (!move || move.color === this.inputColor) return;

    const fromEl = this.boardEl.querySelector<HTMLElement>(`[data-square="${move.from}"]`);
    const toEl = this.boardEl.querySelector<HTMLElement>(`[data-square="${move.to}"]`);
    if (!fromEl || !toEl) return;

    const cell = fromEl.offsetWidth;
    // A pane with no layout yet measures zero; the render after it has a size
    // draws the arrow.
    if (cell <= 0) return;

    const centre = (el: HTMLElement) => ({
      x: el.offsetLeft + el.offsetWidth / 2,
      y: el.offsetTop + el.offsetHeight / 2
    });
    const start = centre(fromEl);
    const end = centre(toEl);
    const length = Math.hypot(end.x - start.x, end.y - start.y);
    if (length === 0) return;
    const ux = (end.x - start.x) / length;
    const uy = (end.y - start.y) / length;

    // The tip stops short of the far edge, so the piece it lands on stays visible.
    const tipX = end.x - ux * cell * 0.28;
    const tipY = end.y - uy * cell * 0.28;
    const head = cell * 0.27;
    const halfHead = cell * 0.16;
    const baseX = tipX - ux * head;
    const baseY = tipY - uy * head;

    const svg = this.boardEl.createSvg("svg", { cls: "chess-bot-move-arrow" });
    svg.setAttribute("viewBox", `0 0 ${this.boardEl.clientWidth} ${this.boardEl.clientHeight}`);
    svg.setAttribute("preserveAspectRatio", "none");
    svg.createSvg("line", {
      attr: {
        x1: start.x, y1: start.y, x2: baseX, y2: baseY,
        "stroke-width": cell * 0.1, "stroke-linecap": "round"
      }
    });
    svg.createSvg("polygon", {
      attr: {
        points: [
          `${tipX},${tipY}`,
          `${baseX - uy * halfHead},${baseY + ux * halfHead}`,
          `${baseX + uy * halfHead},${baseY - ux * halfHead}`
        ].join(" ")
      }
    });
  }

  /**
   * Answers a move that cannot be played. Without it a click that misses is
   * indistinguishable from one the board ignored, and a piece that is pinned or
   * stuck behind a check looks simply broken — so the king is flashed too, since
   * that is where the reason usually is.
   */
  private flashIllegal(...squares: (Square | null)[]): void {
    for (const square of squares) {
      if (!square) continue;
      const cell = this.boardEl.querySelector<HTMLElement>(`[data-square="${square}"]`);
      if (!cell) continue;
      // Re-adding a class that is already there does not restart its animation,
      // so clicking the same square twice would flash only the first time.
      cell.removeClass("illegal");
      void cell.offsetWidth;
      cell.addClass("illegal");
      this.win.setTimeout(() => cell.removeClass("illegal"), ILLEGAL_FLASH_MS);
    }
  }

  /** The king, when it is in check and is not the piece being complained about. */
  private checkedKingSquare(clicked: Square): Square | null {
    const chess = this.inputPosition;
    if (!chess.isCheck()) return null;
    const king = findKing(chess, this.inputColor);
    return king === clicked ? null : king;
  }

  private currentStatusText(
    chess: GameController["chess"], humanColor: PlayerColor, thinking: boolean, resigned: boolean
  ): string {
    if (this.controller.engineError) return t("stEngineError");
    if (this.controller.timedOut) return t("resTimeout");
    if (resigned) return t("resResign");
    if (chess.isCheckmate()) return t(chess.turn() === humanColor ? "resMateLoss" : "resMateWin");
    if (chess.isStalemate()) return t("resStalemate");
    if (chess.isThreefoldRepetition()) return t("resRepetition");
    if (chess.isInsufficientMaterial()) return t("resInsufficient");
    if (chess.isDrawByFiftyMoves()) return t("resFiftyMoves");
    if (chess.isDraw()) return t("resDraw");
    return statusText(chess, humanColor, thinking, resigned);
  }

  private updateClock(): void {
    const clockEnabled = this.controller.clockEnabled;
    const show = !this.puzzles?.isOpen && clockEnabled && this.reviewPly === null;
    this.clockEl.toggleClass("hidden", !show);
    if (!show) return;

    const remaining = this.controller.remainingHumanTimeMs;
    const totalSeconds = Math.max(0, Math.ceil(remaining / 1000));
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = String(totalSeconds % 60).padStart(2, "0");
    const increment = this.controller.incrementMs / 1000;
    this.clockValueEl.setText(`${minutes}:${seconds}`);
    this.clockEl.toggleClass("low", remaining > 0 && remaining <= 60_000);

    // A clock that visibly sits still needs to say why, or it reads as broken.
    const started = this.controller.clockStarted;
    const bonus = increment > 0 ? t("clockBonus", { seconds: increment }) : "";
    this.clockEl.toggleClass("waiting", !started);
    setTooltip(this.clockEl, t(started ? "tipClock" : "tipClockWaiting", { bonus }));

    if (remaining <= 0 && this.controller.expireHumanClock()) {
      this.sounds.play("loss");
      void this.plugin.persistGame();
    }
  }

  private updateGameInfo(): void {
    this.updateClock();

    const human = this.controller.humanColor;
    const opponent = human === "w" ? "b" : "w";
    const { points, counts } = this.materialBreakdown(this.viewedChess);
    const humanPoints = points[human];
    const botPoints = points[opponent];
    const balance = humanPoints - botPoints;
    const material = balance > 0 ? `+${balance}` : String(balance).replace("-", "−");
    this.scoreValueEl.setText(balance === 0 ? t("scoreEven") : material);
    setTooltip(this.scoreEl, t("tipMaterial", { human: humanPoints, bot: botPoints }));
    this.scoreEl.toggleClass("advantage", balance > 0);
    this.scoreEl.toggleClass("disadvantage", balance < 0);

    if (this.scorePiecesEl) {
      const leader: PlayerColor = balance >= 0 ? human : opponent;
      const other: PlayerColor = leader === "w" ? "b" : "w";
      const order: PieceSymbol[] = ["q", "r", "b", "n", "p"];
      const surplus: PieceSymbol[] = [];
      for (const type of order) {
        const diff = counts[leader][type] - counts[other][type];
        for (let i = 0; i < diff && surplus.length < 7; i++) surplus.push(type);
      }
      const key = surplus.length ? `${leader}:${surplus.join("")}` : "";
      if (key !== this.lastScorePiecesKey) {
        this.lastScorePiecesKey = key;
        this.scorePiecesEl.empty();
        for (const type of surplus) {
          this.scorePiecesEl.appendChild(createPieceImage(type, leader, this.doc));
        }
      }
    }
  }

  /**
   * Material each side still has, read straight off the position.
   *
   * This used to add up captures from the verbose game history instead, which
   * costs 6 ms once a game passes 120 plies (reading the board costs ~1 µs) and
   * quietly ignored promotions: a bot that queened a pawn left the balance
   * showing whatever it was before, so the pill said "even" in a lost position.
   */
  private materialBreakdown(chess: Chess): {
    points: Record<"w" | "b", number>;
    counts: Record<"w" | "b", Record<PieceSymbol, number>>;
  } {
    const values: Record<PieceSymbol, number> = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
    const points: Record<"w" | "b", number> = { w: 0, b: 0 };
    const counts: Record<"w" | "b", Record<PieceSymbol, number>> = {
      w: { p: 0, n: 0, b: 0, r: 0, q: 0, k: 0 },
      b: { p: 0, n: 0, b: 0, r: 0, q: 0, k: 0 }
    };
    for (const row of chess.board()) {
      for (const cell of row) {
        if (cell) {
          points[cell.color] += values[cell.type];
          counts[cell.color][cell.type]++;
        }
      }
    }
    return { points, counts };
  }
}
