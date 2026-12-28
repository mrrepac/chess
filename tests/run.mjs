import engine from "./engine.test.mjs";
import smoke from "./smoke.test.mjs";
import controller from "./controller.test.mjs";
import boardInput from "./board-input.test.mjs";
import boardAnalysis from "./board-analysis.test.mjs";
import analysisClient from "./analysis-client.test.mjs";
import gameReview from "./game-review.test.mjs";
import gameCoach from "./game-coach.test.mjs";
import ratingSummary from "./rating-summary.test.mjs";
import puzzleMode from "./puzzle-mode.test.mjs";
import puzzleData from "./puzzle-data.test.mjs";
import puzzleSeries from "./puzzle-series.test.mjs";
import sound from "./sound.test.mjs";

const suites = [engine, controller, boardInput, analysisClient, boardAnalysis, gameCoach, gameReview, ratingSummary, puzzleData, puzzleSeries, puzzleMode, sound, smoke];

let ok = true;
for (const runSuite of suites) {
  try {
    const passed = await runSuite();
    ok = passed && ok;
  } catch (e) {
    console.log(`\n  CRASH  ${e?.stack ?? e}`);
    ok = false;
  }
}

console.log(ok ? "\nall checks passed\n" : "\nsome checks failed\n");
process.exit(ok ? 0 : 1);
