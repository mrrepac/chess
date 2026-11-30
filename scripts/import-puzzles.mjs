// Node 22.15+ (native Zstandard). Fetch independent chunks of the official CC0
// export until every slot is filled. A local copy of the same archive or its
// required prefix produces the identical catalog.
//   node scripts/import-puzzles.mjs [path/to/lichess_db_puzzle.csv.zst]
import { createHash, randomUUID } from "node:crypto";
import { open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import * as zlib from "node:zlib";
import { Chess } from "chess.js";

const source = "https://database.lichess.org/lichess_db_puzzle.csv.zst";
const destination = new URL("../src/puzzle-data.json", import.meta.url);
export const themes = ["mateIn1", "mateIn2", "mateIn3", "fork", "pin", "skewer", "discoveredAttack", "deflection", "promotion", "hangingPiece"];
const ratingBounds = [1000, 1400, 1800, 2100, 2700];
// Each theme is stratified by side and rating. At high ratings one-move
// mates are scarce, so give beginners those slots.
const legacyGoals = { standard: [30, 35, 27, 18, 10], mateIn1: [45, 37, 28, 10, 0] };
const goals = { standard: [125, 145, 110, 75, 45], mateIn1: [190, 155, 128, 27, 0] };
const legacySize = 2400;
const catalogSize = 10000;
const originalFrameDigest = "11609fc3f4cde90aadb4d7a027305544af55cd0086fbda18fb46ba960070e77f";
const originalExerciseDigest = "30263d1e244d300f820d30a79bcba80049e3ecd6effca7b44c7e83c122f7cc7b";

async function readBytes(filename, offset, length) {
  if (filename) {
    const file = await open(filename);
    try {
      const bytes = Buffer.alloc(length);
      const { bytesRead } = await file.read(bytes, 0, length, offset);
      if (bytesRead !== length) throw Error(`The archive contains too few bytes at offset ${offset}`);
      return bytes;
    } finally {
      await file.close();
    }
  }
  const response = await fetch(source, {
    headers: { Range: `bytes=${offset}-${offset + length - 1}` }, signal: AbortSignal.timeout(120_000)
  });
  if (response.status !== 206 || Number(response.headers.get("content-length")) !== length) {
    await response.body?.cancel();
    throw Error(`Expected a ${length}-byte HTTP range, received ${response.status}`);
  }
  return Buffer.from(await response.arrayBuffer());
}

function playUci(board, uci) {
  if (!/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(uci)) throw Error(`Invalid UCI move ${uci}`);
  board.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
}

function positionKey(fen) {
  return fen.split(" ").slice(0, 4).join(" ");
}

// Also used by the offline regression suite. Replaying from the bundled FEN
// catches a misplaced setup move and checks turn, castling and promotion.
export function verifyCatalog(catalog) {
  const ids = new Set();
  const positions = new Set();
  for (const [id, fen, solution, rating, tags] of catalog) {
    try {
      if (!/^[a-zA-Z0-9]{5}$/.test(id) || ids.has(id)) throw Error("invalid or repeated puzzle ID");
      if (!Number.isInteger(rating) || rating <= 0) throw Error("invalid rating");
      const motifs = tags.split(" ");
      if (!motifs.every(theme => themes.includes(theme)) || new Set(motifs).size !== motifs.length) throw Error("invalid themes");
      const board = new Chess(fen);
      const key = positionKey(board.fen());
      if (positions.has(key)) throw Error("duplicate starting position");
      ids.add(id);
      positions.add(key);
      const moves = solution.split(" ");
      if (moves.length % 2 !== 1) throw Error("the line must finish on the solver's move");
      for (const uci of moves) playUci(board, uci);
      for (const motif of motifs.filter(t => t.startsWith("mateIn"))) {
        if (moves.length !== Number(motif.slice(6)) * 2 - 1 || !board.isCheckmate()) {
          throw Error(`line does not deliver ${motif}`);
        }
      }
    } catch (error) {
      throw Error(`${id}: ${error.message}`);
    }
  }
}

function addRows(rows, catalog, target, total) {
  const counts = new Map();
  const positions = new Set();
  const ids = new Set();
  for (const [id, fen, , rating, tags] of catalog) {
    const band = ratingBounds.findIndex(bound => rating <= bound);
    const bucket = `${tags.split(" ")[0]}/${fen.split(" ")[1]}/${band}`;
    ids.add(id);
    positions.add(positionKey(fen));
    counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
  }
  // All selected fields precede GameUrl and their formats contain no commas.
  for (const row of rows) {
    const [id, before, line, rawRating, rd, popularity, plays, rawThemes] = row.split(",", 8);
    if (ids.has(id)) continue;
    const rating = Number(rawRating);
    const band = ratingBounds.findIndex(bound => rating <= bound);
    if (band < 0 || Number(rd) > 100 || Number(popularity) < 85 || Number(plays) < 100) continue;
    const tags = rawThemes.split(" ").filter(t => themes.includes(t));
    const solver = before.split(" ")[1] === "w" ? "b" : "w";
    const slots = tags.map(theme => {
      const bucket = `${theme}/${solver}/${band}`;
      const used = counts.get(bucket) ?? 0;
      const limit = (theme === "mateIn1" ? target.mateIn1 : target.standard)[band];
      return { theme, bucket, used, limit };
    }).filter(slot => slot.used < slot.limit);
    if (!slots.length) continue;
    const [setup, ...moves] = line.split(" ");
    if (moves.length > 11) continue;
    const board = new Chess(before);
    playUci(board, setup);
    const fen = board.fen();
    const key = positionKey(fen);
    if (positions.has(key)) continue;
    // Where motifs overlap, fill the less-represented matching slot first.
    const slot = slots.sort((a, b) => a.used / a.limit - b.used / b.limit)[0];
    positions.add(key);
    ids.add(id);
    counts.set(slot.bucket, slot.used + 1);
    catalog.push([id, fen, moves.join(" "), rating, [slot.theme, ...tags.filter(t => t !== slot.theme)].join(" ")]);
    if (catalog.length === total) break;
  }
}

function interleave(catalog) {
  const groups = themes.map(theme => {
    const group = catalog.filter(row => row[4].split(" ")[0] === theme);
    const firstEasy = group.findIndex(row => row[3] <= 1000);
    if (firstEasy > 0) group.unshift(...group.splice(firstEasy, 1));
    return group;
  });
  return groups[0].flatMap((_, i) => groups.map(group => group[i]));
}

async function readFrame(filename, offset, carry) {
  // The Lichess archive uses pzstd. Its 12-byte skippable header gives the
  // exact size of the following Zstandard frame, so no partial file is decoded.
  const header = await readBytes(filename, offset, 12);
  const size = header.readUInt32LE(8);
  if (header.readUInt32LE(0) !== 0x184d2a50 || header.readUInt32LE(4) !== 4 || size < 1 || size > 32 * 1024 * 1024) {
    throw Error("Unrecognized Lichess archive framing");
  }
  const compressed = await readBytes(filename, offset + 12, size);
  const csv = carry + zlib.zstdDecompressSync(compressed, { maxOutputLength: 128 * 1024 * 1024 }).toString("utf8");
  const end = csv.lastIndexOf("\n");
  const rows = csv.slice(0, end).split(/\r?\n/);
  if (offset === 0 && !rows.shift()?.startsWith("PuzzleId,FEN,Moves,Rating,RatingDeviation,Popularity,NbPlays,Themes,")) {
    throw Error("Unrecognized Lichess puzzle CSV header");
  }
  return { rows, carry: csv.slice(end + 1), nextOffset: offset + size + 12,
    digest: createHash("sha256").update(header).update(compressed).digest("hex") };
}

async function initialExercises(frame) {
  let legacy;
  if (frame.digest === originalFrameDigest) {
    const selected = [];
    addRows(frame.rows, selected, legacyGoals, legacySize);
    legacy = interleave(selected);
  } else {
    // Lichess updates ratings, tags and even the published puzzle pool. Keep
    // the shipped original exercises when rebuilding from a newer snapshot.
    legacy = JSON.parse(await readFile(destination, "utf8")).slice(0, legacySize);
  }
  const exercises = JSON.stringify(legacy.map(row => row.slice(0, 3)));
  if (createHash("sha256").update(exercises).digest("hex") !== originalExerciseDigest) {
    throw Error("The original 2400 puzzle IDs, positions or solutions no longer match");
  }
  return legacy;
}

async function main(filename) {
  let frame = await readFrame(filename, 0, "");
  const legacy = await initialExercises(frame);
  const selected = [...legacy];
  for (;;) {
    addRows(frame.rows, selected, goals, catalogSize);
    if (selected.length === catalogSize) break;
    frame = await readFrame(filename, frame.nextOffset, frame.carry);
  }
  const catalog = [...legacy, ...interleave(selected.slice(legacySize))];
  verifyCatalog(catalog);
  const temporary = new URL(`puzzle-data-${randomUUID()}.tmp`, destination);
  try {
    await writeFile(temporary, `[\n${catalog.map(row => JSON.stringify(row)).join(",\n")}\n]\n`);
    await rename(temporary, destination);
  } finally {
    await rm(temporary, { force: true });
  }
  console.log(`Saved ${catalog.length} puzzles using the first ${frame.nextOffset} bytes of the archive.`);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await main(process.argv[2]);
}
