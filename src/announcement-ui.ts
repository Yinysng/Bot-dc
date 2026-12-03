import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
} from "discord.js";
import type { MessageCreateOptions, MessageEditOptions } from "discord.js";
import type { Period, RankingMetric } from "./metrics.js";
import { formatDuration } from "./metrics.js";
import type { PeriodWinner } from "./leaderboard.js";
import { metricLabels } from "./leaderboard.js";

export interface AnnouncementProfile {
  displayName: string;
  avatarUrl: string;
}

export interface VoteCounts {
  up: number;
  down: number;
}

export function createVoteComponents(
  counts: VoteCounts,
): ActionRowBuilder<ButtonBuilder>[] {
  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId("announcement-vote:up")
        .setLabel(`👍 ${counts.up}`)
        .setStyle(ButtonStyle.Success),
      new ButtonBuilder()
        .setCustomId("announcement-vote:down")
        .setLabel(`👎 ${counts.down}`)
        .setStyle(ButtonStyle.Secondary),
    ),
  ];
}

export function createWinnerAnnouncementPayload(options: {
  metric: RankingMetric;
  period: Period;
  periodLabel: string;
  winner: PeriodWinner;
  profile?: AnnouncementProfile;
  notifyRoleId?: string;
  votes?: VoteCounts;
}): MessageCreateOptions {
  const { metric, period, periodLabel, winner, profile, notifyRoleId } = options;
  const unit =
    metric === "game_time" || metric === "voice_time"
      ? formatDuration(winner.score)
      : metric === "games_played"
        ? `${winner.score} ${winner.score === 1 ? "jogo" : "jogos"}`
        : `${winner.score} ${winner.score === 1 ? "palavra" : "palavras"}`;
  const embed = new EmbedBuilder()
    .setColor(0xd4af37)
    .setTitle(`🏆 Ganhador${period === "week" ? " semanal" : " do mês"}`)
    .setDescription(
      [
        `**Categoria:** ${metricLabels[metric]}`,
        `**Período:** ${periodLabel}`,
        "",
        `🥇 <@${winner.userId}>`,
        `**Resultado:** ${unit}`,
      ].join("\n"),
    )
    .setFooter({ text: "Vote no resultado abaixo. Este anúncio será apagado após 24 horas." })
    .setTimestamp(new Date());

  if (profile) {
    embed.setAuthor({ name: profile.displayName, iconURL: profile.avatarUrl });
    embed.setThumbnail(profile.avatarUrl);
  }

  return {
    content: notifyRoleId ? `<@&${notifyRoleId}>` : undefined,
    embeds: [embed],
    components: createVoteComponents(options.votes ?? { up: 0, down: 0 }),
    allowedMentions: { roles: notifyRoleId ? [notifyRoleId] : [] },
  };
}

export function createNotificationRolePanelPayload(
  roleId: string,
): MessageCreateOptions & MessageEditOptions {
  const embed = new EmbedBuilder()
    .setColor(0x7651a8)
    .setTitle("🔔 Notificações dos rankings")
    .setDescription(
      `Clique no botão abaixo para receber ou deixar de receber anúncios dos ganhadores.\n\nCargo: <@&${roleId}>`,
    )
    .setFooter({ text: "Sua escolha pode ser alterada a qualquer momento." });
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId("notification-role:toggle")
      .setLabel("Ativar / retirar notificações")
      .setStyle(ButtonStyle.Primary),
  );
  return {
    embeds: [embed],
    components: [row],
    allowedMentions: { parse: [] },
  };
}
