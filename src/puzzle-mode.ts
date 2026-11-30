import { Chess, type Color, type Move, type PieceSymbol, type Square } from "chess.js";
import { moment } from "obsidian";
import { getPuzzles, PUZZLE_THEMES, type ChessPuzzle } from "./puzzle-catalog";
import { findForcedMateReply, getSeriesPuzzle, isSeriesPuzzleFinished, puzzleContinuation, SERIES_POINTS, seriesPointsThrough, seriesTier,
  type PuzzleSeriesAction, type PuzzleSeriesPort, type PuzzleSeriesRun, type PuzzleSeriesState } from "./puzzle-series";

export interface PuzzleTransition {
  player: Move | null;
  reply: Move | null;
  finished: boolean;
  wrong: boolean;
}

const labels = {
  title: ["Puzzles", "Задачи"],
  details: ["More", "Ещё"],
  detailsLabel: ["More puzzle options and details", "Ещё о задаче и настройках"],
  close: ["Back to game", "К партии"],
  theme: ["Theme", "Тема"],
  allThemes: ["All themes", "Все темы"],
  mistakesTheme: ["Mistakes to review", "Работа над ошибками"],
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
  otherMove: ["Try another move", "Попробуйте другой ход"],
  hint: ["Piece hint", "Подсказка"],
  source: ["Move from", "Ход с"],
  reveal: ["Show move", "Показать ход"],
  assisted: ["Shown move", "Показанный ход"],
  solved: ["Puzzle solved!", "Задача решена!"],
  shown: ["Solution played through.", "Решение разобрано."],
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
  noPoints: ["No points", "Без баллов"],
  provisional: ["Series points", "Баллы серии"],
  rules: ["5 easy at 1 point each, 4 medium at 2, 3 hard at 3. All 12 mistake-free earn 22 points.", "5 лёгких по 1 баллу, 4 средние по 2, 3 сложные по 3. За все 12 без ошибок — 22 балла."],
  forfeited: ["A wrong move or a shown move turns the series into practice. You can keep solving.", "После ошибки или показа хода серия продолжается без баллов."],
  seriesResult: ["Series complete!", "Серия пройдена!"],
  practiceResult: ["Practice series complete.", "Тренировочная серия пройдена."],
  bank: ["Total points", "Всего баллов"],
  wins: ["Clean series", "Чистых прохождений"],
  lastWin: ["Latest completion", "Последнее прохождение"],
  newSeries: ["New series", "Новая серия"],
  revealClean: ["Reveal for no points", "Показать без зачёта"],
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
  private pool: readonly ChessPuzzle[] | null = null;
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
  private displayedFailedCount = 0;
  private seriesMode: boolean;
  private seriesState: PuzzleSeriesState | null = null;
  private seriesBoard: Chess | null = null;
  private seriesLast: Move | null = null;
  private seriesPlayerMove: Move | null = null;
  private seriesHint: Square | null = null;
  private detailsOpen = false;
  private confirmRestart = false;
  private transition: PuzzleTransition | null = null;

  constructor(private host: HTMLElement, private onChange: (external?: boolean) => void,
    private solvedIds: () => readonly string[], private markSolved: (id: string) => void,
    private series?: PuzzleSeriesPort,
    private failedIds: () => readonly string[] = () => [],
    private markFailed: (id: string) => void = () => {}) {
    this.seriesMode = !!series;
    host.addClass("chess-game-review", "chess-puzzle-mode");
    host.setAttribute("role", "region");
    host.setAttribute("aria-label", t("title"));
    this.render();
  }

  private currentPool(): readonly ChessPuzzle[] {
    return (this.pool ??= getPuzzles());
  }

  consumeTransition(): PuzzleTransition | null {
    const next = this.transition;
    this.transition = null;
    return next;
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
    this.detailsOpen = false;
    this.confirmRestart = false;
    this.transition = null;
    this.update();
  }

  dispose(): void {
    this.opened = false;
    this.transition = null;
    this.host.hidden = true;
    this.host.empty();
  }

  refreshProgress(): void {
    if (!this.opened) return;
    if (this.seriesMode) {
      const current = this.series!.read();
      if (this.syncSeries(current)) this.update(true);
    } else if (this.theme === "mistakes" && this.failedIds().length !== this.displayedFailedCount) {
      this.rebuildFilteredPool();
      if (!this.puzzle || !this.currentPool().some(p => p.id === this.puzzle!.id)) this.chooseNext();
      this.update(true);
    } else if (this.solvedCount() !== this.displayedSolvedCount || this.failedIds().length !== this.displayedFailedCount) {
      this.render();
    }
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
    const prevPlayed = run.played.length;
    const nextState = this.series!.act(run, action);
    this.syncSeries(nextState);
    const active = nextState.active;
    if (active && active !== run && (action.kind === "play" || action.kind === "reveal")) {
      if (active.played.length > prevPlayed && this.seriesPlayerMove) {
        const reply = this.seriesLast !== this.seriesPlayerMove ? this.seriesLast : null;
        this.transition = { player: this.seriesPlayerMove, reply, finished: isSeriesPuzzleFinished(active), wrong: false };
      } else if (action.kind === "play" && active.wrong) {
        this.transition = { player: null, reply: null, finished: false, wrong: true };
      }
    }
    this.update();
  }

  private solvedCount(): number {
    const solved = new Set(this.solvedIds());
    return this.currentPool().filter(p => solved.has(p.id)).length;
  }

  private update(external = false): void {
    this.onChange(external);
    this.render();
  }

  private rebuildFilteredPool(): void {
    const failed = this.theme === "mistakes" ? new Set(this.failedIds()) : null;
    this.pool = getPuzzles().filter(p =>
      (this.theme === "all" || (failed ? failed.has(p.id) : p.themes.includes(this.theme))) &&
      (this.level === "all" || levelFor(p.rating) === this.level));
  }

  private setFilters(theme: string, level: Level): void {
    this.theme = theme;
    this.level = level;
    this.rebuildFilteredPool();
    this.repeating = false;
    this.chooseNext();
    this.update();
  }

  private eligible(): readonly ChessPuzzle[] {
    const pool = this.currentPool();
    if (this.repeating) return pool;
    if (this.theme === "mistakes") {
      const failed = new Set(this.failedIds());
      return pool.filter(p => failed.has(p.id));
    }
    const solved = new Set(this.solvedIds());
    return pool.filter(p => !solved.has(p.id));
  }

  private chooseNext(): void {
    // Traverse the filtered catalogue in order, even when a just-solved puzzle
    // has dropped out of the eligible pool. Skipping wraps at the end.
    const pool = this.currentPool();
    const available = new Set(this.eligible().map(p => p.id));
    const current = pool.findIndex(p => p.id === this.puzzle?.id);
    let next: ChessPuzzle | null = null;
    for (let offset = 1; offset <= pool.length && available.size; offset++) {
      const candidate = pool[(current + offset) % pool.length];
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
    const puzzle = this.puzzle!;
    const line = puzzleContinuation(this.board!, puzzle, this.step, this.lastPlayer?.lan);
    let altReply: string | null = null;
    if (uci !== line[0] && !move.san.endsWith("#")) {
      if (line.length >= 3) {
        const probe = new Chess(this.board!.fen());
        applyUci(probe, uci);
        altReply = findForcedMateReply(probe);
      }
      if (!altReply) {
        this.attempt = move.san;
        this.markFailed(puzzle.id);
        this.transition = { player: null, reply: null, finished: false, wrong: true };
        this.update();
        return;
      }
    }
    this.advance(uci, false, altReply);
    this.update();
  }

  private advance(uci: string, reveal: boolean, altReply: string | null = null): void {
    const chess = this.board!;
    const puzzle = this.puzzle!;
    if (reveal) this.markFailed(puzzle.id);
    const playerMove = applyUci(chess, uci);
    let replyMove: Move | null = null;
    this.last = playerMove;
    this.lastPlayer = playerMove;
    this.attempt = null;
    this.hint = null;
    this.justShown = reveal;
    this.assisted = this.assisted || reveal;
    this.step++;
    if (altReply) {
      replyMove = applyUci(chess, altReply);
      this.last = replyMove;
      this.step++;
    } else if (!playerMove.san.endsWith("#") && this.step < puzzle.moves.length) {
      replyMove = applyUci(chess, puzzle.moves[this.step++]);
      this.last = replyMove;
    }
    this.finished = this.step >= puzzle.moves.length || chess.isCheckmate();
    this.transition = { player: playerMove, reply: replyMove, finished: this.finished, wrong: false };
    if (this.finished && !this.assisted && (!this.solvedIds().includes(puzzle.id) || this.failedIds().includes(puzzle.id))) {
      this.markSolved(puzzle.id);
    }
    if (this.finished && !this.assisted && this.theme === "mistakes") {
      this.pool = this.currentPool().filter(p => p.id !== puzzle.id);
    }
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
    const run = this.seriesMode ? this.seriesState?.active : null;
    this.host.dataset.puzzleMode = run ? "series" : "free";
    const header = this.host.createDiv({ cls: "chess-puzzle-toolbar" });
    const heading = header.createEl("strong", { cls: "chess-puzzle-position", text: t("free") });
    const toggle = this.button(header, "details", "details", () => {
      this.detailsOpen = !this.detailsOpen;
      this.confirmRestart = false;
      this.render();
    });
    toggle.setAttribute("aria-label", t("detailsLabel"));
    toggle.setAttribute("title", t("detailsLabel"));
    toggle.setAttribute("aria-expanded", String(this.detailsOpen));
    this.button(header, "close", "close", () => this.close());
    const play = this.host.createDiv({ cls: "chess-puzzle-play" });
    const details = this.detailsOpen ? this.host.createDiv({ cls: "chess-puzzle-details" }) : null;
    const filters = details?.createDiv({ cls: "chess-puzzle-controls" });
    if (filters && this.series) {
      this.select(filters, "mode", this.seriesMode ? "series" : "free", [["series", t("series")], ["free", t("free")]],
        value => {
          this.seriesMode = value === "series";
          this.confirmRestart = false;
          this.prepareMode();
          this.update();
        });
    }
    if (run) this.renderSeries(run, heading, play, details);
    else this.renderFree(play, details, filters);
    if (focus) {
      const target = this.host.querySelector<HTMLElement>(`[data-puzzle-key="${focus}"]:not(:disabled)`) ??
        this.host.querySelector<HTMLElement>("[data-puzzle-key=keep-series]") ??
        (focus === "keep-series" ? this.host.querySelector<HTMLElement>("[data-puzzle-key=restart]") : null) ??
        this.host.querySelector<HTMLElement>("[data-puzzle-key=new-series], [data-puzzle-key=next], [data-puzzle-key=repeat]") ??
        this.host.querySelector<HTMLElement>("[data-puzzle-key=reveal], [data-puzzle-key=reset-filters]") ?? toggle;
      target?.focus({ preventScroll: true });
    }
  }

  private renderFree(play: HTMLElement, details: HTMLElement | null, filters?: HTMLElement): void {
    const pool = this.currentPool();
    const failedCount = this.failedIds().length;
    this.displayedFailedCount = failedCount;
    this.displayedSolvedCount = this.solvedCount();
    if (details && filters) {
      const locale = moment.locale() === "ru" ? "ru" : "en";
      const themeOptions: [string, string][] = [["all", t("allThemes")]];
      if (failedCount > 0 || this.theme === "mistakes") {
        themeOptions.push(["mistakes", `${t("mistakesTheme")} (${failedCount})`]);
      }
      for (const theme of PUZZLE_THEMES) themeOptions.push([theme.key, theme[locale]]);
      this.select(filters, "theme", this.theme, themeOptions, value => this.setFilters(value, this.level));
      this.select(filters, "difficulty", this.level, [["all", t("allLevels")], ["easy", t("easy")],
        ["medium", t("medium")], ["hard", t("hard")]], value => this.setFilters(this.theme, value as Level));
      const progress = `${t("progress")} · ${this.displayedSolvedCount} / ${pool.length}`;
      details.createSpan({ cls: "chess-review-progress", text: this.puzzle
        ? `${progress} · ${t("rating")} ${this.puzzle.rating}` : progress });
      this.renderMoveLine(details, this.lastPlayer, this.last, this.justShown);
      if (this.finished && this.puzzle) this.renderThemes(details, this.puzzle);
    }
    const feedback = play.createDiv({ cls: "chess-review-reason", attr: { role: "status" } });
    const actions = play.createDiv({ cls: "chess-review-summary" });
    if (this.puzzle) this.renderPuzzle(feedback, actions);
    else if (pool.length) {
      feedback.setText(t("complete"));
      this.button(actions, "repeat", "repeat", () => this.repeat());
    } else {
      feedback.setText(t("empty"));
      this.button(actions, "reset-filters", "reset", () => this.setFilters("all", "all"));
    }
  }

  private renderSeries(run: PuzzleSeriesRun, heading: HTMLElement, play: HTMLElement, details: HTMLElement | null): void {
    const puzzle = getSeriesPuzzle(run);
    const tier = seriesTier(run.index);
    const finished = isSeriesPuzzleFinished(run);
    const count = run.index + Number(finished);
    const complete = count === run.ids.length;
    const points = run.clean ? seriesPointsThrough(count) : 0;
    const level = t(tier === "easy" ? "easyTier" : tier === "medium" ? "mediumTier" : "hardTier");
    heading.setText(`${t("number")} ${run.index + 1}/${run.ids.length} · ${level}`);
    if (details) {
      const status = details.createDiv({ cls: "chess-puzzle-series-status",
        attr: { "data-clean": String(run.clean), "data-complete": String(complete) } });
      status.createSpan({ text: `${t("rating")} ${puzzle.rating}` });
      status.createSpan({ cls: "chess-puzzle-series-score", text: `${t(run.clean ? "clean" : "training")} · ${t("provisional")} ${points} / ${SERIES_POINTS}` });
      details.createSpan({ cls: "chess-puzzle-rules", text: t(run.clean ? "rules" : "forfeited") });
      const history = this.seriesState!.history;
      const score = details.createDiv({ cls: "chess-series-history" });
      score.createSpan({ text: `${t("bank")} · ${history.length * SERIES_POINTS} · ${t("wins")} · ${history.length}` });
      if (history.length) {
        const date = new Date(history[history.length - 1].completedAt);
        score.createSpan({ cls: "chess-review-progress", text: `${t("lastWin")} · ${date.toLocaleString(
          moment.locale() === "ru" ? "ru-RU" : "en", { dateStyle: "short", timeStyle: "short" })}` });
      }
      this.renderMoveLine(details, this.seriesPlayerMove, this.seriesLast, run.lastShown);
      if (finished) this.renderThemes(details, puzzle);
    }
    if (this.confirmRestart && !complete) {
      const confirm = play.createDiv({ cls: "chess-puzzle-restart" });
      confirm.createSpan({ text: t("confirmRestart") });
      const choices = confirm.createDiv({ cls: "chess-review-summary" });
      this.button(choices, "keep-series", "keepSeries", () => {
        this.confirmRestart = false;
        this.render();
      });
      this.button(choices, "confirm-restart", "newSeries", () => {
        this.detailsOpen = false;
        this.seriesAction(run, { kind: "restart" });
      });
      return;
    }
    const feedback = play.createDiv({ cls: "chess-review-reason", attr: { role: "status" } });
    if (complete) {
      feedback.setText(run.clean ? `${t("seriesResult")} +${points}` : t("practiceResult"));
    } else {
      const message = finished ? t(run.shown ? "shown" : "solved") : this.turnFeedback(run.wrong, this.seriesHint);
      feedback.setText(run.clean ? message : `${message} · ${t("noPoints")}`);
    }
    const actions = play.createDiv({ cls: "chess-review-summary" });
    if (finished) {
      if (!complete) this.button(actions, "next", "next", () => this.seriesAction(run, { kind: "next" }));
    } else {
      const hint = this.button(actions, "hint", "hint", () => {
        const state = this.series!.read();
        if (state.active === run) {
          const step = run.played.length;
          const line = puzzleContinuation(this.seriesBoard!, puzzle, step, run.played[step - 2]);
          this.seriesHint = line.length ? line[0].slice(0, 2) as Square : null;
        } else this.syncSeries(state);
        this.update();
      });
      hint.disabled = !!this.seriesHint;
      if (run.clean) hint.setAttribute("title", t("hintKeepsScore"));
      const reveal = this.button(actions, "reveal", run.clean ? "revealClean" : "reveal", () => this.seriesAction(run, { kind: "reveal" }));
      if (run.clean) reveal.setAttribute("title", t("showWithoutScore"));
    }
    if (complete) this.button(actions, "new-series", "newSeries", () => this.seriesAction(run, { kind: "restart" }));
    else if (details) {
      this.button(details, "restart", "restart", () => {
        this.confirmRestart = true;
        this.render();
      });
    }
  }

  private turnFeedback(wrong: string | null, hint: Square | null): string {
    const instruction = hint ? `${t("source")} ${hint}` : t(wrong ? "otherMove" : this.playerColor === "w" ? "white" : "black");
    return wrong ? `${wrong}? ${instruction}` : instruction;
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
    if (this.finished) {
      feedback.setText(t(this.assisted ? "shown" : "solved"));
      if (this.assisted) {
        this.button(actions, "retry", "retry", () => {
          this.begin(puzzle);
          this.update();
        });
      }
    } else {
      feedback.setText(this.turnFeedback(this.attempt, this.hint));
      this.button(actions, "hint", "hint", () => {
        const line = puzzleContinuation(this.board!, puzzle, this.step, this.lastPlayer?.lan);
        this.hint = line.length ? line[0].slice(0, 2) as Square : null;
        this.update();
      }).disabled = !!this.hint;
      this.button(actions, "reveal", "reveal", () => {
        const [next] = puzzleContinuation(this.board!, puzzle, this.step, this.lastPlayer?.lan);
        if (next) this.advance(next, true);
        this.update();
      });
    }
    const available = this.eligible();
    if (!available.length) {
      if (this.finished) feedback.setText(t("complete"));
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
