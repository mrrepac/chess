import { Chess, type Color, type Move, type Square } from "chess.js";
import { moment } from "obsidian";
import { AnalysisClient } from "./analysis-client";
import { describeAnalysis, qualityGlyph, qualityLabel } from "./analysis-explanation";
import type { PositionAnalysis } from "./engine-analysis";

const labels = {
  start: ["Review game", "Разобрать партию"],
  resume: ["Continue review", "Продолжить разбор"],
  reopen: ["Open game review", "Открыть разбор партии"],
  title: ["Game review", "Разбор партии"],
  close: ["Close", "Закрыть"],
  own: ["Your moves", "Ваши ходы"],
  progress: ["Moves reviewed", "Проверено ходов"],
  error: ["Analysis stopped before this move could be checked.", "Не удалось проверить следующий ход."],
  retry: ["Retry", "Повторить"],
  inaccuracies: ["Inaccuracies", "Неточности"],
  mistakes: ["Mistakes", "Ошибки"],
  blunders: ["Blunders", "Зевки"],
  misses: ["Missed opportunities", "Упущенные возможности"],
  choose: ["Choose a move", "Выбрать ход"],
  previous: ["Previous move", "Предыдущий ход"],
  next: ["Next move", "Следующий ход"],
  played: ["Game move", "Ход в партии"],
  line: ["Engine line", "Вариант движка"],
  reply: ["Possible reply", "Возможный ответ"],
  alternative: ["Best alternative", "Лучший из остальных ходов"],
  instead: ["Instead of", "Вместо"],
  noMoves: ["No recorded moves to review.", "Нет записанных ходов для разбора."],
  show: ["Show on the board", "Показать на доске"],
  practice: ["Practice my mistakes", "Потренироваться на ошибках"],
  practiceTitle: ["Mistake practice", "Работа над ошибками"],
  position: ["Position", "Позиция"],
  practicePrompt: ["Find the move the engine recommends and play it on the board.", "Найдите ход, который рекомендует движок, и сыграйте его на доске."],
  different: ["The engine chose a different move. Try again.", "Движок выбрал другой ход. Попробуйте ещё раз."],
  hint: ["Show the piece", "Подсветить фигуру"],
  hintFrom: ["Try the piece on", "Попробуйте пойти фигурой с поля"],
  reveal: ["Show solution", "Показать решение"],
  solved: ["You found it!", "Верно!"],
  solution: ["Engine move", "Ход движка"],
  nextExercise: ["Next position", "Следующая позиция"],
  finishPractice: ["Return to game review", "К разбору партии"],
  noExercises: ["The review found no mistakes in your moves to practice.", "В ваших ходах движок не нашёл ошибок для тренировки."]
};
type Label = keyof typeof labels;
type Flag = "inaccuracy" | "mistake" | "blunder" | "miss";
const flags: readonly [Flag, Label][] = [
  ["inaccuracy", "inaccuracies"], ["mistake", "mistakes"], ["blunder", "blunders"], ["miss", "misses"]
];

function tr(key: Label): string {
  return labels[key][moment.locale() === "ru" ? 1 : 0];
}

function moveLabel(move: Move): string {
  const number = move.before.split(" ")[5];
  return `${number}${move.color === "w" ? "." : "…"} ${move.san}`;
}

type ShowPosition = (ply: number | null, variation?: readonly string[]) => void;

interface PracticeSession {
  indices: number[];
  cursor: number;
  outcome: "searching" | "solved" | "revealed";
  attempt: string | null;
  hint: Square | null;
}

export interface ReviewCachePort {
  peekMove?: (move: Move, historyBefore: string[]) => Promise<PositionAnalysis> | undefined;
  rememberMove?: (move: Move, historyBefore: string[], result: PositionAnalysis) => void;
}

/** Each pane owns its worker and browsing position. No action writes to the game. */
export class GameReview {
  private readonly client = new AnalysisClient();
  private token = 0;
  private game: Chess | null = null;
  private human: Color = "w";
  private finalFen = "";
  private moves: Move[] = [];
  private history: string[] = [];
  private results: PositionAnalysis[] = [];
  private status: "closed" | "running" | "failed" | "ready" = "closed";
  private index = 0;
  private boardPly: number | null = null;
  private variation: readonly string[] = [];
  private progress: HTMLElement | null = null;
  private practice: PracticeSession | null = null;

  get isOpen(): boolean {
    return this.status !== "closed";
  }

  get isPracticing(): boolean {
    return this.practice !== null;
  }

  get canAttempt(): boolean {
    return this.status === "ready" && this.practice?.outcome === "searching" && this.practice.indices.length > 0;
  }

  get practiceHint(): Square | null {
    return this.canAttempt ? this.practice!.hint : null;
  }

  analysisAt(ply: number, move: Move): PositionAnalysis | undefined {
    const index = ply - 1;
    const recorded = this.moves[index];
    if (recorded?.before === move.before && recorded.san === move.san) return this.results[index];
    return undefined;
  }

  constructor(
    private host: HTMLElement,
    private showPosition: ShowPosition,
    private cachePort?: ReviewCachePort
  ) {
    host.addClass("chess-game-review");
    host.setAttribute("role", "region");
    host.setAttribute("aria-label", tr("title"));
    host.hidden = true;
  }

  sync(chess: Chess, human: Color, finished: boolean, ply: number | null, variation: readonly string[] = []): void {
    if (!finished) {
      if (this.game) this.clear();
      return;
    }
    if (chess !== this.game || chess.fen() !== this.finalFen || human !== this.human) {
      this.clear();
      this.game = chess;
      this.human = human;
      this.finalFen = chess.fen();
      this.moves = chess.history({ verbose: true });
      this.history = this.moves.map(move => move.san);
      this.boardPly = ply;
      this.host.hidden = false;
      this.render();
      return;
    }
    if (ply === this.boardPly && this.variation.join(" ") === variation.join(" ")) return;
    this.boardPly = ply;
    this.variation = variation;
    if (this.status === "ready" && !this.practice) {
      // The board's normal history controls can also select a reviewed move.
      // A line explaining the opponent's error starts a ply before the
      // selected response. Keep that response open while following this line.
      const previousLine = this.results[this.index]?.opportunity?.previousBest.san;
      const reviewingPrevious = variation.length > 0 && ply === this.index - 1 && previousLine &&
        variation.every((san, i) => san === previousLine[i]);
      if (!reviewingPrevious) {
        this.index = variation.length ? (ply ?? 0) : Math.max(0, (ply ?? this.moves.length) - 1);
      }
      this.render();
    }
  }

  private clear(): void {
    this.token++;
    this.client.cancel();
    this.game = null;
    this.moves = [];
    this.history = [];
    this.results = [];
    this.practice = null;
    this.status = "closed";
    this.progress = null;
    this.index = 0;
    this.boardPly = null;
    this.variation = [];
    this.host.hidden = true;
    this.host.empty();
  }

  dispose(): void {
    this.clear();
    this.client.dispose();
  }

  private async start(): Promise<void> {
    const token = ++this.token;
    this.status = "running";
    if (this.practice) {
      this.boardPly = null;
      this.variation = [];
      this.showPosition(null);
    }
    this.render();
    try {
      while (this.results.length < this.moves.length) {
        const index = this.results.length;
        const move = this.moves[index];
        const historyBefore = this.history.slice(0, index);
        const cached = this.cachePort?.peekMove?.(move, historyBefore);
        let result: PositionAnalysis | undefined;
        if (cached) {
          try {
            result = await cached;
          } catch {
            result = undefined;
          }
        }
        if (!result) {
          result = await this.client.analyze({
            fen: move.before, startFen: this.moves[0].before, sanHistory: historyBefore, playedSan: move.san
          });
          if (token === this.token && result.quality && result.played && result.best.san.length) {
            this.cachePort?.rememberMove?.(move, historyBefore, result);
          }
        }
        if (token !== this.token) return;
        if (!result.quality || !result.played || !result.best.san.length) throw Error("Missing move analysis");
        this.results.push(result);
        this.updateProgress();
      }
    } catch {
      if (token !== this.token) return;
      this.status = "failed";
      this.render();
      return;
    }
    this.status = "ready";
    if (this.practice) {
      this.prepareExercises();
      return;
    }
    const firstError = this.results.findIndex((result, i) => this.moves[i].color === this.human &&
      (result.quality === "mistake" || result.quality === "blunder" || result.quality === "miss"));
    const firstInaccuracy = this.results.findIndex((result, i) =>
      this.moves[i].color === this.human && result.quality === "inaccuracy");
    const firstOwnMove = this.moves.findIndex(move => move.color === this.human);
    this.select([firstError, firstInaccuracy, firstOwnMove].find(index => index >= 0) ?? 0);
  }

  private close(): void {
    this.token++;
    this.client.cancel();
    this.status = "closed";
    this.practice = null;
    this.boardPly = null;
    this.variation = [];
    this.showPosition(null);
    this.render();
  }

  private select(index: number, variation: readonly string[] = [], basePly = index): void {
    this.index = index;
    this.variation = variation;
    this.boardPly = variation.length ? basePly : index + 1 === this.moves.length ? null : index + 1;
    this.showPosition(this.boardPly, variation.length ? variation : undefined);
    this.render();
  }

  private startPractice(): void {
    this.practice = { indices: [], cursor: 0, outcome: "searching", attempt: null, hint: null };
    if (this.results.length === this.moves.length) {
      this.status = "ready";
      this.prepareExercises();
    } else void this.start();
  }

  private prepareExercises(): void {
    const session = this.practice!;
    session.indices = this.moves.flatMap((move, index) => {
      const result = this.results[index];
      return move.color === this.human && result.best.san[0] !== move.san &&
        flags.some(([flag]) => result.quality === flag) ? [index] : [];
    });
    this.showExercise();
  }

  private showExercise(variation: readonly string[] = []): void {
    const session = this.practice!;
    this.boardPly = session.indices[session.cursor] ?? null;
    this.variation = variation;
    this.showPosition(this.boardPly, variation.length ? variation : undefined);
    this.render();
  }

  tryPracticeMove(move: Move): void {
    const session = this.practice;
    if (!session || !this.canAttempt) return;
    const index = session.indices[session.cursor];
    if (move.before !== this.moves[index].before) return;
    const best = this.results[index].best.san[0];
    session.attempt = move.san;
    // Different moves can deliver mate right away in the same position.
    if (move.san === best || (move.san.endsWith("#") && best.endsWith("#"))) {
      session.outcome = "solved";
      this.showExercise([move.san]);
    } else this.showExercise();
  }

  private hintPracticeMove(): void {
    if (!this.canAttempt) return;
    const session = this.practice!;
    const index = session.indices[session.cursor];
    session.hint = new Chess(this.moves[index].before).move(this.results[index].best.san[0]).from;
    this.showExercise();
  }

  private revealPracticeMove(): void {
    if (!this.canAttempt) return;
    const session = this.practice!;
    session.outcome = "revealed";
    this.showExercise([this.results[session.indices[session.cursor]].best.san[0]]);
  }

  private nextExercise(): void {
    const session = this.practice;
    if (!session || session.outcome === "searching" || session.cursor + 1 >= session.indices.length) return;
    session.cursor++;
    session.attempt = null;
    session.hint = null;
    session.outcome = "searching";
    this.showExercise();
  }

  private finishPractice(): void {
    const session = this.practice!;
    this.practice = null;
    this.select(session.indices[session.cursor] ?? this.index);
  }

  private updateProgress(): void {
    if (this.progress) this.progress.textContent = `${tr("progress")} · ${this.results.length} / ${this.moves.length}`;
  }

  private button(parent: HTMLElement, text: string, key: string, action: () => void): HTMLButtonElement {
    const button = parent.createEl("button", { text, attr: { type: "button" } });
    button.dataset.reviewKey = key;
    button.addEventListener("click", action);
    return button;
  }

  private render(): void {
    // Rebuilding the selected move also rebuilds its buttons. Keep focus on
    // the same control when a keyboard user steps through the positions.
    const oldFocus = this.host.ownerDocument.activeElement as HTMLElement | null;
    const focusKey = this.host.contains(oldFocus) ? oldFocus?.dataset.reviewKey : undefined;
    this.host.empty();
    this.host.setAttribute("aria-label", tr(this.practice ? "practiceTitle" : "title"));
    this.host.toggleClass("expanded", this.status !== "closed");
    this.progress = null;
    if (!this.moves.length) {
      this.host.createSpan({ text: tr("noMoves") });
    } else if (this.status === "closed") {
      const ready = this.results.length === this.moves.length;
      const actions = this.host.createDiv({ cls: "chess-review-summary" });
      this.button(actions, tr(ready ? "reopen" : this.results.length ? "resume" : "start"), "toggle", () => {
        if (ready) {
          this.status = "ready";
          this.select(this.index);
        } else void this.start();
      });
      this.button(actions, tr("practice"), "practice", () => this.startPractice());
    } else {
      const header = this.host.createDiv({ cls: "chess-review-header" });
      header.createEl("strong", { text: tr(this.practice ? "practiceTitle" : "title") });
      this.button(header, tr("close"), "toggle", () => this.close());
      if (this.status === "ready" && this.practice) this.renderPractice(this.practice);
      else if (this.status === "ready") this.renderResults();
      else {
        this.progress = this.host.createDiv({ cls: "chess-review-progress", attr: { role: "status" } });
        this.updateProgress();
        if (this.status === "failed") {
          this.host.createDiv({ text: tr("error"), attr: { role: "alert" } });
          this.button(this.host, tr("retry"), "retry", () => void this.start());
        }
      }
    }
    if (focusKey) {
      const replacement = this.host.querySelector<HTMLElement>(`[data-review-key="${focusKey}"]:not(:disabled)`);
      const nextAction = this.host.querySelector<HTMLElement>("[data-review-key=practice-next], [data-review-key=practice-finish]");
      (replacement ?? nextAction ?? this.host.querySelector<HTMLElement>("[data-review-key=toggle]"))?.focus({ preventScroll: true });
    }
  }

  private renderPractice(session: PracticeSession): void {
    const index = session.indices[session.cursor];
    if (index === undefined) {
      this.host.createDiv({ text: tr("noExercises"), attr: { role: "status" } });
      this.button(this.host, tr("finishPractice"), "practice-finish", () => this.finishPractice());
      return;
    }
    const move = this.moves[index];
    const result = this.results[index];
    this.host.createDiv({ cls: "chess-review-progress",
      text: `${tr("position")} ${session.cursor + 1} / ${session.indices.length}` });
    const feedback = this.host.createDiv({ cls: "chess-review-reason", attr: { role: "status" } });
    const actions = this.host.createDiv({ cls: "chess-review-summary" });
    if (session.outcome === "searching") {
      feedback.createDiv({ text: tr("practicePrompt") });
      if (session.attempt) feedback.createDiv({ text: `${session.attempt}. ${tr("different")}` });
      if (session.hint) feedback.createDiv({ text: `${tr("hintFrom")} ${session.hint}.` });
      const hint = this.button(actions, tr("hint"), "practice-hint", () => this.hintPracticeMove());
      hint.disabled = !!session.hint;
      this.button(actions, tr("reveal"), "practice-reveal", () => this.revealPracticeMove());
    } else {
      const found = session.outcome === "solved";
      feedback.createDiv({ text: found ? `${tr("solved")} ${session.attempt}` : `${tr("solution")} · ${result.best.san[0]}` });
      feedback.createDiv({ text: `${tr("played")} · ${move.san}. ${describeAnalysis(move.before, result)}` });
      if (session.cursor + 1 < session.indices.length) {
        this.button(actions, tr("nextExercise"), "practice-next", () => this.nextExercise());
      } else this.button(actions, tr("finishPractice"), "practice-finish", () => this.finishPractice());
    }
  }

  private renderResults(): void {
    const summary = this.host.createDiv({ cls: "chess-review-summary" });
    this.button(summary, tr("practice"), "practice", () => this.startPractice());
    summary.createSpan({ text: tr("own") });
    for (const [flag, key] of flags) {
      const indices: number[] = [];
      this.results.forEach((result, i) => {
        if (result.quality === flag && this.moves[i].color === this.human) indices.push(i);
      });
      const count = this.button(summary, `${tr(key)} · ${indices.length}`, flag, () =>
        this.select(indices.find(i => i > this.index) ?? indices[0]));
      count.disabled = !indices.length;
    }
    const nav = this.host.createDiv({ cls: "chess-review-nav" });
    const previous = this.button(nav, "‹", "previous", () => this.select(this.index - 1));
    previous.setAttribute("aria-label", tr("previous"));
    previous.disabled = this.index <= 0;
    const choice = nav.createEl("select", { attr: { "aria-label": tr("choose") } });
    choice.dataset.reviewKey = "choose";
    for (let i = 0; i < this.moves.length; i++) {
      const quality = this.results[i].quality!;
      choice.createEl("option", { text: `${moveLabel(this.moves[i])} ${qualityGlyph(quality)} · ${qualityLabel(quality)}`,
        value: String(i) });
    }
    choice.value = String(this.index);
    choice.addEventListener("change", () => this.select(Number(choice.value)));
    const next = this.button(nav, "›", "next", () => this.select(this.index + 1));
    next.setAttribute("aria-label", tr("next"));
    next.disabled = this.index === this.moves.length - 1;

    const move = this.moves[this.index];
    const result = this.results[this.index];
    this.host.createDiv({ cls: "chess-review-reason", text: describeAnalysis(move.before, result),
      attr: { "aria-live": "polite" } });
    const actual = this.host.createDiv({ cls: "chess-review-line" });
    actual.createSpan({ text: tr("played") });
    const actualButton = this.button(actual, move.san, "played", () => this.select(this.index));
    actualButton.setAttribute("aria-pressed", String(!this.variation.length && (this.boardPly ?? this.moves.length) === this.index + 1));
    const played = result.played!.san;
    if (move.san !== result.best.san[0] && played.length > 1) {
      this.renderLine("reply", played, 1);
    }
    this.renderLine("line", result.best.san, 0);
    if (result.alternative) {
      this.renderLine("alternative", result.alternative.san, 0);
    }
    const precedingMove = this.moves[this.index - 1];
    if (precedingMove && result.opportunity?.previousSan === precedingMove.san) {
      this.renderLine("instead", result.opportunity.previousBest.san, 0, this.index - 1);
    }
  }

  private renderLine(label: "reply" | "line" | "alternative" | "instead", moves: string[], start: number, basePly = this.index): void {
    const line = this.host.createDiv({ cls: "chess-review-line" });
    line.createSpan({ text: label === "instead" ? `${tr(label)} ${moveLabel(this.moves[basePly])}` : tr(label) });
    for (let i = start; i < moves.length; i++) {
      const prefix = moves.slice(0, i + 1);
      const button = this.button(line, moves[i], `${label}-${i}`, () => this.select(this.index, prefix, basePly));
      button.setAttribute("aria-label", `${tr("show")} · ${prefix.join(" ")}`);
      button.setAttribute("aria-pressed", String(this.boardPly === basePly && this.variation.join(" ") === prefix.join(" ")));
    }
  }
}
