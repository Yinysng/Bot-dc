import assert from "node:assert/strict";
import test from "node:test";
import {
  createNotificationRolePanelPayload,
  createWinnerAnnouncementPayload,
  createVoteComponents,
} from "../src/announcement-ui.js";

test("winner announcement mentions the opt-in role and includes vote controls", () => {
  const payload = createWinnerAnnouncementPayload({
    metric: "words",
    period: "month",
    periodLabel: "Dezembro de 2026",
    winner: { userId: "winner", score: 123, periodLabel: "Dezembro de 2026" },
    notifyRoleId: "role-id",
    votes: { up: 2, down: 1 },
  });

  assert.equal(payload.content, "<@&role-id>");
  assert.deepEqual(payload.allowedMentions?.roles, ["role-id"]);
  const serialized = JSON.stringify(payload);
  assert.match(serialized, /Ganhador do mês/);
  assert.match(serialized, /123 palavras/);
  assert.match(serialized, /👍 2/);
  assert.match(serialized, /👎 1/);
  assert.match(serialized, /announcement-vote:up/);
  assert.match(serialized, /announcement-vote:down/);
});

test("notification panel asks users to toggle the role", () => {
  const payload = createNotificationRolePanelPayload("role-id");
  const serialized = JSON.stringify(payload);
  assert.match(serialized, /<@&role-id>/);
  assert.match(serialized, /notification-role:toggle/);
  const voteComponents = JSON.stringify(createVoteComponents({ up: 0, down: 0 }));
  assert.match(voteComponents, /announcement-vote:up/);
  assert.match(voteComponents, /announcement-vote:down/);
});
