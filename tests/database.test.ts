import assert from "node:assert/strict";
import test from "node:test";
import { StatsDatabase } from "../src/database.js";

test("only scores a message after three seconds since the user's previous message", () => {
  const database = new StatsDatabase(":memory:");
  try {
    assert.equal(database.recordMessage("guild", "user", 1_000, 2), true);
    assert.equal(database.recordMessage("guild", "user", 3_999, 3), false);
    assert.equal(database.recordMessage("guild", "user", 7_000, 1), true);
    assert.deepEqual(database.getWordScores("guild", 0, 10_000), [
      { userId: "user", wordCount: 3 },
    ]);
  } finally {
    database.close();
  }
});

test("stores multiple excluded roles independently for each server", () => {
  const database = new StatsDatabase(":memory:");
  try {
    assert.equal(database.addExcludedRole("guild-a", "role-1", "admin"), true);
    assert.equal(database.addExcludedRole("guild-a", "role-2", "admin"), true);
    assert.equal(database.addExcludedRole("guild-a", "role-1", "admin"), false);
    assert.deepEqual(database.getExcludedRoleIds("guild-a"), ["role-1", "role-2"]);
    assert.deepEqual(database.getExcludedRoleIds("guild-b"), []);
    assert.equal(database.removeExcludedRole("guild-a", "role-1"), true);
    assert.equal(database.removeExcludedRole("guild-a", "role-1"), false);
    assert.deepEqual(database.getExcludedRoleIds("guild-a"), ["role-2"]);
  } finally {
    database.close();
  }
});

test("stores per-category announcement channels and notification role", () => {
  const database = new StatsDatabase(":memory:");
  try {
    database.setAnnouncementChannel("guild-a", "game_time", "channel-1");
    database.setAnnouncementChannel("guild-a", "words", "channel-2");
    database.setAnnouncementChannel("guild-a", "game_time", "channel-3");
    database.setAnnouncementRole("guild-a", "role-1");

    assert.deepEqual(database.getAnnouncementChannels("guild-a"), [
      { metric: "game_time", channelId: "channel-3" },
      { metric: "words", channelId: "channel-2" },
    ]);
    assert.equal(database.getAnnouncementRole("guild-a"), "role-1");

    database.removeAnnouncementChannel("guild-a", "words");
    database.setAnnouncementRole("guild-a", null);
    assert.deepEqual(database.getAnnouncementChannels("guild-a"), [
      { metric: "game_time", channelId: "channel-3" },
    ]);
    assert.equal(database.getAnnouncementRole("guild-a"), undefined);
  } finally {
    database.close();
  }
});

test("queues announcements once, tracks votes, and schedules deletion", () => {
  const database = new StatsDatabase(":memory:");
  try {
    database.queueAnnouncement("guild", "words", "week", 10_000, "channel");
    database.queueAnnouncement("guild", "words", "week", 10_000, "channel");
    const [job] = database.getPendingAnnouncements();
    assert.ok(job);
    assert.equal(job.guildId, "guild");

    database.setAnnouncementPosted(job.id, "message", 11_000, 20_000);
    assert.deepEqual(database.getAnnouncementVoteCounts("message"), { up: 0, down: 0 });
    database.toggleAnnouncementVote("message", "user", 1);
    assert.deepEqual(database.getAnnouncementVoteCounts("message"), { up: 1, down: 0 });
    database.toggleAnnouncementVote("message", "user", -1);
    assert.deepEqual(database.getAnnouncementVoteCounts("message"), { up: 0, down: 1 });
    database.toggleAnnouncementVote("message", "user", -1);
    assert.deepEqual(database.getAnnouncementVoteCounts("message"), { up: 0, down: 0 });

    assert.deepEqual(database.getAnnouncementsDueForDeletion(19_999), []);
    assert.deepEqual(database.getAnnouncementsDueForDeletion(20_000), [
      { id: job.id, guildId: "guild", channelId: "channel", messageId: "message" },
    ]);
    database.toggleAnnouncementVote("message", "user", 1);
    database.markAnnouncementDeleted(job.id, 20_001);
    assert.deepEqual(database.getAnnouncementsDueForDeletion(30_000), []);
    assert.deepEqual(database.getAnnouncementVoteCounts("message"), { up: 0, down: 0 });
  } finally {
    database.close();
  }
});
