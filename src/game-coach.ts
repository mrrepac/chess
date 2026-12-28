import { Chess, type Move } from "chess.js";
import { moment } from "obsidian";
import { AnalysisClient } from "./analysis-client";
import type { PositionAnalysis } from "./engine-analysis";
import { describeAnalysis, qualityLabel } from "./analysis-explanation";
import { buildCoachSummary, type CoachBullet, type CoachSummary, type GameEndReason } from "./coach-summary";
import type { GameController } from "./game-controller";
import { t, type I18nKey } from "./i18n";
import { detectOpening } from "./opening-book";
import { botRating, formatRating, formatRatingDelta } from "./rating";
import type { CoachGameRecord } from "./types";

export interface CoachPostGameContext {
  peekAnalysis?: (move: Move, historyBefore: string[]) => Promise<PositionAnalysis> | undefined;
  rememberAnalysis?: (move: Move, historyBefore: string[], result: PositionAnalysis) => void;
  playerRating?: () => number | null;
  recentHistory?: () => readonly CoachGameRecord[];
  onRecordSummary?: (record: CoachGameRecord) => void;
  onSelectPly?: (ply: number) => void;
}

interface SummaryState {
  key: string;
  status: "running" | "failed" | "ready";
  done: number;
  total: number;
  summary: CoachSummary | null;
}

function clearElement(el: HTMLElement): void {
  const candidate = el as unknown as {
    empty?: () => void;
    replaceChildren?: () => void;
    children?: unknown[];
  };
  if (typeof candidate.empty === "function") candidate.empty();
  else if (typeof candidate.replaceChildren === "function") candidate.replaceChildren();
  else if (Array.isArray(candidate.children)) candidate.children.length = 0;
}

function detectEndReason(c: GameController): GameEndReason {
  if (c.timedOut) return "timeout";
  if (c.resigned) return "resign";
  if (c.chess.isCheckmate()) return "mate";
  if (c.chess.isStalemate()) return "stalemate";
  if (c.chess.isThreefoldRepetition()) return "repetition";
  if (c.chess.isInsufficientMaterial()) return "insufficient";
  if (c.chess.isDrawByFiftyMoves()) return "fifty";
  return "draw";
}

/** Reveal a property of the suggested legal move before revealing the move itself. */
function moveClueKey(position: Chess, move: Move): I18nKey {
  let key: I18nKey = "coachHintSource";
  if (move.san.endsWith("#")) key = "coachHintMate";
  else if (position.isCheck()) key = "coachHintEscape";
  else if (move.promotion) key = "coachHintPromotion";
  else if (move.isKingsideCastle() || move.isQueensideCastle()) key = "coachHintCastle";
  else if (move.captured) key = "coachHintCapture";
  else if (move.san.endsWith("+")) key = "coachHintCheck";
  else if ((move.piece === "n" || move.piece === "b") &&
      move.from[1] === (move.color === "w" ? "1" : "8") && move.from[1] !== move.to[1]) {
    key = "coachHintDevelop";
  }
  return key;
}

export class GameCoach {
  private client = new AnalysisClient();
  private generation = 0;
  private game: Chess | null = null;
  private last: Move | null = null;
  private lastHuman: Move | null = null;
  private suggestion: Move | null = null;
  private revealed = false;
  private failed: "hint" | "feedback" | null = null;
  private loadingHint = false;
  private enabled = false;
  private toggle: HTMLButtonElement;
  private message: HTMLElement;
  private action: HTMLButtonElement;
  private choices: HTMLElement;
  private summaryEl: HTMLElement;
  private summaryState: SummaryState | null = null;
  private summaryRenderKey = "";
  private manualSummaryKey = "";
  private activePly: number | null = null;
  private decision: GameController["pendingCoachRetry"] = null;
  private kept: Move | null = null;
  private retryPosition: { game: Chess; fen: string } | null = null;
  private assessment: PositionAnalysis | null = null;

  constructor(
    private host: HTMLElement,
    private board: HTMLElement,
    private controller: GameController,
    setEnabled: (enabled: boolean) => void,
    private analyzePlayed?: (move: Move, historyBefore: string[]) => Promise<PositionAnalysis>,
    private onRetried?: (move: Move) => void,
    private context?: CoachPostGameContext
  ) {
    host.addClass("chess-game-coach");
    const header = host.createDiv({ cls: "chess-coach-header" });
    header.createEl("strong", { text: t("coach") });
    this.toggle = header.createEl("button");
    this.toggle.addEventListener("click", () => setEnabled(!this.enabled));
    this.message = host.createDiv({ cls: "chess-coach-message", attr: { role: "status" } });
    this.action = host.createEl("button", { cls: "chess-coach-action" });
    this.action.addEventListener("click", () => {
      if (this.controller.isGameOver) {
        const key = this.finishedGameKey();
        if (key) {
          this.manualSummaryKey = key;
          void this.summarizeFinishedGame(key, true);
        }
        return;
      }
      if (this.failed === "feedback" && this.lastHuman) void this.feedback(this.lastHuman);
      else if (this.suggestion) this.reveal();
      else void this.ask();
    });
    this.choices = host.createDiv({ cls: "chess-coach-choices" });
    this.choices.hidden = true;
    this.choices.createEl("button", { cls: "chess-coach-try", text: t("coachTryAnother"), attr: { type: "button" } })
      .addEventListener("click", () => this.decide(true));
    this.choices.createEl("button", { cls: "chess-coach-keep", text: t("coachKeepMove"), attr: { type: "button" } })
      .addEventListener("click", () => this.decide(false));
    this.summaryEl = host.createDiv({ cls: "chess-coach-summary", attr: { role: "status" } });
    this.summaryEl.hidden = true;
  }

  sync(enabled: boolean, browsing: boolean, practicing = false, viewedPly: number | null = null): void {
    const c = this.controller;
    this.activePly = viewedPly;
    this.toggle.setText(t(enabled ? "coachOff" : "coachOn"));
    this.toggle.setAttribute("aria-pressed", String(enabled));

    if (c.isGameOver) {
      this.enabled = enabled;
      this.decision = null;
      this.retryPosition = null;
      this.choices.hidden = true;
      this.host.removeClass("chess-coach-visual-hint");
      if (this.suggestion || this.revealed) {
        this.suggestion = null;
        this.revealed = false;
        this.paint();
      }
      const key = this.finishedGameKey();
      if (practicing || !key) {
        this.host.hidden = true;
        return;
      }
      this.host.hidden = false;
      const shouldRun = enabled || this.manualSummaryKey === key;
      if (!shouldRun) {
        if (this.summaryState) this.clearSummary();
        this.summaryEl.hidden = true;
        this.message.hidden = false;
        this.message.setText(t("coachPostPrompt"));
        this.action.hidden = false;
        this.action.disabled = false;
        this.action.setText(t("coachSummarize"));
        return;
      }
      if (!this.summaryState || this.summaryState.key !== key) {
        void this.summarizeFinishedGame(key, false);
        return;
      }
      this.syncPostGameView();
      return;
    }

    if (this.summaryState) {
      this.clearSummary();
    }

    const previous = this.decision;
    this.decision = c.pendingCoachRetry;
    if (this.decision && this.decision !== previous) {
      this.retryPosition = { game: c.chess, fen: this.decision.move.before };
    }
    if (previous && !this.decision && c.lastMove === previous.move) this.kept = previous.move;
    if (!this.decision && this.retryPosition && (this.retryPosition.game !== c.chess || this.retryPosition.fen !== c.chess.fen())) {
      this.retryPosition = null;
    }
    this.host.hidden = browsing || practicing;
    const active = enabled && !this.host.hidden;
    this.message.hidden = !active;
    this.action.hidden = !active;
    this.choices.hidden = !active || !this.decision;
    this.summaryEl.hidden = true;
    if (!active) {
      if (this.game) this.reset();
      this.enabled = enabled;
      return;
    }

    this.enabled = enabled;
    if (!this.decision && this.retryPosition && (previous || this.game !== c.chess || this.last !== c.lastMove)) {
      // Undo emits synchronously to every pane. The preceding bot move in
      // history has no bearing on the player's new attempt.
      this.invalidate();
      this.lastHuman = null;
      this.game = c.chess;
      this.last = c.lastMove;
      this.message.setText(t("coachRetryReady"));
    } else if (this.game !== c.chess || this.last !== c.lastMove) {
      const priorHuman = this.game === c.chess ? this.lastHuman : null;
      this.game = c.chess;
      this.last = c.lastMove;
      if (!this.last) this.lastHuman = null;
      else if (this.last.color === c.humanColor) this.lastHuman = this.last;
      else if (priorHuman?.after !== this.last.before) {
        const moves = c.chess.history({ verbose: true });
        this.lastHuman = moves[moves.length - 2] ?? null;
      }
      // A bot reply changes the hint position, but feedback on the human's
      // preceding move is still valid (even if the search hasn't finished).
      if (!this.lastHuman || this.lastHuman !== priorHuman) {
        this.invalidate();
        if (this.lastHuman) void this.feedback(this.lastHuman);
        else this.message.setText(t(c.isHumanTurn ? "coachReady" : "coachWait"));
      }
      if (!this.lastHuman && c.isHumanTurn) this.message.setText(t("coachReady"));
      else if (this.lastHuman && this.assessment?.quality && this.last?.color !== c.humanColor) {
        this.showGrade(this.lastHuman, this.assessment.quality, this.assessment);
      }
    }
    if (this.decision && this.decision !== previous) {
      this.showGrade(this.decision.move, this.decision.quality, this.assessment);
    } else if (previous && this.kept === previous.move && this.assessment?.quality) {
      this.showGrade(previous.move, this.assessment.quality, this.assessment);
    }
    this.updateAction();
  }

  private finishedGameKey(): string {
    const c = this.controller;
    if (!c.isGameOver || !c.outcome || c.historyLength === 0) return "";
    return `${c.chess.fen()}|${c.historyLength}|${c.humanColor}|${c.outcome}|${c.gameDifficulty}`;
  }

  private clearSummary(): void {
    this.generation++;
    this.client.cancel();
    this.summaryState = null;
    this.summaryRenderKey = "";
    this.manualSummaryKey = "";
    clearElement(this.summaryEl);
    this.summaryEl.hidden = true;
  }

  private async analyzeHumanMoveForSummary(
    move: Move,
    historyBefore: string[],
    startFen: string | undefined
  ): Promise<PositionAnalysis> {
    const cached = this.context?.peekAnalysis?.(move, historyBefore);
    if (cached) {
      try {
        const res = await cached;
        if (res?.quality) return res;
      } catch {
        // Fall through to dedicated coach worker if the live pane request was aborted.
      }
    }
    if (!this.context && this.analyzePlayed) {
      return this.analyzePlayed(move, historyBefore);
    }
    const result = await this.client.analyze({
      fen: move.before,
      startFen,
      playedSan: move.san,
      sanHistory: historyBefore
    });
    if (result.quality && result.played && result.best.san.length) {
      this.context?.rememberAnalysis?.(move, historyBefore, result);
    }
    return result;
  }

  private async summarizeFinishedGame(key: string, forceRestart: boolean): Promise<void> {
    if (!forceRestart && this.summaryState?.key === key && this.summaryState.status !== "failed") {
      this.syncPostGameView();
      return;
    }
    const c = this.controller;
    const outcome = c.outcome;
    if (!outcome) return;

    const generation = ++this.generation;
    this.client.cancel();
    const moves = c.chess.history({ verbose: true });
    const sanHistory = moves.map(m => m.san);
    const startFen = c.chess.getHeaders().FEN;
    const humanColor = c.humanColor;
    const humanIndices: number[] = [];
    for (let i = 0; i < moves.length; i++) {
      if (moves[i].color === humanColor) humanIndices.push(i);
    }

    this.summaryState = {
      key,
      status: "running",
      done: 0,
      total: humanIndices.length,
      summary: null
    };
    this.summaryRenderKey = "";
    this.syncPostGameView();

    const analyses = new Array<PositionAnalysis>(moves.length);
    try {
      for (const idx of humanIndices) {
        const result = await this.analyzeHumanMoveForSummary(moves[idx], sanHistory.slice(0, idx), startFen);
        if (generation !== this.generation || this.summaryState?.key !== key) return;
        analyses[idx] = result;
        this.summaryState.done++;
        this.syncPostGameView();
      }
    } catch {
      if (generation !== this.generation || this.summaryState?.key !== key) return;
      this.summaryState.status = "failed";
      this.syncPostGameView();
      return;
    }

    if (generation !== this.generation || this.summaryState?.key !== key) return;
    const locale = moment.locale() === "ru" ? "ru" : "en";
    const openingName = detectOpening(c.chess, locale);
    const summary = buildCoachSummary({
      moves,
      analyses,
      humanColor,
      outcome,
      endReason: detectEndReason(c),
      botLevel: c.gameDifficulty,
      openingName,
      recentHistory: this.context?.recentHistory?.() ?? [],
      finalFen: c.chess.fen(),
      locale
    });
    this.summaryState.status = "ready";
    this.summaryState.summary = summary;
    if (summary.record) {
      this.context?.onRecordSummary?.(summary.record);
    }
    this.syncPostGameView();
  }

  private syncPostGameView(): void {
    const state = this.summaryState;
    if (!state) return;
    this.choices.hidden = true;
    if (state.status === "running") {
      this.summaryEl.hidden = true;
      this.action.hidden = true;
      this.message.hidden = false;
      this.message.setText(t("coachSummarizing", { done: state.done, total: state.total }));
      return;
    }
    if (state.status === "failed" || !state.summary) {
      this.summaryEl.hidden = true;
      this.message.hidden = false;
      this.message.setText(t("coachError"));
      this.action.hidden = false;
      this.action.disabled = false;
      this.action.setText(t("coachRetry"));
      return;
    }

    this.message.hidden = true;
    this.action.hidden = true;
    this.summaryEl.hidden = false;

    const locale = moment.locale() === "ru" ? "ru" : "en";
    const playerRating = this.context?.playerRating?.() ?? null;
    const ratingDelta = this.controller.statsRecorded?.ratingDelta;
    const renderKey = `${state.key}|${locale}|${playerRating ?? ""}|${ratingDelta ?? ""}|${this.activePly ?? ""}`;
    if (renderKey === this.summaryRenderKey) return;
    this.summaryRenderKey = renderKey;
    this.renderSummaryDom(state.summary, playerRating, ratingDelta);
  }

  private renderSummaryDom(
    summary: CoachSummary,
    playerRating: number | null,
    ratingDelta: number | undefined
  ): void {
    clearElement(this.summaryEl);
    const botElo = botRating(this.controller.gameDifficulty);

    const verdict = this.summaryEl.createDiv({ cls: "chess-coach-verdict" });
    if (!summary.tooShortForRating && summary.gameRating !== null) {
      const badge = verdict.createDiv({ cls: "chess-coach-rating-badge" });
      badge.createEl("span", { cls: "chess-coach-badge-label", text: t("coachGameLevel") });
      badge.createEl("strong", {
        cls: "chess-coach-badge-value",
        text: formatRating(summary.gameRating, summary.ratingCappedAtTop)
      });
    }
    if (summary.accuracy !== null) {
      const accBadge = verdict.createDiv({ cls: "chess-coach-rating-badge" });
      accBadge.createEl("span", { cls: "chess-coach-badge-label", text: t("coachAccuracy") });
      accBadge.createEl("strong", { cls: "chess-coach-badge-value", text: `${summary.accuracy}%` });
    }

    const metaParts: string[] = [t("coachVsBot", { rating: formatRating(botElo) })];
    if (playerRating !== null) {
      const deltaStr = ratingDelta !== undefined && ratingDelta !== 0 ? ` (${formatRatingDelta(ratingDelta)})` : "";
      metaParts.push(t("coachYourRating", { rating: `${formatRating(playerRating)}${deltaStr}` }));
    }
    this.summaryEl.createDiv({ cls: "chess-coach-meta", text: metaParts.join(" · ") });

    if (summary.tooShortForRating) {
      this.summaryEl.createDiv({ cls: "chess-coach-short", text: summary.headline });
    }

    if (summary.phases.length > 0) {
      const phaseRow = this.summaryEl.createDiv({ cls: "chess-coach-phases" });
      for (const p of summary.phases) {
        phaseRow.createEl("span", {
          cls: "chess-coach-phase-pill",
          text: `${p.label} ${p.accuracy}%`
        });
      }
    }

    const renderSection = (title: string, cls: string, bullets: CoachBullet[]) => {
      if (!bullets.length) return;
      const section = this.summaryEl.createDiv({ cls: `chess-coach-section ${cls}` });
      section.createDiv({ cls: "chess-coach-section-title", text: title });
      for (const item of bullets) {
        const line = section.createDiv({ cls: "chess-coach-bullet" });
        line.createEl("span", { text: item.text });
        if (item.ply !== undefined && item.moveLabel) {
          if (this.context?.onSelectPly) {
            const ply = item.ply;
            const chip = line.createEl("button", {
              cls: "chess-coach-move-chip",
              text: item.moveLabel,
              attr: { type: "button" }
            });
            if (this.activePly === ply) {
              chip.addClass("active");
              chip.setAttribute("aria-pressed", "true");
            }
            chip.addEventListener("click", () => this.context?.onSelectPly?.(ply));
          } else {
            line.createEl("span", { cls: "chess-coach-move-inline", text: ` ${item.moveLabel}` });
          }
        }
      }
    };

    renderSection(t("coachGoodTitle"), "is-good", summary.strengths);
    renderSection(t("coachWorkTitle"), "is-work", summary.improvements);

    if (summary.trendNote) {
      this.summaryEl.createDiv({ cls: "chess-coach-trend", text: summary.trendNote });
    }
  }

  private decide(retry: boolean): void {
    const decision = this.decision;
    if (!decision || decision !== this.controller.pendingCoachRetry || this.choices.hidden) return;
    const focused = this.choices.contains(this.host.ownerDocument.activeElement);
    if (retry) {
      if (!this.controller.retryCoachMove()) return;
      this.onRetried?.(decision.move);
    } else if (!this.controller.keepCoachMove()) return;
    if (focused && (!retry || !this.onRetried)) {
      this.board.querySelector<HTMLElement>('[role="gridcell"][tabindex="0"]')?.focus({ preventScroll: true });
    }
  }

  private updateAction(): void {
    const canAsk = this.controller.isHumanTurn;
    this.action.hidden = !this.enabled || !!this.decision || (!canAsk && !this.failed) || this.revealed;
    this.action.disabled = this.loadingHint;
    this.action.setText(t(this.failed ? "coachRetry" : this.suggestion ? "coachReveal" : "coachAsk"));
  }

  private invalidate(): void {
    this.generation++;
    this.client.cancel();
    this.suggestion = null;
    this.revealed = false;
    this.loadingHint = false;
    this.failed = null;
    this.assessment = null;
    this.host.removeClass("chess-coach-visual-hint");
    this.paint();
  }

  private reset(): void {
    this.invalidate();
    this.game = null;
    this.last = null;
    this.lastHuman = null;
  }

  private async feedback(move: Move): Promise<void> {
    const generation = ++this.generation;
    this.failed = null;
    const number = move.before.split(" ")[5];
    const name = `${number}${move.color === "w" ? "." : "…"}${move.san}`;
    this.message.setText(t("coachChecking", { move: name }));
    this.updateAction();
    const history = this.controller.chess.history();
    const end = history.length - (this.last?.color === move.color ? 1 : 2);
    try {
      const historyBefore = history.slice(0, end);
      const result = await (this.analyzePlayed
        ? this.analyzePlayed(move, historyBefore)
        : this.client.analyze({ fen: move.before, startFen: this.controller.chess.getHeaders().FEN,
            playedSan: move.san, sanHistory: historyBefore }));
      if (generation !== this.generation || !result.quality) return;
      this.assessment = result;
      this.showGrade(move, result.quality, result);
    } catch {
      if (generation !== this.generation) return;
      if (this.decision?.move === move) this.showGrade(move, this.decision.quality, null);
      else {
        this.failed = "feedback";
        this.message.setText(t("coachError"));
      }
    }
    this.updateAction();
  }

  private showGrade(move: Move, quality: NonNullable<PositionAnalysis["quality"]>, result: PositionAnalysis | null): void {
    const number = move.before.split(" ")[5];
    const name = `${number}${move.color === "w" ? "." : "…"}${move.san}`;
    const label = t("coachFeedback", { move: name, quality: qualityLabel(quality) });
    // The grade promise may settle before the controller announces its
    // retry offer. Never reveal the best move during that short interval.
    const reconsider = (quality === "mistake" || quality === "blunder") &&
      this.controller.lastMove === move && this.kept !== move;
    let detail = "";
    if (reconsider) {
      const reply = result?.played?.san[1] ?? "";
      const square = reply.match(/x([a-h][1-8])/i)?.[1];
      if ((result?.played?.mateIn ?? 0) < 0 || reply.endsWith("#")) detail = t("coachRecheckMate");
      else if (square) detail = t("coachRecheckCapture", { square });
      else detail = t(reply.endsWith("+") ? "coachRecheckCheck" : "coachRecheck");
    } else if (result) detail = describeAnalysis(move.before, result);
    this.message.setText([label, detail].filter(Boolean).join(". "));
  }

  private async ask(): Promise<void> {
    if (!this.controller.isHumanTurn || !this.enabled || this.host.hidden) return;
    const generation = ++this.generation;
    const fen = this.controller.chess.fen();
    this.loadingHint = true;
    this.failed = null;
    this.host.removeClass("chess-coach-visual-hint");
    this.message.setText(t("coachThinking"));
    this.updateAction();
    try {
      const result = await this.client.analyze({ fen, startFen: this.controller.chess.getHeaders().FEN,
        sanHistory: this.controller.chess.history() });
      if (generation !== this.generation) return;
      const move = new Chess(fen).move(result.best.san[0]);
      this.suggestion = move;
      const key = moveClueKey(this.controller.chess, move);
      this.host.toggleClass("chess-coach-visual-hint", key === "coachHintSource");
      this.message.setText(t(key, { from: move.from }));
      this.paint();
    } catch {
      if (generation !== this.generation) return;
      this.failed = "hint";
      this.message.setText(t("coachError"));
    }
    this.loadingHint = false;
    this.updateAction();
  }

  private reveal(): void {
    const move = this.suggestion;
    if (!move || !this.controller.isHumanTurn || this.controller.chess.fen() !== move.before) return;
    this.revealed = true;
    this.host.removeClass("chess-coach-visual-hint");
    this.message.setText(t("coachMove", { san: move.san, from: move.from, to: move.to }));
    this.paint();
    this.updateAction();
  }

  /** Called after a board repaint too, as picking up a piece recreates its square. */
  paint(): void {
    for (const el of Array.from(this.board.querySelectorAll(".chess-coach-piece, .chess-coach-square"))) {
      el.removeClass("chess-coach-piece", "chess-coach-square");
    }
    const move = this.suggestion;
    if (!move) return;
    const source = this.board.querySelector<HTMLElement>(`[data-square="${move.from}"]`);
    source?.addClass(this.revealed ? "chess-coach-square" : "chess-coach-piece");
    if (this.revealed) {
      this.board.querySelector<HTMLElement>(`[data-square="${move.to}"]`)?.addClass("chess-coach-square");
    }
  }

  dispose(): void {
    this.generation++;
    this.client.dispose();
  }
}
