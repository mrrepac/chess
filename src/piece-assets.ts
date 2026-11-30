import type { Color, PieceSymbol } from "chess.js";
import { knightShape } from "./knight-art";

// Original turned-wood set. All six carvings share a 64-unit canvas, a
// baseline and an upper-left light source, for the board, drag and promotion.
const finishes = {
  w: {
    edge: "#664a31", line: "#946e47", shine: "#fff7e5",
    wood: ["#c9a574", "#fff0cf", "#fff5dc", "#efd7b1", "#cca879"],
    cut: ["#e3c497", "#b09168"],
    ball: ["#fff8e7", "#f1dbb5", "#bb9465"]
  },
  b: {
    edge: "#291b15", line: "#332117", shine: "#bc9773",
    wood: ["#533526", "#77543c", "#60402d", "#422c21", "#302019"],
    cut: ["#553926", "#33231b"],
    ball: ["#896247", "#5a3b29", "#352319"]
  }
};

function ring(y: number, radius: number): string {
  const left = 32 - radius;
  const right = 32 + radius;
  return `<path stroke-width="1.1" d="M${left} ${y} Q32 ${y - 1.6} ${right} ${y}
    L${right - 0.6} ${y + 2.7} Q32 ${y + 4.4} ${left + 0.6} ${y + 2.7} Z"/>
    <path d="M${left + 2} ${y + 0.6} Q29 ${y - 0.4} 34 ${y}"
      fill="none" stroke="var(--shine)" stroke-width="0.9" opacity=".68"/>`;
}

function foot(width: number): string {
  return `<g transform="translate(32 0) scale(${width} 1) translate(-32 0)">
    <path d="M21 45 Q32 43.8 43 45 C43.5 48 48.6 48.9 50.8 51.2
      Q52 52.4 51.2 53.6 L54 55.2 Q55 56.1 54.3 58.5
      Q32 61.7 9.7 58.5 Q9 56.1 10 55.2 L12.8 53.6
      Q12 52.4 13.2 51.2 C15.4 48.9 20.5 48 21 45 Z"/>
    <path d="M13.3 53.3 Q31.3 55.7 50.7 53.3" stroke="var(--line)" fill="none" stroke-width="1.15"/>
    <path d="M13.5 55.6 Q23.5 57 34 56.9" stroke="var(--shine)" fill="none" stroke-width="1" opacity=".68"/>
  </g>`;
}

function stem(top: number, neck: number, flare: number): string {
  return `<path d="M${32 - neck} ${top} Q32 ${top - 1} ${32 + neck} ${top}
    C38 ${top + 6} 35.8 38 ${32 + flare} 45.8 Q32 49 ${32 - flare} 45.8
    C28.2 38 26 ${top + 6} ${32 - neck} ${top} Z"/>
    <path d="M27.2 ${top + 4.3} Q28.6 36.6 24.4 43.1"
      stroke="var(--shine)" stroke-width="1.1" opacity=".55" fill="none"/>`;
}

const pawn = `
  <path d="M28 32 Q32 30.7 36 32 C35.1 37.7 36.5 41.7 41 46.7
    Q32 49.5 23 46.7 C27.5 41.7 28.9 37.7 28 32 Z"/>
  <circle cx="32" cy="23.6" r="8.6" fill="url(#ball)"/>
  ${ring(31.6, 7.5)} ${foot(0.76)}`;

const rook = `
  <path d="M22.3 25 L41.7 25 Q39.6 35.1 43.8 46 Q32 49.1 20.2 46 Q24.4 35.1 22.3 25 Z"/>
  <path d="M25.6 29.7 Q26.6 36.6 24.3 43.1" fill="none" stroke="var(--shine)" stroke-width="1.2" opacity=".6"/>
  <path d="M17 12.8 H24 V17.8 H28.5 V12 H35.5 V17.8 H40 V12.8 H47
    L46.2 23.1 L41.8 26.1 Q32 28.3 22.2 26.1 L17.8 23.1 Z"/>
  <path d="M18.9 22.1 Q32 23.5 45.1 22.1" fill="none" stroke="var(--line)" stroke-width="1.15"/>
  ${ring(25.5, 11.2)} ${foot(0.9)}`;

const bishop = `
  ${stem(27.5, 7.2, 10.5)}
  <path d="M23.4 27.5 C18.5 23.1 21.6 17.4 26.4 13.4 Q30.6 9.7 32 6.9
    Q35.1 10.1 37.8 12.9 L30 21.3 L32.1 23.3 L40 15.9
    C44.6 21.2 43.7 24.7 40.3 27.5 Q32 31.3 23.4 27.5 Z"/>
  <circle cx="32" cy="6.8" r="2.25" fill="url(#ball)" stroke-width="1.15"/>
  ${ring(28.1, 10.4)} ${foot(0.88)}`;

const queen = `
  ${stem(26.5, 8.4, 11.5)}
  <path d="M20 26.7 L13.5 12.8 L23.2 18.7 L23 8.9 L29.4 17.4
    L32 6.1 L35.4 17.4 L41.1 8.9 L40.6 18.7 L50.5 12.8
    L44 26.7 Q32 30.1 20 26.7 Z"/>
  <g fill="url(#ball)" stroke-width="1.05">
    <circle cx="13.5" cy="12.6" r="1.95"/><circle cx="23" cy="8.6" r="1.85"/>
    <circle cx="32" cy="5.8" r="2.25"/><circle cx="41.1" cy="8.6" r="1.85"/>
    <circle cx="50.5" cy="12.6" r="1.95"/>
  </g>
  <path d="M20.1 23.4 Q32 25.5 43.9 23.4" fill="none" stroke="var(--line)" stroke-width="1.15"/>
  ${ring(26.9, 11.8)} ${foot(0.96)}`;

const king = `
  ${stem(26.7, 9.1, 12.5)}
  <path d="M29.5 2.5 H34.5 V6 H39 V10.1 H34.5 V15.8 H29.5 V10.1 H25 V6 H29.5 Z"/>
  <path d="M22 26.8 C21.2 22.4 16.3 19.9 18.7 16.2
    C20.9 12.7 26.3 13.8 32 16.3 C37.7 13.8 43.1 12.7 45.3 16.2
    C47.7 19.9 42.8 22.4 42 26.8 Q32 30.2 22 26.8 Z"/>
  <path d="M31.9 17.2 Q33.1 21.3 32 24" fill="none" stroke="var(--line)" stroke-width="1.2"/>
  ${ring(26.7, 11)} ${foot(1)}`;

const carvings: Record<PieceSymbol, string> = {
  p: pawn, r: rook, n: knightShape + foot(0.91), b: bishop, q: queen, k: king
};

function pieceImage(color: Color, carving: string): string {
  const { edge, line, shine, wood, cut, ball } = finishes[color];
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"
    style="--outline:${edge};--line:${line};--shine:${shine}">
    <defs>
      <linearGradient id="wood" gradientUnits="userSpaceOnUse" x1="12" y1="25" x2="52" y2="28">
        <stop stop-color="${wood[0]}"/><stop offset=".24" stop-color="${wood[1]}"/>
        <stop offset=".42" stop-color="${wood[2]}"/><stop offset=".71" stop-color="${wood[3]}"/>
        <stop offset="1" stop-color="${wood[4]}"/>
      </linearGradient>
      <linearGradient id="cut" x2="90%" y2="85%">
        <stop stop-color="${cut[0]}"/><stop offset="1" stop-color="${cut[1]}"/>
      </linearGradient>
      <radialGradient id="ball" cx="36%" cy="29%" r="76%">
        <stop stop-color="${ball[0]}"/><stop offset=".55" stop-color="${ball[1]}"/>
        <stop offset="1" stop-color="${ball[2]}"/>
      </radialGradient>
    </defs>
    <g fill="url(#wood)" stroke="${edge}" stroke-width="1.55"
      stroke-linejoin="round" stroke-linecap="round">${carving}</g>
  </svg>`;
  return `data:image/svg+xml;base64,${btoa(svg)}`;
}

export const PIECE_IMAGES: Record<string, string> = {};
for (const color of ["w", "b"] as const) {
  for (const [type, carving] of Object.entries(carvings)) {
    PIECE_IMAGES[color + type] = pieceImage(color, carving);
  }
}
