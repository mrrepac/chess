import { Chess, type Color, type Move, type PieceSymbol, type Square } from "chess.js";
import { moment } from "obsidian";
import { PUZZLES, PUZZLE_THEMES, type ChessPuzzle } from "./puzzle-catalog";
import { getSeriesPuzzle, isSeriesPuzzleFinished, SERIES_POINTS, seriesPointsThrough, seriesTier,
  type PuzzleSeriesAction, type PuzzleSeriesPort, type PuzzleSeriesRun, type PuzzleSeriesState } from "./puzzle-series";

const labels = {
  title: ["Puzzles", "Задачи"],
  close: ["Back to game", "К партии"],
  theme: ["Theme", "Тема"],
  allThemes: ["All themes", "Все темы"],
  difficulty: ["Difficulty", "Сложность"],
  allLevels: ["All levels", "Все уровни"],
  easy: ["Under 1200", "До 1200"],
  medium: ["1200–1599", "1200–1599"],
  hard: ["1600 and up", "От 1600"],
  progress: ["Solved", "Решено"],
  rating: ["Rating", "Рейтинг"],
  white: ["White to move", "Ход белых"],
  black: ["Black to move", "Ход чёрных"],
  move: ["You played", "Вы сыграли"],
  reply: ["Reply", "Ответ"],
  otherMove: ["This puzzle has a different continuation. Try again.", "В решении этой задачи другой ход. Попробуйте ещё раз."],
  hint: ["Show the piece", "Подсветить фигуру"],
  source: ["Try the piece on", "Попробуйте пойти фигурой с поля"],
  reveal: ["Show move", "Показать ход"],
  assisted: ["Shown move", "Показанный ход"],
  solved: ["Puzzle solved!", "Задача решена!"],
  shown: ["Solution played through.", "Решение разобрано."],
  uncredited: ["Moves were shown. You can solve this puzzle again on your own.", "Один из ходов был показан. Можно вернуться и решить задачу самостоятельно."],
  next: ["Next puzzle", "Следующая задача"],
  skip: ["Skip", "Пропустить"],
  retry: ["Try again", "Решить заново"],
  complete: ["You've solved every puzzle in this selection.", "Вы решили все задачи в этой подборке."],
  repeat: ["Practice again", "Повторить подборку"],
  empty: ["No puzzles match these filters.", "Задач с такой темой и сложностью пока нет."],
  reset: ["Show all puzzles", "Показать все задачи"],
  mode: ["Mode", "Режим"],
  series: ["12-puzzle series", "Серия из 12 задач"],
  free: ["Free practice", "Свободная тренировка"],
  number: ["Puzzle", "Задача"],
  easyTier: ["Easy", "Лёгкая"],
  mediumTier: ["Medium", "Средняя"],
  hardTier: ["Hard", "Сложная"],
  clean: ["Mistake-free", "Без ошибок"],
  training: ["Practice series", "Тренировочная серия"],
  provisional: ["Series points", "Баллы серии"],
  rules: ["5 easy at 1 point each, 4 medium at 2, 3 hard at 3. All 12 mistake-free earn 22 points.", "5 лёгких по 1 баллу, 4 средние по 2, 3 сложные по 3. За все 12 без ошибок — 22 балла."],
  forfeited: ["A wrong move or a shown move turns the series into practice. You can keep solving.", "После ошибки или показа хода серия продолжается без баллов."],
  seriesResult: ["Series complete!", "Серия пройдена!"],
  practiceResult: ["Practice series complete.", "Тренировочная серия пройдена."],
  bank: ["Total points", "Всего баллов"],
  wins: ["Clean series", "Чистых прохождений"],
  lastWin: ["Latest completion", "Последнее прохождение"],
  newSeries: ["New series", "Новая серия"],
  showWithoutScore: ["Show move and forfeit series points", "Показать ход без зачёта серии"],
  hintKeepsScore: ["Highlighting the piece keeps your series eligible for points.", "Подсветка фигуры сохраняет зачёт серии."],
  restart: ["Start a new series", "Начать новую серию"],
  confirmRestart: ["Replace this series with 12 new puzzles?", "Заменить текущую серию на 12 новых задач?"],
  keepSeries: ["Continue this series", "Продолжить эту серию"]
};
type Label = keyof typeof labels;
type Level = "all" | "easy" | "medium" | "hard";

function t(key: Label): string {
  return labels[key][moment.locale() === "ru" ? 1 : 0];
}

function levelFor(rating: number): Level {
  return rating < 1200 ? "easy" : rating < 1600 ? "medium" : "hard";
}

function applyUci(chess: Chess, uci: string): Move {
  return chess.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] as PieceSymbol | undefined });
}

/** A pane owns its puzzle position. Only completed puzzle IDs are shared with the vault. */
export class PuzzleMode {
  private opened = false;
  private theme = "all";
  private level: Level = "all";
  private pool: readonly ChessPuzzle[] = PUZZLES;
  private repeating = false;
  private puzzle: ChessPuzzle | null = null;
  private board: Chess | null = null;
  private side: Color | null = null;
  private last: Move | null = null;
  private step = 0;
  private assisted = false;
  private hint: Square | null = null;
  private attempt: string | null = null;
  private lastPlayer: Move | null = null;
  private justShown = false;
  private finished = false;
  private displayedSolvedCount = 0;
  private seriesMode: boolean;
  private seriesState: PuzzleSeriesState | null = null;
  private seriesBoard: Chess | null = null;
  private seriesLast: Move | null = null;
  private seriesPlayerMove: Move | null = null;
  private seriesHint: Square | null = null;
  private confirmRestart = false;

  constructor(private host: HTMLElement, private onChange: (external?: boolean) => void,
    private solvedIds: () => readonly string[], private markSolved: (id: string) => void,
    private series?: PuzzleSeriesPort) {
    this.seriesMode = !!series;
    host.addClass("chess-game-review", "chess-puzzle-mode");
    host.setAttribute("role", "region");
    host.setAttribute("aria-label", t("title"));
    this.render();
  }

  get isOpen(): boolean { return this.opened; }
  get canAttempt(): boolean {
    if (!this.opened) return false;
    if (!this.seriesMode) return !!this.board && !this.finished;
    const run = this.seriesState?.active;
    return !!run && !isSeriesPuzzleFinished(run);
  }
  get position(): Chess | null { return this.opened ? this.seriesMode ? this.seriesBoard : this.board : null; }
  get lastMove(): Move | null { return this.opened ? this.seriesMode ? this.seriesLast : this.last : null; }
  get playerColor(): Color | null {
    if (!this.opened || !this.seriesMode) return this.opened ? this.side : null;
    const run = this.seriesState?.active;
    return run ? getSeriesPuzzle(run).fen.split(" ")[1] as Color : null;
  }
  get hintSquare(): Square | null { return this.canAttempt ? this.seriesMode ? this.seriesHint : this.hint : null; }

  open(): void {
    if (this.opened) return;
    this.opened = true;
    this.prepareMode();
    this.update();
  }

  close(): void {
    if (!this.opened) return;
    this.opened = false;
    this.confirmRestart = false;
    this.update();
  }

  dispose(): void {
    this.opened = false;
    this.host.hidden = true;
    this.host.empty();
  }

  refreshProgress(): void {
    if (!this.opened) return;
    if (this.seriesMode) {
      const current = this.series!.read();
      if (this.syncSeries(current)) this.update(true);
    } else if (this.solvedCount() !== this.displayedSolvedCount) this.render();
  }

  private prepareMode(): void {
    if (this.seriesMode) {
      const state = this.series!.read();
      this.syncSeries(state.active ? state : this.series!.act(null, { kind: "start" }));
    } else if (!this.puzzle) this.chooseNext();
  }

  private syncSeries(state: PuzzleSeriesState): boolean {
    const previous = this.seriesState?.active;
    const run = state.active;
    const historyChanged = state.history !== this.seriesState?.history;
    this.seriesState = state;
    if (run === previous) return historyChanged;
    this.confirmRestart = false;
    const samePosition = run && previous && run.ids === previous.ids &&
      run.index === previous.index && run.played.join(" ") === previous.played.join(" ");
    if (samePosition) return true; // A wrong attempt changes feedback, but keeps a source hint on the board.
    this.seriesHint = null;
    this.seriesLast = null;
    this.seriesPlayerMove = null;
    this.seriesBoard = run ? new Chess(getSeriesPuzzle(run).fen) : null;
    if (run && this.seriesBoard) {
      for (let i = 0; i < run.played.length; i++) {
        this.seriesLast = applyUci(this.seriesBoard, run.played[i]);
        if (i % 2 === 0) this.seriesPlayerMove = this.seriesLast;
      }
    }
    return true;
  }

  private seriesAction(run: PuzzleSeriesRun, action: PuzzleSeriesAction): void {
    if (!this.opened || !this.seriesMode) return;
    this.syncSeries(this.series!.act(run, action));
    this.update();
  }

  private solvedCount(): number {
    const solved = new Set(this.solvedIds());
    return this.pool.filter(p => solved.has(p.id)).length;
  }

  private update(external = false): void {
    this.onChange(external);
    this.render();
  }

  private setFilters(theme: string, level: Level): void {
    this.theme = theme;
    this.level = level;
    this.pool = PUZZLES.filter(p =>
      (theme === "all" || p.themes.includes(theme)) && (level === "all" || levelFor(p.rating) === level));
    this.repeating = false;
    this.chooseNext();
    this.update();
  }

  private eligible(): readonly ChessPuzzle[] {
    if (this.repeating) return this.pool;
    const solved = new Set(this.solvedIds());
    return this.pool.filter(p => !solved.has(p.id));
  }

  private chooseNext(): void {
    // Traverse the filtered catalogue in order, even when a just-solved puzzle
    // has dropped out of the eligible pool. Skipping wraps at the end.
    const available = new Set(this.eligible().map(p => p.id));
    const current = this.pool.findIndex(p => p.id === this.puzzle?.id);
    let next: ChessPuzzle | null = null;
    for (let offset = 1; offset <= this.pool.length && available.size; offset++) {
      const candidate = this.pool[(current + offset) % this.pool.length];
      if (available.has(candidate.id)) {
        next = candidate;
        break;
      }
    }
    this.begin(next);
  }

  private begin(puzzle: ChessPuzzle | null): void {
    this.puzzle = puzzle;
    this.board = puzzle ? new Chess(puzzle.fen) : null;
    this.side = this.board?.turn() ?? null;
    this.step = 0;
    this.last = null;
    this.lastPlayer = null;
    this.attempt = null;
    this.assisted = false;
    this.justShown = false;
    this.hint = null;
    this.finished = false;
  }

  tryMove(move: Move): void {
    if (!this.canAttempt || this.position?.fen() !== move.before) return;
    const uci = move.from + move.to + (move.promotion ?? "");
    if (this.seriesMode) {
      this.seriesAction(this.seriesState!.active!, { kind: "play", uci });
      return;
    }
    const expected = this.puzzle!.moves[this.step];
    if (uci !== expected && !move.san.endsWith("#")) {
      this.attempt = move.san;
    } else {
      this.advance(uci, false);
    }
    this.update();
  }

  private advance(uci: string, reveal: boolean): void {
    const chess = this.board!;
    const puzzle = this.puzzle!;
    this.last = applyUci(chess, uci);
    this.lastPlayer = this.last;
    this.attempt = null;
    this.hint = null;
    this.justShown = reveal;
    this.assisted = this.assisted || reveal;
    this.step++;
    if (!this.last.san.endsWith("#") && this.step < puzzle.moves.length) {
      this.last = applyUci(chess, puzzle.moves[this.step++]);
    }
    this.finished = this.step >= puzzle.moves.length || chess.isCheckmate();
    if (this.finished && !this.assisted && !this.solvedIds().includes(puzzle.id)) this.markSolved(puzzle.id);
  }

  private button(parent: HTMLElement, key: string, label: Label, action: () => void): HTMLButtonElement {
    const el = parent.createEl("button", { text: t(label), attr: { type: "button" } });
    el.dataset.puzzleKey = key;
    el.addEventListener("click", action);
    return el;
  }

  private select(parent: HTMLElement, key: "theme" | "difficulty" | "mode", value: string, options: readonly [string, string][],
    change: (value: string) => void): void {
    const label = parent.createEl("label", { cls: "chess-review-nav" });
    label.createSpan({ text: t(key) });
    const el = label.createEl("select");
    el.dataset.puzzleKey = key;
    for (const [value, text] of options) el.createEl("option", { value, text });
    el.value = value;
    el.addEventListener("change", () => change(el.value));
  }

  private render(): void {
    const active = this.host.ownerDocument.activeElement as HTMLElement | null;
    const focus = this.host.contains(active) ? active?.dataset.puzzleKey : undefined;
    this.host.empty();
    this.host.toggleClass("expanded", this.opened);
    this.host.hidden = !this.opened;
    if (!this.opened) return;
    const header = this.host.createDiv({ cls: "chess-puzzle-toolbar" });
    header.createEl("strong", { text: t("title") });
    const filters = header.createDiv({ cls: "chess-puzzle-controls" });
    if (this.series) {
      this.select(filters, "mode", this.seriesMode ? "series" : "free", [["series", t("series")], ["free", t("free")]],
        value => {
          this.seriesMode = value === "series";
          this.confirmRestart = false;
          this.prepareMode();
          this.update();
        });
    }
    this.button(header, "close", "close", () => this.close());
    const overview = this.host.createDiv({ cls: "chess-puzzle-overview" });
    const play = this.host.createDiv({ cls: "chess-puzzle-play" });
    if (this.seriesMode && this.seriesState?.active) this.renderSeries(this.seriesState.active, overview, play);
    else this.renderFree(filters, overview, play);
    if (focus) {
      const target = this.host.querySelector<HTMLElement>(`[data-puzzle-key="${focus}"]:not(:disabled)`) ??
        this.host.querySelector<HTMLElement>("[data-puzzle-key=keep-series], [data-puzzle-key=new-series], [data-puzzle-key=next]") ??
        this.host.querySelector<HTMLElement>("[data-puzzle-key=close]");
      target?.focus({ preventScroll: true });
    }
  }

  private renderFree(filters: HTMLElement, overview: HTMLElement, play: HTMLElement): void {
    const locale = moment.locale() === "ru" ? "ru" : "en";
    this.select(filters, "theme", this.theme, [["all", t("allThemes")], ...PUZZLE_THEMES.map(
      theme => [theme.key, theme[locale]] as [string, string])], value => this.setFilters(value, this.level));
    this.select(filters, "difficulty", this.level, [["all", t("allLevels")], ["easy", t("easy")],
      ["medium", t("medium")], ["hard", t("hard")]], value => this.setFilters(this.theme, value as Level));

    this.displayedSolvedCount = this.solvedCount();
    const progress = `${t("progress")} · ${this.displayedSolvedCount} / ${this.pool.length}`;
    overview.createSpan({ cls: "chess-review-progress", text: this.puzzle
      ? `${progress} · ${t("rating")} ${this.puzzle.rating}` : progress });
    const feedback = play.createDiv({ cls: "chess-review-reason", attr: { role: "status" } });
    const actions = play.createDiv({ cls: "chess-review-summary" });
    if (this.puzzle) this.renderPuzzle(feedback, actions);
    else if (this.pool.length) {
      feedback.setText(t("complete"));
      this.button(actions, "repeat", "repeat", () => this.repeat());
    } else {
      feedback.setText(t("empty"));
      this.button(actions, "reset-filters", "reset", () => this.setFilters("all", "all"));
    }
  }

  private renderSeries(run: PuzzleSeriesRun, overview: HTMLElement, play: HTMLElement): void {
    const puzzle = getSeriesPuzzle(run);
    const tier = seriesTier(run.index);
    const finished = isSeriesPuzzleFinished(run);
    const count = run.index + Number(finished);
    const complete = count === run.ids.length;
    const points = run.clean ? seriesPointsThrough(count) : 0;
    const status = overview.createDiv({ cls: "chess-puzzle-series-status",
      attr: { "data-clean": String(run.clean), "data-complete": String(complete) } });
    const level = t(tier === "easy" ? "easyTier" : tier === "medium" ? "mediumTier" : "hardTier");
    status.createSpan({ cls: "chess-puzzle-position", text: `${t("number")} ${run.index + 1} / ${run.ids.length} · ${level} · ${t("rating")} ${puzzle.rating}` });
    const message = complete ? t(run.clean ? "seriesResult" : "practiceResult") : t(run.clean ? "clean" : "training");
    status.createSpan({ cls: "chess-puzzle-series-score", attr: { role: "status" }, text: complete
      ? `${message} +${points} / ${SERIES_POINTS}`
      : `${message} · ${t("provisional")} ${points} / ${SERIES_POINTS}` });
    const history = this.seriesState!.history;
    const score = overview.createDiv({ cls: "chess-series-history" });
    score.createSpan({ text: `${t("bank")} · ${history.length * SERIES_POINTS} · ${t("wins")} · ${history.length}` });
    if (history.length) {
      const date = new Date(history[history.length - 1].completedAt);
      score.createSpan({ cls: "chess-review-progress", text: `${t("lastWin")} · ${date.toLocaleString(
        moment.locale() === "ru" ? "ru-RU" : "en", { dateStyle: "short", timeStyle: "short" })}` });
    }
    if (!complete) overview.createSpan({ cls: "chess-puzzle-rules chess-review-progress", text: t(run.clean ? "rules" : "forfeited") });
    const feedback = play.createDiv({ cls: "chess-review-reason", attr: { role: "status" } });
    this.renderMoveLine(feedback, this.seriesPlayerMove, this.seriesLast, run.lastShown);
    if (finished) {
      feedback.createDiv({ text: t(run.shown ? "shown" : "solved") });
      this.renderThemes(feedback, puzzle);
    } else {
      feedback.createSpan({ cls: "chess-puzzle-turn", text: t(this.playerColor === "w" ? "white" : "black") });
      if (run.wrong) feedback.createDiv({ text: `${run.wrong}. ${t("otherMove")}` });
      if (this.seriesHint) feedback.createDiv({ text: `${t("source")} ${this.seriesHint}.` });
    }
    if (this.confirmRestart && !complete) {
      const confirm = play.createDiv({ cls: "chess-puzzle-restart" });
      confirm.createSpan({ text: t("confirmRestart") });
      const choices = confirm.createDiv({ cls: "chess-review-summary" });
      this.button(choices, "keep-series", "keepSeries", () => {
        this.confirmRestart = false;
        this.render();
      });
      this.button(choices, "confirm-restart", "newSeries", () => this.seriesAction(run, { kind: "restart" }));
      return;
    }
    const actions = play.createDiv({ cls: "chess-review-summary" });
    if (finished) {
      if (!complete) this.button(actions, "next", "next", () => this.seriesAction(run, { kind: "next" }));
    } else {
      const hint = this.button(actions, "hint", "hint", () => {
        const state = this.series!.read();
        if (state.active === run) this.seriesHint = puzzle.moves[run.played.length].slice(0, 2) as Square;
        else this.syncSeries(state);
        this.update();
      });
      hint.disabled = !!this.seriesHint;
      if (run.clean) hint.setAttribute("title", t("hintKeepsScore"));
      this.button(actions, "reveal", run.clean ? "showWithoutScore" : "reveal", () => this.seriesAction(run, { kind: "reveal" }));
    }
    if (complete) this.button(actions, "new-series", "newSeries", () => this.seriesAction(run, { kind: "restart" }));
    else {
      this.button(actions, "restart", "restart", () => {
        this.confirmRestart = true;
        this.render();
      });
    }
  }

  private renderMoveLine(feedback: HTMLElement, player: Move | null, last: Move | null, shown: boolean): void {
    if (player) {
      let line = `${t(shown ? "assisted" : "move")} · ${player.san}`;
      if (last && last !== player) line += ` · ${t("reply")} · ${last.san}`;
      feedback.createSpan({ cls: "chess-puzzle-line", text: line });
    }
  }

  private renderThemes(parent: HTMLElement, puzzle: ChessPuzzle): void {
    const locale = moment.locale() === "ru" ? "ru" : "en";
    const themes = PUZZLE_THEMES.filter(theme => puzzle.themes.includes(theme.key));
    if (themes.length) parent.createSpan({ cls: "chess-puzzle-themes", text: `${t("theme")} · ${themes.map(theme => theme[locale]).join(", ")}` });
  }

  private renderPuzzle(feedback: HTMLElement, actions: HTMLElement): void {
    const puzzle = this.puzzle!;
    this.renderMoveLine(feedback, this.lastPlayer, this.last, this.justShown);
    if (this.finished) {
      feedback.createDiv({ text: t(this.assisted ? "shown" : "solved") });
      this.renderThemes(feedback, puzzle);
      if (this.assisted) {
        feedback.createDiv({ text: t("uncredited") });
        this.button(actions, "retry", "retry", () => {
          this.begin(puzzle);
          this.update();
        });
      }
    } else {
      feedback.createSpan({ cls: "chess-puzzle-turn", text: t(this.side === "w" ? "white" : "black") });
      if (this.attempt) feedback.createDiv({ text: `${this.attempt}. ${t("otherMove")}` });
      if (this.hint) feedback.createDiv({ text: `${t("source")} ${this.hint}.` });
      this.button(actions, "hint", "hint", () => {
        this.hint = puzzle.moves[this.step].slice(0, 2) as Square;
        this.update();
      }).disabled = !!this.hint;
      this.button(actions, "reveal", "reveal", () => {
        this.advance(puzzle.moves[this.step], true);
        this.update();
      });
    }
    const available = this.eligible();
    if (!available.length) {
      feedback.createDiv({ text: t("complete") });
      this.button(actions, "repeat", "repeat", () => this.repeat());
    } else if (available.some(other => other.id !== puzzle.id)) {
      this.button(actions, "next", this.finished ? "next" : "skip", () => {
        this.chooseNext();
        this.update();
      });
    } else if (this.finished && !this.assisted) {
      this.button(actions, "next", "retry", () => {
        this.begin(puzzle);
        this.update();
      });
    }
  }

  private repeat(): void {
    this.repeating = true;
    this.chooseNext();
    this.update();
  }
}
