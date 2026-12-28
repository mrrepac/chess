import type { Chess, Color, Move } from "chess.js";
import { AnalysisClient } from "./analysis-client";
import { qualityGlyph, qualityLabel } from "./analysis-explanation";
import type { AnalysisLine, MoveQuality, PositionAnalysis } from "./engine-analysis";
import { EvaluationBar, type BoardEvaluation } from "./evaluation-bar";
import { t } from "./i18n";

/** Worker scores favor the mover. The bar always gives White the positive sign. */
export function whiteEvaluation(line: AnalysisLine, mover: Color, afterMove: boolean): BoardEvaluation {
  const direction = mover === "w" ? 1 : -1;
  if (line.mateIn !== null) {
    // A mating move already played consumes one of the attacker's moves.
    const remaining = afterMove && line.mateIn > 0 ? line.mateIn - 1 : line.mateIn;
    return remaining === 0 ? { winner: mover } : { mateIn: remaining * direction };
  }
  return line.scoreCp === null ? { unavailable: true } : { cp: direction * line.scoreCp };
}

type ReviewedMove = (ply: number, move: Move) => PositionAnalysis | undefined;

export class BoardAnalysis {
  // Two requests can overlap when the bot replies while the player's move is
  // still being graded. Each color retains its own worker in that case.
  private clients = { w: new AnalysisClient(), b: new AnalysisClient() };
  private cache = new Map<string, Promise<PositionAnalysis>>();
  private generation = 0;
  private game: Chess | null = null;
  private key = "";
  private last: Move | null = null;
  private quality: MoveQuality | null = null;
  private previousHuman: { move: Move; quality: MoveQuality | null } | null = null;
  private evaluation: BoardEvaluation = null;
  private updating = false;
  private flipped = false;

  constructor(
    private rows: HTMLElement,
    private board: HTMLElement,
    private bar: EvaluationBar,
    private reviewed: ReviewedMove
  ) {
    rows.setAttribute("aria-live", "polite");
    rows.setAttribute("aria-label", t("moveGrades"));
  }

  /** The coach subscribes to this same calculation when it comments on a move. */
  analyzeMove(move: Move, historyBefore: string[]): Promise<PositionAnalysis> {
    const key = JSON.stringify([move.before, historyBefore, move.san]);
    const found = this.cache.get(key);
    if (found) return found;
    const pending = this.clients[move.color].analyze({
      fen: move.before, startFen: this.game?.getHeaders().FEN, playedSan: move.san, sanHistory: historyBefore
    });
    this.storeCache(key, pending);
    void pending.catch(() => {
      if (this.cache.get(key) === pending) this.cache.delete(key);
    });
    return pending;
  }

  /** Returns an already cached (or in-flight) analysis without starting a worker request. */
  peekMove(move: Move, historyBefore: string[]): Promise<PositionAnalysis> | undefined {
    return this.cache.get(JSON.stringify([move.before, historyBefore, move.san]));
  }

  /** Shares an analysis completed by the coach or game-review worker back into the board cache. */
  rememberMove(move: Move, historyBefore: string[], result: PositionAnalysis): void {
    const key = JSON.stringify([move.before, historyBefore, move.san]);
    if (!this.cache.has(key)) this.storeCache(key, Promise.resolve(result));
  }

  private storeCache(key: string, entry: Promise<PositionAnalysis>): void {
    this.cache.set(key, entry);
    if (this.cache.size > 400) this.cache.delete(this.cache.keys().next().value);
  }

  sync(game: Chess, position: Chess, last: Move | null, historyPly: number | null,
       variation: readonly string[], flipped: boolean, humanColor: Color = "w"): void {
    this.flipped = flipped;
    const fen = position.fen();
    const key = JSON.stringify([fen, historyPly, variation, last?.before, last?.san, humanColor]);
    if (this.game === game && this.key === key) {
      this.bar.sync(this.evaluation, flipped, this.updating);
      this.paintSquare();
      return;
    }
    if (this.game !== game) {
      this.clients.w.cancel();
      this.clients.b.cancel();
      this.cache.clear();
      this.last = null;
    }
    const previous = this.last;
    const generation = ++this.generation;
    this.game = game;
    this.key = key;
    this.last = last;
    this.quality = null;
    this.previousHuman = null;
    this.rows.empty();
    this.rows.hidden = !last;
    this.paintSquare();

    let terminal: BoardEvaluation = null;
    if (position.isCheckmate()) terminal = { winner: position.turn() === "w" ? "b" : "w" };
    else if (position.isDraw()) terminal = { draw: true };
    const adjacent = previous && last && previous.after === last.before && historyPly === null;
    const hold = !terminal && adjacent && this.evaluation && ("cp" in this.evaluation || "mateIn" in this.evaluation);
    this.setEvaluation(hold ? this.evaluation : terminal, Boolean(hold));

    const history = position.history();
    if (!last) {
      if (!terminal) {
        const turn = position.turn();
        void this.clients[turn].analyze({ fen, startFen: position.getHeaders().FEN, sanHistory: history }).then(result => {
          if (this.generation === generation) this.setEvaluation(whiteEvaluation(result.best, turn, false));
        }, () => {
          if (this.generation === generation) this.setEvaluation({ unavailable: true });
        });
      }
      return;
    }

    let prior: Move | undefined;
    if (historyPly === null && history.length > 1) {
      prior = previous?.after === last.before ? previous : position.history({ verbose: true })[history.length - 2];
      // Captures, including en passant, may remove the player's piece. Its
      // grade stays in the header, never on a square now occupied by the bot.
      if (prior?.color === humanColor && position.get(prior.to)?.color === humanColor) {
        this.previousHuman = { move: prior, quality: null };
      }
    }
    const moves = prior ? [prior, last] : [last];
    for (let i = 0; i < moves.length; i++) {
      const move = moves[i];
      const ply = history.length - moves.length + i + 1;
      const row = this.rows.createSpan({ cls: "chess-move-grade" });
      row.createSpan({ cls: "chess-grade-who", text: t(move.color === humanColor ? "moveYou" : "moveBot") });
      row.setAttribute("title", `${move.from} → ${move.to}`);
      const glyph = row.createSpan({ cls: "chess-grade-glyph", attr: { "aria-hidden": "true" } });
      row.createSpan({ cls: "chess-grade-move", text:
        `${move.before.split(" ")[5]}${move.color === "w" ? "." : "…"}${move.san}` });
      const label = row.createSpan({ text: t("gradePending") });
      const apply = (result: PositionAnalysis) => {
        if (generation !== this.generation || !result.quality || !result.played) return;
        row.dataset.quality = result.quality;
        glyph.setText(qualityGlyph(result.quality));
        label.setText(qualityLabel(result.quality));
        if (move === last) {
          this.quality = result.quality;
          this.paintSquare();
          if (!terminal) this.setEvaluation(whiteEvaluation(result.played, move.color, true));
        } else if (this.previousHuman?.move === move) {
          this.previousHuman.quality = result.quality;
          this.paintSquare();
        }
      };
      const cached = variation.length === 0 ? this.reviewed(ply, move) : undefined;
      if (cached) apply(cached);
      else {
        const before = history.slice(0, ply - 1);
        const run = () => {
          void this.analyzeMove(move, before).then(apply, () => {
            if (generation !== this.generation) return;
            if (move === last && !terminal) this.setEvaluation({ unavailable: true });
            label.empty();
            const retry = label.createEl("button", { cls: "chess-grade-retry", text: t("gradeRetry") });
            retry.addEventListener("click", () => { label.setText(t("gradePending")); run(); });
          });
        };
        run();
      }
    }
  }

  private setEvaluation(value: BoardEvaluation, updating = false): void {
    this.evaluation = value;
    this.updating = updating;
    this.bar.sync(value, this.flipped, updating);
  }

  private paintSquare(): void {
    this.paintBadge("chess-square-grade", this.last, this.quality);
    this.paintBadge("chess-previous-grade", this.previousHuman?.move, this.previousHuman?.quality);
  }

  private paintBadge(cls: string, move?: Move | null, quality?: MoveQuality | null): void {
    const existing = this.board.querySelector<HTMLElement>(`.${cls}`);
    if (existing && quality && existing.dataset.quality === quality &&
        existing.parentElement?.dataset.square === move?.to) return;
    existing?.remove();
    if (!move || !quality) return;
    const square = this.board.querySelector<HTMLElement>(`[data-square="${move.to}"]`);
    const badge = square?.createSpan({ cls: `${cls} chess-grade-glyph`,
      text: qualityGlyph(quality), attr: { "aria-hidden": "true" } });
    if (badge) badge.dataset.quality = quality;
  }

  dispose(): void {
    this.generation++;
    this.clients.w.dispose();
    this.clients.b.dispose();
    this.cache.clear();
  }
}
