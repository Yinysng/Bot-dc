import { createHash } from "node:crypto";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  type MessageActionRowComponentBuilder,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
} from "discord.js";
import type { MessageCreateOptions, MessageEditOptions } from "discord.js";
import type { ActivitySession, StatsDatabase } from "./database.js";
import { formatDuration, getPeriodRange } from "./metrics.js";
import type { Period, RankingMetric } from "./metrics.js";

export type Metric = RankingMetric;

export interface BoardState {
  metric: Metric;
  period: Period;
  game: string;
  page: number;
}

export const defaultBoardState: BoardState = {
  metric: "game_time",
  period: "week",
  game: "all",
  page: 0,
};

export const metricLabels: Record<Metric, string> = {
  game_time: "Tempo em jogos",
  games_played: "Jogos diferentes",
  voice_time: "Tempo em call",
  words: "Palavras escritas",
};
const pageSize = 10;

export function getGameOptionValue(name: string): string {
  const encoded = `game:${Buffer.from(name).toString("base64url")}`;
  return encoded.length <= 100
    ? encoded
    : `hash:${createHash("sha256").update(name).digest("hex")}`;
}

interface RankedUser {
  userId: string;
  score: number;
}

export interface BoardProfile {
  displayName: string;
  avatarUrl: string;
}

function getSessionDuration(session: ActivitySession, start: number, end: number, now: number): number {
  const clippedStart = Math.max(session.startedAt, start);
  const clippedEnd = Math.min(session.endedAt ?? now, end, now);
  return Math.max(0, clippedEnd - clippedStart);
}

function getRanking(
  database: StatsDatabase,
  guildId: string,
  state: BoardState,
  now: number,
  excludedUserIds: ReadonlySet<string>,
  rangeOverride?: ReturnType<typeof getPeriodRange>,
): { users: RankedUser[]; periodLabel: string } {
  const range = rangeOverride ?? getPeriodRange(state.period, now);
  let users: RankedUser[];

  if (state.metric === "words") {
    users = database
      .getWordScores(guildId, range.start, range.end)
      .map((row) => ({ userId: row.userId, score: row.wordCount }));
  } else {
    const kind = state.metric === "voice_time" ? "voice" : "game";
    const sessions = database.getSessions(guildId, kind, range.start, range.end);
    if (state.metric === "games_played") {
      const gamesByUser = new Map<string, Set<string>>();
      for (const session of sessions) {
        if (state.game !== "all" && session.label !== state.game) continue;
        const games = gamesByUser.get(session.userId) ?? new Set<string>();
        games.add(session.label.toLocaleLowerCase("pt-BR"));
        gamesByUser.set(session.userId, games);
      }
      users = [...gamesByUser.entries()].map(([userId, games]) => ({
        userId,
        score: games.size,
      }));
    } else {
      const scoreByUser = new Map<string, number>();
      for (const session of sessions) {
        if (kind === "game" && state.game !== "all" && session.label !== state.game) {
          continue;
        }
        const previous = scoreByUser.get(session.userId) ?? 0;
        scoreByUser.set(
          session.userId,
          previous + getSessionDuration(session, range.start, range.end, now),
        );
      }
      users = [...scoreByUser.entries()].map(([userId, score]) => ({ userId, score }));
    }
  }

  users = users
    .filter((user) => user.score > 0 && !excludedUserIds.has(user.userId))
    .sort((left, right) => right.score - left.score || left.userId.localeCompare(right.userId));
  return { users, periodLabel: range.label };
}

export interface PeriodWinner {
  userId: string;
  score: number;
  periodLabel: string;
}

export function getPeriodWinner(
  database: StatsDatabase,
  guildId: string,
  metric: Metric,
  period: Period,
  periodStart: number,
  excludedUserIds: ReadonlySet<string> = new Set(),
): PeriodWinner | undefined {
  const range = getPeriodRange(period, periodStart);
  const state: BoardState = { metric, period, game: "all", page: 0 };
  const ranking = getRanking(database, guildId, state, range.end, excludedUserIds, range);
  const winner = ranking.users[0];
  return winner ? { ...winner, periodLabel: range.label } : undefined;
}

function getPageData(
  database: StatsDatabase,
  guildId: string,
  inputState: BoardState,
  now: number,
  excludedUserIds: ReadonlySet<string>,
) {
  const state = { ...inputState };
  const { users, periodLabel } = getRanking(
    database,
    guildId,
    state,
    now,
    excludedUserIds,
  );
  const maxPage = Math.max(0, Math.ceil(users.length / pageSize) - 1);
  state.page = Math.min(Math.max(0, state.page), maxPage);
  const visibleUsers = users.slice(state.page * pageSize, (state.page + 1) * pageSize);
  return { state, users, visibleUsers, periodLabel, maxPage };
}

export function getHighlightedUserIds(
  database: StatsDatabase,
  guildId: string,
  state: BoardState,
  now = Date.now(),
  excludedUserIds: ReadonlySet<string> = new Set(),
): string[] {
  const page = getPageData(database, guildId, state, now, excludedUserIds);
  return page.state.page === 0
    ? page.users.slice(0, 5).map((user) => user.userId)
    : [];
}

function formatScore(metric: Metric, score: number): string {
  if (metric === "game_time" || metric === "voice_time") return formatDuration(score);
  if (metric === "games_played") return `${score} ${score === 1 ? "jogo" : "jogos"}`;
  return `${score} ${score === 1 ? "palavra" : "palavras"}`;
}

export function createBoardPayload(
  database: StatsDatabase,
  guildId: string,
  inputState: BoardState,
  now = Date.now(),
  profiles: ReadonlyMap<string, BoardProfile> = new Map(),
  excludedUserIds: ReadonlySet<string> = new Set(),
): MessageCreateOptions & MessageEditOptions {
  const { state, visibleUsers, periodLabel, maxPage } = getPageData(
    database,
    guildId,
    inputState,
    now,
    excludedUserIds,
  );
  const gameFilter = state.metric === "game_time" || state.metric === "games_played";
  const gameNames = database.getGameNames(guildId).slice(0, 24);
  const selectedGameName =
    state.game === "all" ? "Todos os jogos" : state.game;
  const otherUsers = visibleUsers.filter(
    (_user, index) => state.page * pageSize + index >= 5,
  );

  const header = new EmbedBuilder()
    .setColor(0x552583)
    .setTitle(`🏆 Ranking — ${metricLabels[state.metric]}`)
    .setDescription(
      [
        `**Período:** ${state.period === "week" ? "Semanal" : "Mensal"} · ${periodLabel}`,
        ...(gameFilter ? [`**Jogo:** ${selectedGameName}`] : []),
        "",
        visibleUsers.length ? "Destaques do ranking:" : "Ainda não há dados para este filtro.",
      ].join("\n"),
    )
    .setFooter({
      text: `Página ${state.page + 1}/${maxPage + 1} · Atualização automática a cada minuto`,
    })
    .setTimestamp(new Date(now));
  const embeds = [header];

  for (const [index, user] of visibleUsers.entries()) {
    const rank = state.page * pageSize + index + 1;
    if (rank > 5) continue;

    const profile = profiles.get(user.userId);
    const medal = ["🥇", "🥈", "🥉", "⭐", "✨"][rank - 1];
    const color = [0xd4af37, 0xbfc7d5, 0xcd7f32, 0x7651a8, 0xc49b27][rank - 1];
    const card = new EmbedBuilder()
      .setColor(color)
      .setAuthor({
        name: `${medal} ${rank}º lugar${profile ? ` · ${profile.displayName}` : ""}`,
        ...(profile ? { iconURL: profile.avatarUrl } : {}),
      })
      .setDescription(
        `<@${user.userId}>\n**${formatScore(state.metric, user.score)}**`,
      );
    if (profile) card.setThumbnail(profile.avatarUrl);
    embeds.push(card);
  }

  if (otherUsers.length > 0) {
    const firstRank = state.page * pageSize + visibleUsers.length - otherUsers.length + 1;
    const otherRanks = otherUsers.map(
      (user, index) =>
        `**${firstRank + index}.** <@${user.userId}> — ${formatScore(state.metric, user.score)}`,
    );
    embeds.push(
      new EmbedBuilder()
        .setColor(0x7651a8)
        .setTitle("Outras posições")
        .setDescription(otherRanks.join("\n")),
    );
  }

  const metricSelect = new StringSelectMenuBuilder()
    .setCustomId("lb:metric")
    .setPlaceholder("Escolher ranking")
    .addOptions(
      (Object.entries(metricLabels) as Array<[Metric, string]>).map(([value, label]) =>
        new StringSelectMenuOptionBuilder()
          .setLabel(label)
          .setValue(value)
          .setDefault(state.metric === value),
      ),
    );
  const periodSelect = new StringSelectMenuBuilder()
    .setCustomId("lb:period")
    .setPlaceholder("Escolher período")
    .addOptions(
      new StringSelectMenuOptionBuilder()
        .setLabel("Semanal")
        .setValue("week")
        .setDefault(state.period === "week"),
      new StringSelectMenuOptionBuilder()
        .setLabel("Mensal")
        .setValue("month")
        .setDefault(state.period === "month"),
    );
  const rows: Array<ActionRowBuilder<MessageActionRowComponentBuilder>> = [
    new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(metricSelect),
    new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(periodSelect),
  ];

  if (gameFilter) {
    const gameSelect = new StringSelectMenuBuilder()
      .setCustomId("lb:game")
      .setPlaceholder("Filtrar por jogo")
      .addOptions(
        new StringSelectMenuOptionBuilder()
          .setLabel("Todos os jogos")
          .setValue("all")
          .setDefault(state.game === "all"),
        ...gameNames.map((name) =>
          new StringSelectMenuOptionBuilder()
            .setLabel(Array.from(name).slice(0, 100).join(""))
            .setValue(getGameOptionValue(name))
            .setDefault(state.game === name),
        ),
      );
    rows.push(new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(gameSelect));
  }

  const buttons = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId("lb:prev")
      .setLabel("Anterior")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(state.page === 0),
    new ButtonBuilder()
      .setCustomId("lb:next")
      .setLabel("Próxima")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(state.page >= maxPage),
  );
  rows.push(buttons);

  return { embeds, components: rows };
}

export function createEmptyBoardState(): BoardState {
  return { ...defaultBoardState };
}

export function isMetric(value: string): value is Metric {
  return Object.hasOwn(metricLabels, value);
}
