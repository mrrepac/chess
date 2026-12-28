# Chess

Play chess against a built-in bot in an [Obsidian](https://obsidian.md) pane. No account, no server, no internet: the engine runs inside the plugin, and the game you left behind is still there when you come back.

Русское описание: [README.ru.md](README.ru.md)

<img src="docs/board.png" alt="The chess board in an Obsidian pane" width="440">

**Evaluation and move grades.** The bar beside the board shows the advantage in pawns. A positive score favors White. Each move gets a badge on its destination square, and both players’ latest grades stay above the board. 📖 marks a move in the opening book, ?? a blunder, and !! a brilliant tactical sacrifice. The bar follows the displayed position during review. Move grades and the bar are available with the coach turned off.

**Coach.** Choose **Turn on coach** beside the board for feedback after your moves and an automatic post-game debrief. During play, after a mistake or blunder the bot waits with your clock paused: **Try another move** restores the position before your move, **Keep my move** lets the bot reply, **Give me a hint** highlights the suggested piece, and **Show move** also marks its destination. Once a game ends, the coach estimates the rating level you played at, reports overall and per-phase accuracy (opening, middlegame, endgame), highlights what went well and what to work on with clickable move chips, and spots recurring habits across recent games.

✓ marks a good move and ✦ an excellent move close to the engine’s first choice. → marks the only legal move. ! can mark either the only move that keeps a playable position or a turning point where a player seizes a new chance after an opponent’s error. × marks a missed opportunity. Review the engine’s line to see what was available.

**Game review.** Choose **Review game** after a game ends. The local engine checks both sides’ moves. The inaccuracy, mistake, blunder and missed opportunity counts cover your moves. Select a move in a line to see the opponent’s possible reply or the engine’s alternative on the board. Assessments use a limited search depth.

## Highlights

- **Offline puzzles.** Open **Puzzles** above the board or run **Chess: Open chess puzzles** from any note. Each series draws 5 easy puzzles (rating below 1200), 4 medium (1200–1599) and 3 hard (1600+) from a 10,000-puzzle Lichess collection. The puzzle controls sit above the board. Each tier draws unsolved puzzles at random and fills any remaining slots with previously solved puzzles. The previous series is excluded. Finish all twelve without a wrong move or a revealed solution move to record a completed series and bank 22 points (1, 2 and 3 per puzzle by difficulty). A piece hint keeps the series eligible. After a mistake you can finish for practice or start a new series. Your current position, successful series and points are saved in the vault. Free training still offers filters by theme and rating. [Lichess puzzle database](https://database.lichess.org/#puzzles)

- **Practice your mistakes.** After a game, choose **Practice my mistakes** to revisit your inaccuracies, mistakes, blunders and missed opportunities. Play the engine’s move on the board, ask for a piece hint, or reveal the solution. After each position you can compare the solution with your original move.

- **Chess.com-scale bot and player ratings.** Ten bot ratings from **~250** (rank beginner) to **~1650** (solid club strength, searching up to six plies with capture extensions). Below ~750 the bot can overlook recaptures beyond its search horizon; from ~900 it uses a 54-line opening book. Finished games also maintain your own approximate Rapid rating in the vault.
- **Rating that follows your results.** Off by default. Turn it on and the bot's rating steps up or down once you win — or lose — several games in a row (one to five, your choice). Draws break the streak without changing the rating, and undoing a finished game takes the change back with it.
- **A clock, if you want one.** Five minutes to an hour, or none at all, with an optional Fischer increment of 2–30 seconds. The clock starts with *your* first move and runs only while the board is open: closing Obsidian for the night does not lose you the game.
- **An opening book.** From ~900 and up the bot can choose from 54 opening lines. When the board recognizes an opening, its name appears on its own line above the move list.
- **Move by mouse, drag, or keyboard.** Click to pick up and click to place, or drag the piece; arrow keys and Enter work the board without a mouse, and every square is labelled for screen readers.
- **It tells you why a move is illegal.** A move that cannot be played flashes the square and says what is in the way — a blocked path, a pinned piece, a king still in check — instead of quietly ignoring the click.
- **Time to read your move.** The bot searches in the background while the board holds your move and grade for 1.5 seconds. Your clock stays paused. Choose **Show bot reply** to advance early. The Chess settings let you change the pause or wait for the button on every move. The grades above the board name each player. Your piece keeps its badge after the bot replies if it is still on the board.
- **Animated moves.** Click, tap or select two squares with the keyboard and your piece slides to its destination. Dragged pieces land immediately. When castling, the king and rook slide together. You can turn off the bot’s arrow in settings. With reduced motion enabled on your device, the board shows the final position immediately.
- **Review and mark up the board.** Select a move in the move list to revisit its position. Use the arrows to step through the game or jump to the start or current position. Right-click a square to mark it, or drag with the right button to draw an arrow.
- **Personal rating and tally.** Your estimated rating and your wins, losses and draws against every bot rating you have played, on the board's tooltip, in the rating menu and in the settings.
- **Sounds** for moves, captures, check and the end of a game — synthesised, no audio files, and adjustable or off.
- **Desktop and mobile.**

## Getting started

Open the board from the crown icon in the ribbon, or from the command palette: **Open the board**.

- **Bot rating.** The button on the board's toolbar shows the bot's rating (`~250`–`~1650`). Click it to step up, use the mouse wheel to go either way, or right-click it for the whole ladder at once — along with your estimated rating and your record against each rung.
- **New game / resign.** One button, and it knows which of the two you mean: a game in progress offers to resign, a finished one deals the next. Enter starts a new game once the result is on the board.
- **Promotion.** Reaching the last rank opens a small chooser; Escape cancels the move.

The game in progress lives in the plugin's `data.json`, so it survives a restart — and syncs with your vault, if you sync that folder.

## How the bot works

Alpha-beta search with a transposition table, iterative deepening, quiescence at the leaves and a piece-square evaluation, on top of [chess.js](https://github.com/jhlywa/chess.js) for the rules. It runs in a Web Worker, so the board never freezes while the bot thinks — and it talks to chess.js through the library's internal move generator rather than `moves({ verbose: true })`, which costs about 35× more per node and is what used to hold the search down to two plies at every level.

## Credits

The plugin uses Jeff Hlywa’s chess.js library for the rules of play. [Third-party notices](THIRD_PARTY_NOTICES.md).

## License

The plugin code and the original SVG pieces drawn for its wooden board are available under the [MIT License](LICENSE).
