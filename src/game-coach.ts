import { Chess, type Move } from "chess.js";
import { AnalysisClient } from "./analysis-client";
import type { PositionAnalysis } from "./engine-analysis";
import { describeAnalysis, qualityLabel } from "./analysis-explanation";
import type { GameController } from "./game-controller";
import { t, type I18nKey } from "./i18n";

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
    private onRetried?: (move: Move) => void
  ) {
    host.addClass("chess-game-coach");
    const header = host.createDiv({ cls: "chess-coach-header" });
    header.createEl("strong", { text: t("coach") });
    this.toggle = header.createEl("button");
    this.toggle.addEventListener("click", () => setEnabled(!this.enabled));
    this.message = host.createDiv({ cls: "chess-coach-message", attr: { role: "status" } });
    this.action = host.createEl("button", { cls: "chess-coach-action" });
    this.action.addEventListener("click", () => {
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
  }

  sync(enabled: boolean, browsing: boolean): void {
    const c = this.controller;
    const previous = this.decision;
    this.decision = c.pendingCoachRetry;
    if (this.decision && this.decision !== previous) {
      this.retryPosition = { game: c.chess, fen: this.decision.move.before };
    }
    if (previous && !this.decision && c.lastMove === previous.move) this.kept = previous.move;
    if (!this.decision && this.retryPosition && (this.retryPosition.game !== c.chess || this.retryPosition.fen !== c.chess.fen())) {
      this.retryPosition = null;
    }
    this.host.hidden = browsing || c.isGameOver;
    const active = enabled && !this.host.hidden;
    this.toggle.setText(t(enabled ? "coachOff" : "coachOn"));
    this.toggle.setAttribute("aria-pressed", String(enabled));
    this.message.hidden = !active;
    this.action.hidden = !active;
    this.choices.hidden = !active || !this.decision;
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
