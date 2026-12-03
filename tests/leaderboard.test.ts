import assert from "node:assert/strict";
import test from "node:test";
import { StatsDatabase } from "../src/database.js";
import {
  createBoardPayload,
  createEmptyBoardState,
  getPeriodWinner,
} from "../src/leaderboard.js";
import { getPeriodRange } from "../src/metrics.js";

test("ranks game time and distinct games within the selected period", () => {
  const database = new StatsDatabase(":memory:");
  const now = Date.parse("2026-12-02T13:00:00.000Z");
  const profiles = new Map([
    ["alpha", { displayName: "Alpha", avatarUrl: "https://cdn.example/alpha.png" }],
    ["beta", { displayName: "Beta", avatarUrl: "https://cdn.example/beta.png" }],
  ]);
  try {
    database.syncSessions("guild", "alpha", "game", ["Minecraft"], now - 120_000);
    database.syncSessions("guild", "alpha", "game", ["Terraria"], now - 60_000);
    database.syncSessions("guild", "alpha", "game", [], now);
    database.syncSessions("guild", "beta", "game", ["Minecraft"], now - 30_000);
    database.syncSessions("guild", "beta", "game", [], now);
    for (const [userId, duration] of [
      ["gamma", 20_000] as const,
      ["delta", 10_000] as const,
      ["epsilon", 5_000] as const,
      ["zeta", 1_000] as const,
    ]) {
      database.syncSessions("guild", userId, "game", ["Minecraft"], now - duration);
      database.syncSessions("guild", userId, "game", [], now);
    }

    const timeBoard = createBoardPayload(
      database,
      "guild",
      createEmptyBoardState(),
      now,
      profiles,
    );
    const timeDescription = JSON.stringify(timeBoard.embeds);
    assert.match(timeDescription, /🥇 1º lugar · Alpha/);
    assert.match(timeDescription, /🥈 2º lugar · Beta/);
    assert.match(timeDescription, /⭐ 4º lugar/);
    assert.match(timeDescription, /✨ 5º lugar/);
    assert.match(timeDescription, /Outras posições/);
    assert.match(timeDescription, /<@zeta>/);
    assert.match(timeDescription, /<@alpha>/);
    assert.match(timeDescription, /<@beta>/);
    assert.match(timeDescription, /\*\*2 min\*\*/);
    assert.match(timeDescription, /menos de 1 min/);
    assert.match(timeDescription, /https:\/\/cdn\.example\/alpha\.png/);

    const filteredBoard = createBoardPayload(
      database,
      "guild",
      { ...createEmptyBoardState(), game: "Minecraft" },
      now,
      profiles,
    );
    const filteredDescription = JSON.stringify(filteredBoard.embeds);
    assert.match(filteredDescription, /<@alpha>/);
    assert.match(filteredDescription, /<@beta>/);
    assert.match(filteredDescription, /\*\*1 min\*\*/);
    assert.match(filteredDescription, /menos de 1 min/);

    const gameState = { ...createEmptyBoardState(), metric: "games_played" as const };
    const gameBoard = createBoardPayload(database, "guild", gameState, now, profiles);
    const gameDescription = JSON.stringify(gameBoard.embeds);
    assert.match(gameDescription, /<@alpha>/);
    assert.match(gameDescription, /<@beta>/);
    assert.match(gameDescription, /\*\*2 jogos\*\*/);
    assert.match(gameDescription, /\*\*1 jogo\*\*/);

    const excludedBoard = createBoardPayload(
      database,
      "guild",
      createEmptyBoardState(),
      now,
      profiles,
      new Set(["alpha"]),
    );
    const excludedDescription = JSON.stringify(excludedBoard.embeds);
    assert.doesNotMatch(excludedDescription, /<@alpha>/);
    assert.match(excludedDescription, /🥇 1º lugar · Beta/);

    const winner = getPeriodWinner(
      database,
      "guild",
      "game_time",
      "week",
      getPeriodRange("week", now).start,
    );
    assert.equal(winner?.userId, "alpha");
    assert.equal(winner?.score, 120_000);

    const previousWeek = getPeriodRange("week", now - 7 * 24 * 60 * 60 * 1_000);
    database.syncSessions(
      "guild",
      "previous-week-winner",
      "game",
      ["Minecraft"],
      previousWeek.start + 10_000,
    );
    database.syncSessions(
      "guild",
      "previous-week-winner",
      "game",
      [],
      previousWeek.end - 10_000,
    );
    const previousWinner = getPeriodWinner(
      database,
      "guild",
      "game_time",
      "week",
      previousWeek.start,
    );
    assert.equal(previousWinner?.userId, "previous-week-winner");
    assert.equal(previousWinner?.score, previousWeek.end - previousWeek.start - 20_000);
  } finally {
    database.close();
  }
});
