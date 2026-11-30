import { moment, setTooltip } from "obsidian";

/** All numeric scores are from White's perspective, independent of the board
 * orientation. A finished board carries its result instead of a search score. */
export type BoardEvaluation =
  | { cp: number }
  | { mateIn: number }
  | { winner: "w" | "b" }
  | { draw: true }
  | { unavailable: true }
  | null;

export class EvaluationBar {
  private bar: HTMLElement;
  private fill: HTMLElement;
  private label: HTMLElement;
  private previous = "";

  constructor(frame: HTMLElement) {
    frame.addClass("chess-frame-with-eval");
    this.bar = frame.createDiv({ cls: "chess-eval", attr: { role: "img" } });
    const track = this.bar.createDiv({ cls: "chess-eval-track", attr: { "aria-hidden": "true" } });
    this.fill = track.createDiv({ cls: "chess-eval-white" });
    this.label = this.bar.createSpan({ cls: "chess-eval-number", attr: { "aria-hidden": "true" } });
    this.sync(null, false);
  }

  sync(score: BoardEvaluation, flipped: boolean, updating = false): void {
    const ru = moment.locale() === "ru";
    let whiteFraction = 0.5;
    let label: string;
    let meaning: string;
    let leader: "white" | "black" | "neutral" = "neutral";
    const known = score !== null && !("unavailable" in score);
    if (!score || "unavailable" in score) {
      label = score ? "?" : "…";
      meaning = score
        ? (ru ? "Оценка недоступна" : "Evaluation unavailable")
        : (ru ? "Идёт расчёт" : "Calculating");
    } else if ("draw" in score) {
      label = "½–½";
      meaning = ru ? "Ничья" : "Draw";
    } else if ("winner" in score) {
      const white = score.winner === "w";
      leader = white ? "white" : "black";
      whiteFraction = white ? 1 : 0;
      label = white ? "1–0" : "0–1";
      meaning = white ? (ru ? "Белые победили" : "White wins") : (ru ? "Чёрные победили" : "Black wins");
    } else {
      const mate = "mateIn" in score;
      const value = mate ? score.mateIn : score.cp;
      if (value !== 0) leader = value > 0 ? "white" : "black";
      const side = value > 0 ? (ru ? "Белые" : "White") : (ru ? "Чёрные" : "Black");
      const sign = value < 0 ? "−" : value > 0 ? "+" : "";
      if (mate) {
        whiteFraction = value > 0 ? 1 : 0;
        label = sign + "M" + Math.abs(value);
        meaning = ru ? `${side} · мат в ${Math.abs(value)}` : `${side} has mate in ${Math.abs(value)}`;
      } else {
        // Compress decisive scores so a small positional advantage is still
        // visible. This scale represents advantage, not a winning probability.
        whiteFraction = 0.5 + 0.47 * Math.tanh(value / 550);
        const pawns = (Math.abs(value) / 100).toLocaleString(ru ? "ru-RU" : "en-US", {
          minimumFractionDigits: 1, maximumFractionDigits: Math.abs(value) < 100 ? 2 : 1
        });
        label = sign + pawns;
        meaning = value === 0 ? (ru ? "Позиция равна" : "Equal position")
          : ru ? `${side} впереди · оценка в пешках ${label}` : `${side} leads · ${label} pawns`;
      }
    }
    const message = (ru ? "Оценка позиции" : "Position evaluation") + " · " + meaning +
      (updating && known ? (ru ? " · Уточняется" : " · Updating") : "");
    const key = `${flipped}|${whiteFraction}|${message}`;
    if (this.previous === key) return;
    this.previous = key;
    this.bar.toggleClass("flipped", flipped);
    this.bar.toggleClass("unknown", !known);
    this.bar.setAttribute("aria-busy", String(updating || score === null));
    this.bar.dataset.leader = leader;
    this.fill.style.height = `${whiteFraction * 100}%`;
    this.label.setText(label);
    setTooltip(this.bar, message);
  }
}
