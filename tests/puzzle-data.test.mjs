import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { themes, verifyCatalog } from "../scripts/import-puzzles.mjs";
import { suite } from "./harness.mjs";

export default async function run() {
  const s = suite("offline puzzle catalog");
  const catalog = JSON.parse(await readFile(new URL("../src/puzzle-data.json", import.meta.url), "utf8"));
  s.check("every stored line is legal, every tagged mate ends on the specified move, and positions are unique", () => {
    assert.equal(catalog.length, 10000);
    verifyCatalog(catalog);
    return true;
  });
  s.check("the original 2400 exercises retain their IDs, positions, solutions and order", () => {
    const originalExercises = catalog.slice(0, 2400).map(row => row.slice(0, 3));
    const digest = createHash("sha256").update(JSON.stringify(originalExercises)).digest("hex");
    assert.equal(digest, "30263d1e244d300f820d30a79bcba80049e3ecd6effca7b44c7e83c122f7cc7b");
    return true;
  });
  s.check("new learners start with a mix of motifs, and each theme has material for both colors and several levels", () => {
    const primary = row => row[4].split(" ")[0];
    const firstRound = catalog.slice(0, themes.length);
    assert.deepEqual(new Set(firstRound.map(primary)), new Set(themes));
    assert.ok(firstRound.every(row => row[3] <= 1200));
    for (const theme of themes) {
      const group = catalog.filter(row => primary(row) === theme);
      for (const color of ["w", "b"]) {
        const ratings = group.filter(row => row[1].split(" ")[1] === color).map(row => row[3]);
        assert.equal(ratings.length, 500, `${theme} as ${color}`);
        assert.ok(ratings.some(r => r <= 1000) && ratings.some(r => r >= 1800), `${theme} as ${color}`);
      }
    }
    return true;
  });
  return s.report();
}
