import type { Color, Move, PieceSymbol } from "chess.js";
import { createPieceImage } from "./pieces";

type Direction = "forward" | "backward";

interface Motion {
  move: Move;
  direction: Direction;
  travelerType: PieceSymbol;
}

interface RunningMotion extends Motion {
  animations: Animation[];
  duration: number;
}

export interface InterruptedMotion extends Motion {
  reverseTime: number;
}

const running = new WeakMap<HTMLElement, RunningMotion>();

export function stopMoveAnimation(board: HTMLElement): InterruptedMotion | undefined {
  const motion = running.get(board);
  if (!motion) return;
  running.delete(board);
  const elapsed = Number(motion.animations[0].currentTime ?? 0);
  for (const animation of motion.animations) animation.cancel();
  const { move, direction, travelerType, duration } = motion;
  return { move, direction, travelerType, reverseTime: Math.max(0, duration - elapsed) };
}

/** The grid contains the position the viewer is going to. Play the move on
 * top of it; a backward history step plays the same path in reverse. */
export function animateMove(
  board: HTMLElement, move: Move, direction: Direction = "forward", interrupted?: InterruptedMotion
): Promise<void> | undefined {
  const doc = board.ownerDocument;
  if (doc.hidden || !board.clientWidth || !board.clientHeight ||
      doc.defaultView?.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

  const cell = (square: string) => board.querySelector<HTMLElement>(`[data-square="${square}"]`);
  const from = cell(move.from);
  const to = cell(move.to);
  if (!from || !to || !board.animate) return;

  // Use the displayed grid indices: the same offsets work in a flipped board,
  // and percentage translations follow the cells even if the pane is resized.
  const column = (el: HTMLElement) => Number(el.getAttribute("aria-colindex"));
  const row = (el: HTMLElement) => Number(el.getAttribute("aria-rowindex"));
  const distance = Math.hypot(column(from) - column(to), row(from) - row(to));
  const duration = Math.min(520, 325 + 35 * distance);
  const backward = direction === "backward";
  // Reversing a half-finished step should turn the piece around where it is.
  // Replay constructs fresh Move objects, so compare the actual positions.
  const reversing = interrupted && interrupted.direction !== direction &&
    interrupted.move.before === move.before && interrupted.move.after === move.after
    ? interrupted : undefined;
  const startTime = reversing?.reverseTime ?? 0;
  // A promotion changes the sprite only on arrival, even if reversed mid-slide.
  const travelerType = reversing?.travelerType ?? (backward ? move.promotion ?? move.piece : move.piece);
  const layer = board.createDiv({ cls: "chess-bot-motion-layer", attr: { "aria-hidden": "true" } });
  const landings: HTMLElement[] = [];
  const animations: Animation[] = [];

  function sprite(at: HTMLElement, type: PieceSymbol, color: Color, cls: string): HTMLElement {
    const tile = layer.createDiv({ cls });
    tile.style.gridColumn = String(column(at));
    tile.style.gridRow = String(row(at));
    tile.createSpan({ cls: "chess-bot-piece" }).appendChild(createPieceImage(type, color, doc));
    return tile;
  }

  function hidePiece(square: HTMLElement): void {
    square.classList.add("chess-bot-landing");
    landings.push(square);
  }

  function play(tile: HTMLElement, frames: Keyframe[], easing = "linear"): void {
    const animation = tile.animate(frames, { duration, easing, direction: backward ? "reverse" : "normal", fill: "both" });
    if (startTime > 0) animation.currentTime = startTime;
    animations.push(animation);
  }

  function slide(origin: HTMLElement, destination: HTMLElement, type: PieceSymbol): void {
    const traveler = sprite(destination, type, move.color, "chess-bot-traveler");
    const x = (column(origin) - column(destination)) * 100;
    const y = (row(origin) - row(destination)) * 100;
    hidePiece(backward ? origin : destination);
    play(traveler, [
      { transform: `translate(${x}%, ${y}%)` },
      { transform: "translate(0%, 0%)" }
    ], "cubic-bezier(.35, 0, .25, 1)");
  }

  if (move.captured) {
    const square = move.isEnPassant() ? cell(move.to[0] + move.from[1]) : to;
    if (square) {
      const victim = sprite(square, move.captured, move.color === "w" ? "b" : "w", "chess-bot-victim");
      if (backward) hidePiece(square);
      play(victim, [
        { opacity: 1 }, { opacity: 1, offset: 0.6 }, { opacity: 0 }
      ]);
    }
  }

  slide(from, to, travelerType);
  if (move.isKingsideCastle() || move.isQueensideCastle()) {
    const short = move.isKingsideCastle();
    const rank = move.from[1];
    const rookFrom = cell((short ? "h" : "a") + rank);
    const rookTo = cell((short ? "f" : "d") + rank);
    if (rookFrom && rookTo) slide(rookFrom, rookTo, "r");
  }

  // A backgrounded document may suspend its animation timeline. Release an
  // already-computed reply even if the player changes apps halfway through.
  function cancelWhenHidden(): void {
    if (doc.hidden) for (const animation of animations) animation.cancel();
  }
  doc.addEventListener("visibilitychange", cancelWhenHidden);
  const motion = { move, direction, travelerType, animations, duration };
  running.set(board, motion);
  function clear(): void {
    if (running.get(board) === motion) running.delete(board);
    doc.removeEventListener("visibilitychange", cancelWhenHidden);
    for (const landing of landings) landing.classList.remove("chess-bot-landing");
    layer.remove();
  }
  return Promise.all(animations.map(animation => animation.finished)).then(clear, clear);
}
