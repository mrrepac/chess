import { moment } from "obsidian";
import { Chess, type Move, type PieceSymbol } from "chess.js";
import type { PositionAnalysis } from "./engine-analysis";
import { t, type I18nKey } from "./i18n";

type Quality = NonNullable<PositionAnalysis["quality"]>;
const grades: Record<Quality, { en: string; ru: string; glyph: string }> = {
  book: { en: "Book move", ru: "Дебютный ход", glyph: "📖" },
  brilliant: { en: "Brilliant move", ru: "Бриллиантовый ход", glyph: "!!" },
  forced: { en: "Forced move", ru: "Вынужденный ход", glyph: "→" },
  onlyGood: { en: "Only good move", ru: "Единственный верный ход", glyph: "!" },
  excellent: { en: "Excellent move", ru: "Отличный ход", glyph: "✦" },
  great: { en: "Great move", ru: "Переломный ход", glyph: "!" },
  miss: { en: "Missed opportunity", ru: "Упущенная возможность", glyph: "×" },
  best: { en: "Best move", ru: "Лучший ход", glyph: "★" },
  good: { en: "Good move", ru: "Хороший ход", glyph: "✓" },
  inaccuracy: { en: "Inaccuracy", ru: "Неточность", glyph: "?!" },
  mistake: { en: "Mistake", ru: "Ошибка", glyph: "?" },
  blunder: { en: "Blunder", ru: "Зевок", glyph: "??" }
};

export function qualityLabel(quality: Quality): string {
  return grades[quality][moment.locale() === "ru" ? "ru" : "en"];
}

export function qualityGlyph(quality: Quality): string {
  return grades[quality].glyph;
}

const pieces: Record<PieceSymbol, [string, string]> = {
  p: ["pawn", "пешку"], n: ["knight", "коня"], b: ["bishop", "слона"],
  r: ["rook", "ладью"], q: ["queen", "ферзя"], k: ["king", "короля"]
};

function quantity(value: number, words: readonly [string, string, string]): string {
  const form = new Intl.PluralRules("ru").select(value);
  return `${value.toLocaleString("ru")} ${words[form === "one" ? 0 : form === "few" ? 1 : 2]}`;
}

function pawnAmount(value: number, ru: boolean): string {
  if (!ru) return `${value} ${value === 1 ? "pawn" : "pawns"}`;
  return Number.isInteger(value) ? quantity(value, ["пешку", "пешки", "пешек"]) : `${value.toLocaleString("ru")} пешки`;
}

function checkingFork(move: Move, ru: boolean): string {
  const after = new Chess(move.after);
  const color = after.turn();
  const [king] = after.findPiece({ type: "k", color });
  // In a discovered check, the moved piece may attack a rook while a
  // different piece gives check. A fork requires one attacker for both.
  if (!after.attackers(king, move.color).includes(move.to)) return "";
  for (const type of ["q", "r"] as const) {
    const target = after.findPiece({ type, color }).find(square => after.attackers(square, move.color).includes(move.to));
    if (target) {
      const attacker = t(`piece${(move.promotion ?? move.piece).toUpperCase()}` as I18nKey);
      return ru ? `${attacker} с ${move.to} берёт в вилку короля на ${king} и ${pieces[type][1]} на ${target}`
        : `the ${attacker} on ${move.to} forks the king on ${king} and the ${pieces[type][0]} on ${target}`;
    }
  }
  return "";
}

function describeMove(move: Move, ru: boolean, positional = false): string {
  const side = ru
    ? (move.color === "w" ? "белые" : "чёрные")
    : (move.color === "w" ? "White" : "Black");
  if (move.san.endsWith("#")) return ru ? `${side} ставят мат` : `${side} delivers checkmate`;
  if (move.san.endsWith("+")) {
    const fork = checkingFork(move, ru);
    if (fork) return fork;
  }
  if (move.promotion) {
    const piece = pieces[move.promotion];
    return ru ? `${side} превращают пешку в ${piece[1]}` : `${side} promotes to a ${piece[0]}`;
  }
  if (move.captured) {
    const piece = pieces[move.captured];
    const square = move.isEnPassant() ? move.to[0] + move.from[1] : move.to;
    return ru ? `${side} берут ${piece[1]} на ${square}` : `${side} takes the ${piece[0]} on ${square}`;
  }
  if (move.isKingsideCastle() || move.isQueensideCastle()) return ru ? `${side} рокируют` : `${side} castles`;
  if (move.san.endsWith("+")) return ru ? `${side} объявляют шах` : `${side} gives check`;
  if (!positional) return "";
  const before = new Chess(move.before);
  const after = new Chess(move.after);
  const opponent = after.turn();
  const piece = pieces[move.piece];
  if (before.isAttacked(move.from, opponent) && !after.isAttacked(move.to, opponent)) {
    return ru ? `${side} уводят ${piece[1]} с ${move.from} из-под удара`
      : `${side} moves the attacked ${piece[0]} on ${move.from} to safety`;
  }
  if (move.piece === "p" && ["d4", "e4", "d5", "e5"].includes(move.to)) {
    return ru ? `${side} занимают центр пешкой` : `${side} occupies the center with a pawn`;
  }
  if (before.moveNumber() <= 12 && (move.piece === "n" || move.piece === "b") &&
      move.from[1] === (move.color === "w" ? "1" : "8") && move.to[1] !== move.from[1]) {
    return ru ? `${side} развивают ${piece[1]} с ${move.from}` : `${side} develops the ${piece[0]} from ${move.from}`;
  }
  return "";
}

/** Every tactical statement describes a move in a legal line from this position.
 *  A quiet recommendation can still be explained by the line or score. */
export function describeAnalysis(fen: string, analysis: PositionAnalysis): string {
  const ru = moment.locale() === "ru";
  const best = analysis.best;
  const played = analysis.played;
  const board = new Chess(fen);
  const mover = board.turn();
  const side = mover === "w" ? (ru ? "белых" : "White") : (ru ? "чёрных" : "Black");
  const other = mover === "w" ? (ru ? "чёрных" : "Black") : (ru ? "белых" : "White");

  if (played && analysis.quality === "excellent" && analysis.lossCp != null) {
    const detail = describeMove(board.move(played.san[0]), ru, true);
    const gap = pawnAmount(analysis.lossCp / 100, ru);
    const comparison = ru ? `По оценке движка, ${played.san[0]} уступает лучшему ходу ${best.san[0]} всего на ${gap}.`
      : `The engine rates ${played.san[0]} just ${gap} below its top choice, ${best.san[0]}.`;
    if (!detail) return comparison;
    return ru ? `${comparison} Этим ходом ${detail}.` : `${comparison} With this move, ${detail}.`;
  }
  const opportunity = analysis.opportunity;
  if (played && opportunity && (analysis.quality === "great" || analysis.quality === "miss")) {
    const missed = analysis.quality === "miss";
    const response = missed ? best : played;
    const move = response.san[0];
    let reason: string;
    if (opportunity.kind === "mate" && response.mateIn != null && response.mateIn > 0) {
      const distance = quantity(response.mateIn, ["ход", "хода", "ходов"]);
      reason = ru ? `После ${opportunity.previousSan} у ${side} появился форсированный мат в ${distance}. Первый ход — ${move}.`
        : `After ${opportunity.previousSan}, ${side} has a forced mate in ${response.mateIn} starting with ${move}.`;
    } else if (opportunity.kind === "save") {
      reason = ru ? `После ${opportunity.previousSan} движок нашёл способ спасти позицию ${side} — ${move}.`
        : `After ${opportunity.previousSan}, the engine finds that ${side} can save the position with ${move}.`;
    } else {
      reason = ru ? `После ${opportunity.previousSan} ход ${move} даёт ${mover === "w" ? "белым" : "чёрным"} решающий перевес по оценке движка.`
        : `After ${opportunity.previousSan}, the engine finds that ${move} gives ${side} a decisive advantage.`;
    }
    if (opportunity.kind !== "mate") {
      const detail = describeMove(board.move(move), ru, true);
      if (detail) reason += ru ? ` Этим ходом ${detail}.` : ` With this move, ${detail}.`;
    }
    if (!missed) return reason;
    return ru ? `${reason} В партии последовало ${played.san[0]}, и возможность была упущена.`
      : `${reason} The game continued with ${played.san[0]}, missing that chance.`;
  }
  if (played && analysis.quality === "forced") {
    if (board.isCheck()) return ru ? `У ${side} только один ответ на шах — ${played.san[0]}.`
      : `${played.san[0]} is ${side}'s only legal reply to the check.`;
    return ru ? `У ${side} в этой позиции только один допустимый ход — ${played.san[0]}.`
      : `${played.san[0]} is ${side}'s only legal move in this position.`;
  }
  if (played && analysis.quality === "onlyGood") {
    const reason = ru ? `По оценке движка, только ${played.san[0]} удерживает позицию ${side}.`
      : `The engine finds that only ${played.san[0]} keeps ${side} in the game.`;
    const alternative = analysis.alternative;
    if (!alternative) return reason;
    const moves = alternative.san.slice(0, 2).join(" ");
    if (alternative.mateIn != null && alternative.mateIn < 0) {
      return ru ? `${reason} После ${alternative.san[0]} у ${other} есть мат в ${quantity(-alternative.mateIn, ["ход", "хода", "ходов"])}.`
        : `${reason} After ${alternative.san[0]}, ${other} has mate in ${-alternative.mateIn}.`;
    }
    if (alternative.scoreCp != null && alternative.scoreCp < 0) {
      const edge = pawnAmount(-alternative.scoreCp / 100, ru);
      return ru ? `${reason} В варианте ${moves} движок оценивает перевес ${other} в ${edge}.`
        : `${reason} In the line ${moves}, the engine gives ${other} an advantage of ${edge}.`;
    }
    return reason;
  }
  if (played && analysis.quality === "book") {
    const move = board.move(played.san[0]);
    const detail = describeMove(move, ru, true);
    const book = ru ? `В этой позиции ${move.san} входит в дебютную книгу.` : `${move.san} is in the opening book for this position.`;
    if (!detail) return book;
    return ru ? `${book} Этим ходом ${detail}.` : `${book} With this move, ${detail}.`;
  }
  if (played && analysis.quality === "brilliant") {
    const offer = board.move(played.san[0]);
    const sideName = mover === "w" ? "белые" : "чёрные";
    const piece = pieces[offer.promotion ?? offer.piece];
    const sacrifice = ru ? `Ходом ${offer.san} ${sideName} предлагают в жертву ${piece[1]}.`
      : `With ${offer.san}, ${side} offers a ${piece[0]} sacrifice.`;
    if (played.mateIn != null && played.mateIn > 0) {
      return ru ? `${sacrifice} Движок нашёл мат в ${quantity(played.mateIn, ["ход", "хода", "ходов"])}.`
        : `${sacrifice} The engine found a forced mate in ${played.mateIn}.`;
    }
    if (played.san.length >= 3) {
      const reply = board.move(played.san[1]);
      const next = board.move(played.san[2]);
      const detail = describeMove(next, ru);
      if (detail) return ru ? `${sacrifice} На ${reply.san} есть ответ ${next.san} — ${detail}.`
        : `${sacrifice} After ${reply.san}, ${detail} with ${next.san}.`;
      return ru ? `${sacrifice} На ${reply.san} у ${side} есть продолжение ${next.san}.`
        : `${sacrifice} After ${reply.san}, ${side} can continue with ${next.san}.`;
    }
    return sacrifice;
  }
  if (played?.mateIn != null && played.mateIn < 0 && (best.mateIn == null || best.mateIn > 0)) {
    return ru
      ? `После ${played.san[0]} у ${other} есть форсированный мат в ${quantity(-played.mateIn, ["ход", "хода", "ходов"])}.`
      : `After ${played.san[0]}, ${other} has a forced mate in ${-played.mateIn}.`;
  }
  const matingLine = played?.mateIn != null && played.mateIn > 0 ? played : best;
  if (matingLine.mateIn != null && matingLine.mateIn > 0) {
    return ru
      ? `У ${side} есть мат в ${quantity(matingLine.mateIn, ["ход", "хода", "ходов"])}. Первый ход — ${matingLine.san[0]}.`
      : `${matingLine.san[0]} gives ${side} a forced mate in ${matingLine.mateIn}.`;
  }
  const flagged = analysis.quality === "inaccuracy" || analysis.quality === "mistake" || analysis.quality === "blunder";
  const mainLine = (!flagged && played) || best;
  const move = board.move(mainLine.san[0]);
  const detail = describeMove(move, ru, true);
  const mainReason = detail ? (ru ? `Ходом ${move.san} ${detail}.` : `With ${move.san}, ${detail}.`) : "";
  board.undo();
  if (flagged && played && played.san.length > 1) {
    board.move(played.san[0]);
    const reply = board.move(played.san[1]);
    const replyDetail = describeMove(reply, ru);
    // A capture immediately followed by a recapture is an exchange. Citing
    // only the first capture would suggest a piece was simply left hanging.
    const third = played.san.length > 2 ? board.move(played.san[2]) : null;
    if (reply.captured && third?.captured && reply.to === third.to) {
      const exchange = ru ? `В варианте ${played.san.join(" ")} на ${reply.to} происходит размен.`
        : `The line ${played.san.join(" ")} leads to an exchange on ${reply.to}.`;
      return [exchange, mainReason].filter(Boolean).join(" ");
    }
    if (replyDetail) {
      const consequence = ru ? `На ${played.san[0]} есть ответ ${reply.san} — ${replyDetail}.`
        : `After ${played.san[0]}, ${replyDetail} with ${reply.san}.`;
      return [consequence, mainReason].filter(Boolean).join(" ");
    }
  }
  if (mainReason) return mainReason;
  if (flagged && played && analysis.lossCp != null) {
    const amount = pawnAmount(analysis.lossCp / 100, ru);
    return ru
      ? `После ${played.san[0]} оценка позиции для ${side} ниже на ${amount}, чем после ${best.san[0]}.`
      : `After ${played.san[0]}, the position scores ${amount} lower for ${side} than after ${best.san[0]}.`;
  }
  if (mainLine.san.length > 1) return ru
    ? `После ${move.san} движок ожидает ответ ${mainLine.san[1]}.`
    : `After ${move.san}, the engine expects ${mainLine.san[1]}.`;
  return ru ? `Движок рекомендует ${best.san[0]}.` : `The engine recommends ${best.san[0]}.`;
}
