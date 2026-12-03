import assert from "node:assert/strict";
import test from "node:test";
import { PermissionsBitField, PermissionFlagsBits } from "discord.js";
import { canManageRanking } from "../src/authorization.js";

test("the server owner can publish the ranking even without a permission payload", () => {
  assert.equal(canManageRanking("owner", "owner", null), true);
});

test("members with Manage Server or Administrator can publish the ranking", () => {
  assert.equal(
    canManageRanking(
      "owner",
      "manager",
      new PermissionsBitField(PermissionFlagsBits.ManageGuild),
    ),
    true,
  );
  assert.equal(
    canManageRanking(
      "owner",
      "admin",
      new PermissionsBitField(PermissionFlagsBits.Administrator),
    ),
    true,
  );
});

test("members without either permission cannot publish the ranking", () => {
  assert.equal(canManageRanking("owner", "member", new PermissionsBitField(0n)), false);
});
