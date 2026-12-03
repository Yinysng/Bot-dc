import { PermissionFlagsBits } from "discord.js";
import type { PermissionsBitField } from "discord.js";

export function canManageRanking(
  guildOwnerId: string,
  userId: string,
  permissions: Readonly<PermissionsBitField> | null,
): boolean {
  return (
    guildOwnerId === userId ||
    Boolean(
      permissions?.has(PermissionFlagsBits.ManageGuild) ||
        permissions?.has(PermissionFlagsBits.Administrator),
    )
  );
}
