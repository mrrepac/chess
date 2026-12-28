import { App, PluginSettingTab, Setting } from "obsidian";
import type ChessBotPlugin from "./main";
import { confirm } from "./confirm";
import { describeDifficulty, describeRecord, t } from "./i18n";
import type { I18nKey } from "./i18n";
import { formatBotRating, formatRating, PROVISIONAL_GAMES } from "./rating";
import {
  clampAdaptiveThreshold, clampDifficulty, MAX_ADAPTIVE_THRESHOLD, MIN_ADAPTIVE_THRESHOLD, parseReplyDelay
} from "./types";
import type { Difficulty, LevelRecord } from "./types";

/** Spelled out per value rather than assembled from a number and a noun: the
 *  Russian side needs a different plural for each one anyway. */
function describeThreshold(games: number): string {
  return t(`threshold${clampAdaptiveThreshold(games)}` as I18nKey);
}

export class ChessSettingTab extends PluginSettingTab {
  plugin: ChessBotPlugin;

  constructor(app: App, plugin: ChessBotPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    const difficultySetting = new Setting(containerEl)
      .setName(t("setDifficulty"))
      .setDesc(describeDifficulty(this.plugin.settings.difficulty));
    difficultySetting.addSlider(slider => slider
      .setLimits(1, 10, 1)
      .setValue(this.plugin.settings.difficulty)
      .onChange(async (value) => {
        difficultySetting.setDesc(describeDifficulty(clampDifficulty(value)));
        await this.plugin.setDifficulty(clampDifficulty(value));
      }));

    new Setting(containerEl)
      .setName(t("setAdaptive"))
      .setDesc(t("setAdaptiveDesc"))
      .addToggle(toggle => toggle
        .setValue(this.plugin.settings.adaptiveDifficulty)
        .onChange(async (value) => {
          this.plugin.settings.adaptiveDifficulty = value;
          await this.plugin.saveSettings();
          this.display(); // the threshold row appears or disappears with it
        }));

    if (this.plugin.settings.adaptiveDifficulty) {
      const thresholdSetting = new Setting(containerEl)
        .setName(t("setThreshold"))
        .setDesc(describeThreshold(this.plugin.settings.adaptiveThreshold));
      thresholdSetting.addSlider(slider => slider
        .setLimits(MIN_ADAPTIVE_THRESHOLD, MAX_ADAPTIVE_THRESHOLD, 1)
        .setValue(this.plugin.settings.adaptiveThreshold)
        .onChange(async (value) => {
          const games = clampAdaptiveThreshold(value);
          this.plugin.settings.adaptiveThreshold = games;
          thresholdSetting.setDesc(describeThreshold(games));
          await this.plugin.saveSettings();
        }));
    }

    new Setting(containerEl)
      .setName(t("setColor"))
      .setDesc(t("setColorDesc"))
      .addDropdown(dropdown => dropdown
        .addOption("w", t("optWhite"))
        .addOption("b", t("optBlack"))
        .addOption("random", t("optRandom"))
        .setValue(this.plugin.settings.playerColor)
        .onChange(async (value) => {
          this.plugin.settings.playerColor = value as typeof this.plugin.settings.playerColor;
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName(t("setOrientation"))
      .setDesc(t("setOrientationDesc"))
      .addDropdown(dropdown => dropdown
        .addOption("player", t("optPlayerSide"))
        .addOption("white", t("optWhiteBottom"))
        .addOption("black", t("optBlackBottom"))
        .setValue(this.plugin.settings.boardOrientation)
        .onChange(async (value) => {
          this.plugin.settings.boardOrientation = value as typeof this.plugin.settings.boardOrientation;
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName(t("setTimeControl"))
      .setDesc(t("setTimeControlDesc"))
      .addDropdown(dropdown => dropdown
        .addOption("0", t("optNoClock"))
        .addOption("5", t("optMin5"))
        .addOption("10", t("optMin10"))
        .addOption("15", t("optMin15"))
        .addOption("30", t("optMin30"))
        .addOption("60", t("optMin60"))
        .setValue(String(this.plugin.settings.timeControlMinutes))
        .onChange(async (value) => {
          this.plugin.settings.timeControlMinutes = Number(value);
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName(t("setIncrement"))
      .setDesc(t("setIncrementDesc"))
      .addDropdown(dropdown => dropdown
        .addOption("0", t("optInc0"))
        .addOption("2", t("optInc2"))
        .addOption("3", t("optInc3"))
        .addOption("5", t("optInc5"))
        .addOption("10", t("optInc10"))
        .addOption("30", t("optInc30"))
        .setValue(String(this.plugin.settings.incrementSeconds))
        .onChange(async (value) => {
          this.plugin.settings.incrementSeconds = Number(value);
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName(t("setReplyDelay"))
      .setDesc(t("setReplyDelayDesc"))
      .addDropdown(dropdown => dropdown
        .addOption("0", t("replyImmediate"))
        .addOption("1", t("replySeconds", { seconds: 1 }))
        .addOption("1.5", t("replyOneAndHalf"))
        .addOption("3", t("replySeconds", { seconds: 3 }))
        .addOption("5", t("replySeconds", { seconds: 5 }))
        .addOption("manual", t("replyManual"))
        .setValue(String(this.plugin.settings.replyDelaySeconds))
        .onChange(async value => {
          this.plugin.settings.replyDelaySeconds = parseReplyDelay(value);
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName(t("setArrow"))
      .setDesc(t("setArrowDesc"))
      .addToggle(toggle => toggle
        .setValue(this.plugin.settings.showMoveArrow)
        .onChange(async (value) => {
          this.plugin.settings.showMoveArrow = value;
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName(t("setSounds"))
      .setDesc(t("setSoundsDesc"))
      .addToggle(toggle => toggle
        .setValue(this.plugin.settings.soundEnabled)
        .onChange(async (value) => {
          this.plugin.settings.soundEnabled = value;
          await this.plugin.saveSettings();
        }));

    const volumeSetting = new Setting(containerEl)
      .setName(t("setVolume"))
      .setDesc(`${this.plugin.settings.soundVolume}%`);
    volumeSetting.addSlider(slider => slider
        .setLimits(0, 100, 1)
        .setValue(this.plugin.settings.soundVolume)
        .onChange(async (value) => {
          this.plugin.settings.soundVolume = value;
          volumeSetting.setDesc(`${value}%`);
          await this.plugin.saveSettings();
        }));

    this.displayStats(containerEl);
  }

  /**
   * Finished games per level. Only levels that have been played are listed —
   * ten rows of zeroes would say nothing — and the tally counts the level a
   * game ended at, which is where the bot was actually playing from.
   */
  private displayStats(containerEl: HTMLElement): void {
    const stats = this.plugin.settings.levelStats;
    const levels = Object.keys(stats)
      .map(Number)
      .filter(level => Number.isInteger(level))
      .sort((a, b) => a - b) as Difficulty[];

    new Setting(containerEl).setName(t("headStats")).setHeading();

    const { playerRating, ratedGames } = this.plugin.settings;
    if (levels.length === 0 && playerRating === null) {
      containerEl.createEl("p", {
        cls: "setting-item-description",
        text: t("statsEmpty")
      });
      return;
    }

    if (playerRating !== null) {
      new Setting(containerEl)
        .setName(t("statsPlayerRating", { rating: formatRating(playerRating) }))
        .setDesc(
          ratedGames < PROVISIONAL_GAMES
            ? t("statsPlayerProvisionalDesc", { games: ratedGames, needed: PROVISIONAL_GAMES })
            : t("statsPlayerRatingDesc", { games: ratedGames })
        );
    }

    const total: LevelRecord = { wins: 0, losses: 0, draws: 0 };
    for (const level of levels) {
      const record = stats[level];
      if (!record) continue;
      total.wins += record.wins;
      total.losses += record.losses;
      total.draws += record.draws;
      new Setting(containerEl)
        .setName(t("statsLevel", { rating: formatBotRating(level) }))
        .setDesc(describeRecord(record));
    }

    if (levels.length > 1) {
      new Setting(containerEl).setName(t("statsTotal")).setDesc(describeRecord(total));
    }

    new Setting(containerEl)
      .setName(t("setReset"))
      .setDesc(t("setResetDesc"))
      .addButton(button => button
        .setButtonText(t("btnReset"))
        .setWarning()
        .onClick(async () => {
          const agreed = await confirm(
            this.app,
            t("resetStatsTitle"),
            t("resetStatsBody"),
            t("resetStatsConfirm")
          );
          if (!agreed) return;
          this.plugin.settings.levelStats = {};
          this.plugin.settings.playerRating = null;
          this.plugin.settings.ratedGames = 0;
          this.plugin.settings.coachHistory = [];
          await this.plugin.saveSettings();
          this.display();
        }));
  }
}
