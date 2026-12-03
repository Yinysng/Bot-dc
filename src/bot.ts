import {
  ActivityType,
  ChannelType,
  Client,
  GatewayIntentBits,
  PermissionFlagsBits,
  RESTJSONErrorCodes,
  TextChannel,
} from "discord.js";
import type {
  Guild,
  GuildMember,
  Interaction,
  Message,
} from "discord.js";
import {
  createNotificationRolePanelPayload,
  createVoteComponents,
  createWinnerAnnouncementPayload,
} from "./announcement-ui.js";
import type { AnnouncementJob } from "./database.js";
import { canManageRanking } from "./authorization.js";
import { config } from "./config.js";
import { StatsDatabase } from "./database.js";
import { logLifecycleEvent } from "./error-logger.js";
import {
  createBoardPayload,
  createEmptyBoardState,
  getHighlightedUserIds,
  getGameOptionValue,
  getPeriodWinner,
  isMetric,
  metricLabels,
} from "./leaderboard.js";
import type { BoardProfile, BoardState } from "./leaderboard.js";
import { countValidWords, getPeriodBoundaries, getPeriodRange } from "./metrics.js";
import type { Period, RankingMetric } from "./metrics.js";

const database = new StatsDatabase(config.databasePath);
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildPresences,
    GatewayIntentBits.GuildVoiceStates,
  ],
});
const boardStates = new Map<string, BoardState>();
const excludedUsersByGuild = new Map<string, Set<string>>();
const loadedMemberGuilds = new Set<string>();
const heartbeatIntervalMs = 60_000;
let heartbeatTimer: NodeJS.Timeout | undefined;
let announcementSchedulerRunning = false;
const rankingMetrics: RankingMetric[] = [
  "game_time",
  "games_played",
  "voice_time",
  "words",
];
const announcementPeriods: Period[] = ["week", "month"];
const boardRefreshTimers = new Map<string, NodeJS.Timeout>();

function getPlayingGames(guild: Guild, userId: string): string[] {
  const presence = guild.presences.cache.get(userId);
  return (
    presence?.activities
      .filter(
        (activity) =>
          activity.type === ActivityType.Playing && activity.name.trim().length > 0,
      )
      .map((activity) => activity.name.trim()) ?? []
  );
}

function isDiscordErrorCode(error: unknown, code: number): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === code
  );
}

function syncMemberGames(guild: Guild, userId: string, timestamp: number): void {
  database.syncSessions(
    guild.id,
    userId,
    "game",
    getPlayingGames(guild, userId),
    timestamp,
  );
}

function syncMemberVoice(guildId: string, userId: string, hasVoice: boolean, timestamp: number): void {
  database.syncSessions(guildId, userId, "voice", hasVoice ? ["voice"] : [], timestamp);
}

async function getExcludedUserIds(
  guildId: string,
  refresh = false,
): Promise<ReadonlySet<string>> {
  const excludedRoleIds = database.getExcludedRoleIds(guildId);
  if (excludedRoleIds.length === 0) {
    const excludedUsers = new Set<string>();
    excludedUsersByGuild.set(guildId, excludedUsers);
    return excludedUsers;
  }

  const cached = excludedUsersByGuild.get(guildId);
  if (cached && !refresh) return cached;

  const guild = client.guilds.cache.get(guildId);
  if (!guild) throw new Error(`O servidor ${guildId} não está disponível.`);
  await ensureGuildMembersLoaded(guild);

  const excludedUsers = new Set<string>();
  for (const member of guild.members.cache.values()) {
    if (excludedRoleIds.some((roleId) => member.roles.cache.has(roleId))) {
      excludedUsers.add(member.id);
    }
  }
  excludedUsersByGuild.set(guildId, excludedUsers);
  return excludedUsers;
}

async function ensureGuildMembersLoaded(guild: Guild): Promise<void> {
  if (loadedMemberGuilds.has(guild.id)) return;
  await guild.members.fetch();
  loadedMemberGuilds.add(guild.id);
}

function updateExcludedMember(member: GuildMember): void {
  const excludedUsers = excludedUsersByGuild.get(member.guild.id);
  if (!excludedUsers) return;

  const hasExcludedRole = database
    .getExcludedRoleIds(member.guild.id)
    .some((roleId) => member.roles.cache.has(roleId));
  if (hasExcludedRole) {
    excludedUsers.add(member.id);
  } else {
    excludedUsers.delete(member.id);
  }
}

function getTextChannel(channel: unknown): TextChannel {
  if (
    !(channel instanceof TextChannel) ||
    (channel.type !== ChannelType.GuildText &&
      channel.type !== ChannelType.GuildAnnouncement)
  ) {
    throw new Error("O canal configurado precisa ser um canal de texto do servidor.");
  }
  return channel;
}

async function validateNotificationRole(guild: Guild, roleId: string): Promise<void> {
  const botMember = guild.members.me ?? (await guild.members.fetchMe());
  const role = guild.roles.cache.get(roleId);
  if (!role) throw new Error("O cargo selecionado não pertence mais a este servidor.");
  if (!botMember.permissions.has(PermissionFlagsBits.ManageRoles)) {
    throw new Error("O bot precisa da permissão Gerenciar cargos para controlar as inscrições.");
  }
  if (!role.editable || role.managed) {
    throw new Error(
      "Mova o cargo de notificações abaixo do cargo mais alto do bot e escolha um cargo não gerenciado.",
    );
  }
}

async function validateAnnouncementChannel(
  guild: Guild,
  channel: TextChannel,
): Promise<void> {
  const botMember = guild.members.me ?? (await guild.members.fetchMe());
  const permissions = channel.permissionsFor(botMember);
  const requiredPermissions = [
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.SendMessages,
    PermissionFlagsBits.EmbedLinks,
    PermissionFlagsBits.ReadMessageHistory,
    PermissionFlagsBits.ManageMessages,
  ];
  if (!permissions?.has(requiredPermissions)) {
    throw new Error(
      "No canal escolhido, o bot precisa de Ver canal, Enviar mensagens, Incorporar links, Ler histórico e Gerenciar mensagens (para fixar o painel).",
    );
  }
}

async function deleteNotificationRolePanel(
  guildId: string,
  panel: { channelId: string; messageId: string },
): Promise<void> {
  const fetchedChannel = await client.channels.fetch(panel.channelId);
  if (!fetchedChannel) {
    database.removeNotificationRolePanel(guildId, panel.channelId);
    return;
  }
  try {
    const channel = getTextChannel(fetchedChannel);
    const message = await channel.messages.fetch(panel.messageId);
    await message.delete();
  } catch (error) {
    if (
      !isDiscordErrorCode(error, RESTJSONErrorCodes.UnknownMessage) &&
      !isDiscordErrorCode(error, RESTJSONErrorCodes.UnknownChannel)
    ) {
      throw error;
    }
  }
  database.removeNotificationRolePanel(guildId, panel.channelId);
}

async function syncNotificationRolePanels(guildId: string): Promise<void> {
  const roleId = database.getAnnouncementRole(guildId);
  const configuredChannels = new Set(
    database.getAnnouncementChannels(guildId).map((entry) => entry.channelId),
  );
  const existingPanels = database.getNotificationRolePanels(guildId);

  for (const panel of existingPanels) {
    if (!roleId || !configuredChannels.has(panel.channelId)) {
      await deleteNotificationRolePanel(guildId, panel);
    }
  }
  if (!roleId) return;

  const guild = client.guilds.cache.get(guildId);
  if (!guild) throw new Error(`O servidor ${guildId} não está disponível.`);
  await validateNotificationRole(guild, roleId);

  for (const channelId of configuredChannels) {
    const channel = getTextChannel(await client.channels.fetch(channelId));
    if (channel.guild.id !== guildId) {
      throw new Error(`O canal ${channelId} não pertence ao servidor ${guildId}.`);
    }
    const savedPanel = database
      .getNotificationRolePanels(guildId)
      .find((panel) => panel.channelId === channelId);
    const payload = createNotificationRolePanelPayload(roleId);

    if (savedPanel) {
      try {
        const message = await channel.messages.fetch(savedPanel.messageId);
        await message.edit(payload);
        if (!message.pinned) await message.pin("Painel de inscrição nas notificações dos rankings.");
        continue;
      } catch (error) {
        if (
          !isDiscordErrorCode(error, RESTJSONErrorCodes.UnknownMessage) &&
          !isDiscordErrorCode(error, RESTJSONErrorCodes.UnknownChannel)
        ) {
          throw error;
        }
        database.removeNotificationRolePanel(guildId, channelId);
      }
    }

    const message = await channel.send(payload);
    database.saveNotificationRolePanel(guildId, channelId, message.id);
    await message.pin("Painel de inscrição nas notificações dos rankings.");
  }
}

async function buildBoardPayload(guildId: string, state: BoardState) {
  const now = Date.now();
  const excludedUserIds = await getExcludedUserIds(guildId);
  const profiles = new Map<string, BoardProfile>();
  const userIds = getHighlightedUserIds(database, guildId, state, now, excludedUserIds);
  const fetchedProfiles = await Promise.all(
    userIds.map(async (userId) => {
      try {
        const user = await client.users.fetch(userId);
        return [
          userId,
          {
            displayName: user.globalName ?? user.username,
            avatarUrl: user.displayAvatarURL({ size: 128 }),
          },
        ] as const;
      } catch (error) {
        console.error(`Não foi possível carregar o perfil de ${userId}:`, error);
        return null;
      }
    }),
  );

  for (const profile of fetchedProfiles) {
    if (profile) profiles.set(profile[0], profile[1]);
  }

  return createBoardPayload(database, guildId, state, now, profiles, excludedUserIds);
}

async function publishBoard(guildId: string, channel: TextChannel): Promise<void> {
  const saved = database.getBoard(guildId);
  const state = boardStates.get(guildId) ?? createEmptyBoardState();
  const payload = await buildBoardPayload(guildId, state);

  if (saved && saved.channelId === channel.id) {
    try {
      const previousMessage = await channel.messages.fetch(saved.messageId);
      await previousMessage.edit(payload);
      boardStates.set(guildId, state);
      return;
    } catch (error) {
      if (!isDiscordErrorCode(error, RESTJSONErrorCodes.UnknownMessage)) throw error;
    }
  }

  const message = await channel.send(payload);
  database.saveBoard(guildId, channel.id, message.id);
  boardStates.set(guildId, state);
}

function initializeExistingSessions(): void {
  const now = Date.now();
  database.closeOpenSessionsAt(database.getLastHeartbeat() ?? now);

  for (const guild of client.guilds.cache.values()) {
    for (const presence of guild.presences.cache.values()) {
      if (presence.userId !== client.user?.id) {
        syncMemberGames(guild, presence.userId, now);
      }
    }
    for (const voiceState of guild.voiceStates.cache.values()) {
      const userId = voiceState.id;
      if (userId && userId !== client.user?.id) {
        syncMemberVoice(guild.id, userId, voiceState.channelId !== null, now);
      }
    }
  }

  database.setHeartbeat(now);
}

async function refreshBoard(guildId: string): Promise<void> {
  const saved = database.getBoard(guildId);
  if (!saved) return;

  const channel = getTextChannel(await client.channels.fetch(saved.channelId));
  if (channel.guild.id !== guildId) {
    throw new Error(`O canal salvo do ranking (${saved.channelId}) não está acessível.`);
  }
  await publishBoard(guildId, channel);
}

async function refreshBoards(): Promise<void> {
  for (const guild of client.guilds.cache.values()) {
    try {
      await refreshBoard(guild.id);
    } catch (error) {
      console.error(`Não foi possível atualizar o ranking do servidor ${guild.id}:`, error);
    }
  }
}

function scheduleBoardRefresh(guildId: string): void {
  const existingTimer = boardRefreshTimers.get(guildId);
  if (existingTimer) clearTimeout(existingTimer);

  boardRefreshTimers.set(
    guildId,
    setTimeout(() => {
      boardRefreshTimers.delete(guildId);
      void refreshBoard(guildId).catch((error: unknown) => {
        console.error(`Não foi possível atualizar o ranking do servidor ${guildId}:`, error);
      });
    }, 1_000),
  );
}

async function enqueueAnnouncementsForBoundary(
  guildId: string,
  period: Period,
  boundary: number,
  now: number,
): Promise<void> {
  if (now >= boundary + 24 * 60 * 60 * 1_000) return;
  for (const { metric, channelId } of database.getAnnouncementChannels(guildId)) {
    const completedPeriod = getPeriodRange(period, boundary - 1);
    database.queueAnnouncement(
      guildId,
      metric,
      period,
      completedPeriod.start,
      channelId,
    );
  }
}

async function publishAnnouncement(job: AnnouncementJob): Promise<void> {
  const range = getPeriodRange(job.period, job.periodStart);
  if (Date.now() >= range.end + 24 * 60 * 60 * 1_000) {
    database.setAnnouncementStatus(job.id, "expired");
    return;
  }

  const excludedUserIds = await getExcludedUserIds(job.guildId);
  const winner = getPeriodWinner(
    database,
    job.guildId,
    job.metric,
    job.period,
    job.periodStart,
    excludedUserIds,
  );
  if (!winner) {
    database.setAnnouncementStatus(job.id, "no_winner");
    return;
  }

  const channel = getTextChannel(await client.channels.fetch(job.channelId));
  if (channel.guild.id !== job.guildId) {
    throw new Error(`O canal de anúncio ${job.channelId} não pertence ao servidor esperado.`);
  }

  let profile: BoardProfile | undefined;
  try {
    const user = await client.users.fetch(winner.userId);
    profile = {
      displayName: user.globalName ?? user.username,
      avatarUrl: user.displayAvatarURL({ size: 128 }),
    };
  } catch (error) {
    console.error(`Não foi possível carregar o perfil do ganhador ${winner.userId}:`, error);
  }

  const payload = createWinnerAnnouncementPayload({
    metric: job.metric,
    period: job.period,
    periodLabel: winner.periodLabel,
    winner,
    profile,
    notifyRoleId: database.getAnnouncementRole(job.guildId),
  });
  const message = await channel.send(payload);
  const postedAt = Date.now();
  database.setAnnouncementPosted(
    job.id,
    message.id,
    postedAt,
    postedAt + 24 * 60 * 60 * 1_000,
  );
}

async function processPendingAnnouncements(): Promise<void> {
  for (const job of database.getPendingAnnouncements()) {
    try {
      await publishAnnouncement(job);
    } catch (error) {
      console.error(
        `Não foi possível publicar o anúncio de ${job.metric}/${job.period} no servidor ${job.guildId}:`,
        error,
      );
    }
  }
}

async function deleteExpiredAnnouncements(now: number): Promise<void> {
  for (const announcement of database.getAnnouncementsDueForDeletion(now)) {
    try {
      const fetchedChannel = await client.channels.fetch(announcement.channelId);
      if (!fetchedChannel) {
        database.markAnnouncementDeleted(announcement.id, now);
        continue;
      }
      const channel = getTextChannel(fetchedChannel);
      const message = await channel.messages.fetch(announcement.messageId);
      await message.delete();
      database.markAnnouncementDeleted(announcement.id, now);
    } catch (error) {
      if (
        isDiscordErrorCode(error, RESTJSONErrorCodes.UnknownMessage) ||
        isDiscordErrorCode(error, RESTJSONErrorCodes.UnknownChannel)
      ) {
        database.markAnnouncementDeleted(announcement.id, now);
      } else {
        console.error(
          `Não foi possível apagar o anúncio ${announcement.messageId}:`,
          error,
        );
      }
    }
  }
}

async function runAnnouncementScheduler(): Promise<void> {
  if (announcementSchedulerRunning) return;
  announcementSchedulerRunning = true;
  try {
    const now = Date.now();
    for (const guild of client.guilds.cache.values()) {
      for (const period of announcementPeriods) {
        const checkpoint = database.getAnnouncementCheckpoint(guild.id, period);
        if (checkpoint === undefined || checkpoint > now) {
          database.setAnnouncementCheckpoint(guild.id, period, now);
          continue;
        }
        for (const boundary of getPeriodBoundaries(period, checkpoint, now)) {
          await enqueueAnnouncementsForBoundary(guild.id, period, boundary, now);
        }
        database.setAnnouncementCheckpoint(guild.id, period, now);
      }
    }
    await processPendingAnnouncements();
    await deleteExpiredAnnouncements(now);
  } finally {
    announcementSchedulerRunning = false;
  }
}

async function handleMessage(message: Message): Promise<void> {
  if (!message.guild || message.author.bot || message.webhookId) return;
  const wordCount = countValidWords(message.content);
  const recorded = database.recordMessage(
    message.guild.id,
    message.author.id,
    message.createdTimestamp,
    wordCount,
  );
  if (recorded) scheduleBoardRefresh(message.guild.id);
}

client.once("clientReady", async (readyClient) => {
  console.log(`Bot conectado como ${readyClient.user.tag}.`);
  logLifecycleEvent(`Bot conectado como ${readyClient.user.tag}.`);
  try {
    await initializeExistingSessions();

    for (const guild of client.guilds.cache.values()) {
      for (const period of announcementPeriods) {
        if (database.getAnnouncementCheckpoint(guild.id, period) === undefined) {
          database.setAnnouncementCheckpoint(guild.id, period, Date.now());
        }
      }
      try {
        await syncNotificationRolePanels(guild.id);
      } catch (error) {
        console.error(
          `Não foi possível sincronizar o painel de notificações em ${guild.id}:`,
          error,
        );
      }
    }

    if (config.rankChannelId) {
      try {
        const channel = getTextChannel(await client.channels.fetch(config.rankChannelId));
        if (!channel.guild) throw new Error("O canal do ranking precisa pertencer a um servidor.");
        await publishBoard(channel.guild.id, channel);
      } catch (error) {
        console.error(
          "Não foi possível inicializar o painel configurado em RANK_CHANNEL_ID; o bot continuará ativo:",
          error,
        );
      }
    }

    heartbeatTimer = setInterval(() => {
      database.setHeartbeat(Date.now());
      void refreshBoards();
      void runAnnouncementScheduler().catch((error: unknown) => {
        console.error("Falha no agendador de anúncios:", error);
      });
    }, heartbeatIntervalMs);
    await runAnnouncementScheduler();
  } catch (error) {
    console.error("Falha ao inicializar o bot:", error);
    logLifecycleEvent("Falha fatal durante inicialização; o cliente Discord será encerrado.");
    process.exitCode = 1;
    client.destroy();
    database.close();
  }
});

client.on("shardDisconnect", (event, shardId) => {
  logLifecycleEvent(
    `Conexão Discord desconectada (shard ${shardId}, código ${event.code}); discord.js tentará reconectar.`,
  );
});

client.on("shardReconnecting", (shardId) => {
  logLifecycleEvent(`Reconectando ao Discord (shard ${shardId}).`);
});

client.on("shardResume", (shardId, replayedEvents) => {
  logLifecycleEvent(
    `Conexão Discord restaurada (shard ${shardId}); ${replayedEvents} eventos recuperados.`,
  );
});

client.on("shardError", (error, shardId) => {
  console.error(`Erro na conexão Discord (shard ${shardId}):`, error);
});

client.on("presenceUpdate", (_oldPresence, newPresence) => {
  if (!newPresence.guild) return;
  syncMemberGames(newPresence.guild, newPresence.userId, Date.now());
  scheduleBoardRefresh(newPresence.guild.id);
});

client.on("voiceStateUpdate", (oldState, newState) => {
  const guildId = newState.guild.id;
  const userId = newState.id;
  if (userId === client.user?.id) return;
  syncMemberVoice(guildId, userId, newState.channelId !== null, Date.now());
  scheduleBoardRefresh(guildId);
  if (oldState.guild.id !== guildId) {
    syncMemberVoice(oldState.guild.id, userId, oldState.channelId !== null, Date.now());
    scheduleBoardRefresh(oldState.guild.id);
  }
});

client.on("guildMemberAdd", updateExcludedMember);
client.on("guildMemberUpdate", (_oldMember, newMember) => {
  updateExcludedMember(newMember);
});
client.on("guildMemberRemove", (member) => {
  excludedUsersByGuild.get(member.guild.id)?.delete(member.id);
});

client.on("guildCreate", (guild) => {
  const now = Date.now();
  for (const period of announcementPeriods) {
    if (database.getAnnouncementCheckpoint(guild.id, period) === undefined) {
      database.setAnnouncementCheckpoint(guild.id, period, now);
    }
  }
  void syncNotificationRolePanels(guild.id).catch((error: unknown) => {
    console.error(`Não foi possível sincronizar os painéis de ${guild.id}:`, error);
  });
});

client.on("messageCreate", (message) => {
  void handleMessage(message).catch((error: unknown) => {
    console.error("Falha ao registrar uma mensagem para o ranking:", error);
  });
});

client.on("error", (error) => {
  console.error("Erro interno do cliente Discord:", error);
});

async function handleInteraction(interaction: Interaction): Promise<void> {
  if (
    interaction.isChatInputCommand() &&
    interaction.commandName === "rankinganuncio"
  ) {
    const guild = interaction.guild;
    if (!guild) {
      await interaction.reply({
        content: "Use este comando dentro do servidor que receberá os anúncios.",
        ephemeral: true,
      });
      return;
    }
    if (
      !canManageRanking(
        guild.ownerId,
        interaction.user.id,
        interaction.memberPermissions,
      )
    ) {
      await interaction.reply({
        content: "Você precisa da permissão Gerenciar servidor para configurar os anúncios.",
        ephemeral: true,
      });
      return;
    }

    try {
      await interaction.deferReply({ ephemeral: true });
    } catch (error) {
      if (isDiscordErrorCode(error, RESTJSONErrorCodes.UnknownInteraction)) return;
      throw error;
    }
    try {
      const subcommand = interaction.options.getSubcommand();
      if (subcommand === "canal") {
        const metricValue = interaction.options.getString("categoria", true);
        if (!isMetric(metricValue)) {
          await interaction.editReply("A categoria escolhida não é válida.");
          return;
        }
        const channel = getTextChannel(interaction.options.getChannel("canal", true));
        if (channel.guild.id !== guild.id) {
          await interaction.editReply("Escolha um canal deste servidor.");
          return;
        }
        await validateAnnouncementChannel(guild, channel);
        database.setAnnouncementChannel(guild.id, metricValue, channel.id);
        await syncNotificationRolePanels(guild.id);
        await interaction.editReply(
          `Anúncios semanais e mensais de **${metricLabels[metricValue]}** serão publicados em <#${channel.id}>.`,
        );
        return;
      }

      if (subcommand === "limparcanal") {
        const metricValue = interaction.options.getString("categoria", true);
        if (!isMetric(metricValue)) {
          await interaction.editReply("A categoria escolhida não é válida.");
          return;
        }
        database.removeAnnouncementChannel(guild.id, metricValue);
        await syncNotificationRolePanels(guild.id);
        await interaction.editReply(
          `Os anúncios automáticos de **${metricLabels[metricValue]}** foram desativados.`,
        );
        return;
      }

      if (subcommand === "cargo") {
        const role = interaction.options.getRole("cargo", true);
        await validateNotificationRole(guild, role.id);
        database.setAnnouncementRole(guild.id, role.id);
        await syncNotificationRolePanels(guild.id);
        await interaction.editReply(
          `O cargo <@&${role.id}> receberá os avisos e poderá ser ativado/removido pelo painel fixado nos canais configurados.`,
        );
        return;
      }

      if (subcommand === "limparcargo") {
        database.setAnnouncementRole(guild.id, null);
        await syncNotificationRolePanels(guild.id);
        await interaction.editReply(
          "O cargo de notificações foi removido e os painéis de inscrição foram apagados.",
        );
        return;
      }

      const channels = database.getAnnouncementChannels(guild.id);
      const channelLines = rankingMetrics.map((metric) => {
        const configured = channels.find((entry) => entry.metric === metric);
        return `• **${metricLabels[metric]}:** ${configured ? `<#${configured.channelId}>` : "desativado"}`;
      });
      const roleId = database.getAnnouncementRole(guild.id);
      await interaction.editReply({
        content: [
          "**Configuração de anúncios semanais e mensais:**",
          ...channelLines,
          `**Cargo de notificações:** ${roleId ? `<@&${roleId}>` : "não configurado"}`,
        ].join("\n"),
        allowedMentions: { parse: [] },
      });
    } catch (error) {
      console.error("Falha ao configurar os anúncios:", error);
      const message =
        error instanceof Error ? error.message : "Confira as permissões e os logs do bot.";
      await interaction.editReply(`Não foi possível concluir a configuração: ${message}`);
    }
    return;
  }

  if (
    interaction.isChatInputCommand() &&
    interaction.commandName === "rankingcargo"
  ) {
    const guild = interaction.guild;
    if (!guild) {
      await interaction.reply({
        content: "Use este comando dentro do servidor que terá os cargos excluídos.",
        ephemeral: true,
      });
      return;
    }
    if (
      !canManageRanking(
        guild.ownerId,
        interaction.user.id,
        interaction.memberPermissions,
      )
    ) {
      await interaction.reply({
        content: "Você precisa da permissão Gerenciar servidor para configurar os cargos.",
        ephemeral: true,
      });
      return;
    }

    try {
      await interaction.deferReply({ ephemeral: true });
    } catch (error) {
      if (isDiscordErrorCode(error, RESTJSONErrorCodes.UnknownInteraction)) return;
      throw error;
    }
    try {
      const subcommand = interaction.options.getSubcommand();
      if (subcommand === "adicionar" || subcommand === "remover") {
        const role = interaction.options.getRole("cargo", true);
        await ensureGuildMembersLoaded(guild);
        const changed =
          subcommand === "adicionar"
            ? database.addExcludedRole(guild.id, role.id, interaction.user.id)
            : database.removeExcludedRole(guild.id, role.id);
        await getExcludedUserIds(guild.id, true);
        const response =
          subcommand === "adicionar"
            ? changed
              ? `O cargo **${role.name}** foi excluído de todos os rankings.`
              : `O cargo **${role.name}** já estava excluído dos rankings.`
            : changed
              ? `O cargo **${role.name}** voltou a aparecer nos rankings.`
              : `O cargo **${role.name}** não estava na lista de exclusão.`;

        try {
          await refreshBoard(guild.id);
        } catch (error) {
          console.error("Cargo atualizado, mas o painel não pôde ser atualizado:", error);
          await interaction.editReply(`${response} O painel será atualizado na próxima atualização automática.`);
          return;
        }
        await interaction.editReply(response);
        return;
      }

      const roles = database.getExcludedRoleIds(guild.id);
      if (roles.length === 0) {
        await interaction.editReply("Não há cargos excluídos dos rankings.");
        return;
      }
      const lines = roles.map((roleId) => {
        const role = guild.roles.cache.get(roleId);
        return role ? `• **${role.name}** (<@&${roleId}>)` : `• Cargo removido do servidor (ID: ${roleId})`;
      });
      const shownLines: string[] = [];
      let characterCount = "**Cargos excluídos dos quatro rankings:**\n".length;
      for (const [index, line] of lines.entries()) {
        const remainingCount = lines.length - index;
        const overflowSuffix = `\n… e mais ${remainingCount} cargo(s).`;
        if (characterCount + line.length + overflowSuffix.length > 1950) {
          shownLines.push(`… e mais ${remainingCount} cargo(s).`);
          break;
        }
        shownLines.push(line);
        characterCount += line.length + 1;
      }
      await interaction.editReply({
        content: `**Cargos excluídos dos quatro rankings:**\n${shownLines.join("\n")}`,
        allowedMentions: { parse: [] },
      });
    } catch (error) {
      console.error("Falha ao atualizar a lista de cargos excluídos:", error);
      await interaction.editReply(
        "Não foi possível atualizar os cargos excluídos. Confira as permissões e os logs do bot.",
      );
    }
    return;
  }

  if (interaction.isChatInputCommand() && interaction.commandName === "ranking") {
    if (!interaction.guild) {
      await interaction.reply({
        content: "Use o comando /ranking dentro de um servidor.",
        ephemeral: true,
      });
      return;
    }
    if (
      !canManageRanking(
        interaction.guild.ownerId,
        interaction.user.id,
        interaction.memberPermissions,
      )
    ) {
      await interaction.reply({
        content: "Você precisa da permissão Gerenciar servidor para publicar o ranking.",
        ephemeral: true,
      });
      return;
    }
    if (!interaction.channel || !interaction.channel.isSendable()) {
      await interaction.reply({
        content: "Não consegui enviar mensagens neste canal.",
        ephemeral: true,
      });
      return;
    }

    try {
      await interaction.deferReply({ ephemeral: true });
    } catch (error) {
      if (isDiscordErrorCode(error, RESTJSONErrorCodes.UnknownInteraction)) return;
      throw error;
    }
    try {
      await publishBoard(interaction.guild.id, getTextChannel(interaction.channel));
      await interaction.editReply("Painel de ranking criado ou atualizado neste canal.");
    } catch (error) {
      console.error("Falha ao publicar o painel de ranking:", error);
      await interaction.editReply(
        "Não foi possível publicar o ranking. Verifique as permissões e os logs do bot.",
      );
    }
    return;
  }

  if (
    !interaction.isButton() &&
    !interaction.isStringSelectMenu()
  ) {
    return;
  }
  if (!interaction.guildId) return;

  const guildId = interaction.guildId;
  if (
    interaction.isButton() &&
    interaction.customId === "notification-role:toggle"
  ) {
    const panel = database.getNotificationRolePanelByMessage(interaction.message.id);
    const roleId = database.getAnnouncementRole(guildId);
    if (
      !panel ||
      panel.guildId !== guildId ||
      panel.channelId !== interaction.channelId ||
      !roleId
    ) {
      await interaction.reply({
        content: "Este painel de notificações não está mais ativo.",
        ephemeral: true,
      });
      return;
    }

    await interaction.deferReply({ ephemeral: true });
    try {
      const guild = interaction.guild;
      if (!guild) throw new Error("Este botão só pode ser usado dentro do servidor.");
      const role = guild.roles.cache.get(roleId);
      if (!role) throw new Error("O cargo de notificações não existe mais.");
      await validateNotificationRole(guild, roleId);
      const member = await guild.members.fetch(interaction.user.id);
      if (member.roles.cache.has(roleId)) {
        await member.roles.remove(role, "Preferência de notificações do ranking");
        await interaction.editReply("Você saiu das notificações de ganhadores.");
      } else {
        await member.roles.add(role, "Inscrição nas notificações do ranking");
        await interaction.editReply("Você receberá as notificações de ganhadores.");
      }
    } catch (error) {
      console.error("Falha ao alternar o cargo de notificações:", error);
      await interaction.editReply(
        "Não consegui atualizar seu cargo. Verifique a hierarquia e as permissões do bot.",
      );
    }
    return;
  }

  if (
    interaction.isButton() &&
    (interaction.customId === "announcement-vote:up" ||
      interaction.customId === "announcement-vote:down")
  ) {
    const announcement = database.getAnnouncementByMessageId(interaction.message.id);
    if (
      !announcement ||
      announcement.guildId !== guildId ||
      announcement.status !== "posted" ||
      announcement.deleteAt === null ||
      announcement.deleteAt <= Date.now()
    ) {
      await interaction.reply({
        content: "Este anúncio não está mais recebendo votos.",
        ephemeral: true,
      });
      return;
    }

    try {
      await interaction.deferUpdate();
      const vote = interaction.customId === "announcement-vote:up" ? 1 : -1;
      database.toggleAnnouncementVote(interaction.message.id, interaction.user.id, vote);
      await interaction.message.edit({
        components: createVoteComponents(
          database.getAnnouncementVoteCounts(interaction.message.id),
        ),
      });
    } catch (error) {
      console.error("Falha ao registrar o voto no anúncio:", error);
    }
    return;
  }

  const state = boardStates.get(guildId) ?? createEmptyBoardState();
  const customId = interaction.customId;

  if (customId === "lb:metric" && interaction.isStringSelectMenu()) {
    const value = interaction.values[0];
    if (value && isMetric(value)) {
      state.metric = value;
      state.page = 0;
    }
  } else if (customId === "lb:period" && interaction.isStringSelectMenu()) {
    const value = interaction.values[0];
    if (value === "week" || value === "month") {
      state.period = value;
      state.page = 0;
    }
  } else if (customId === "lb:game" && interaction.isStringSelectMenu()) {
    const value = interaction.values[0];
    if (value === "all") {
      state.game = "all";
      state.page = 0;
    } else if (value) {
      const game = database
        .getGameNames(guildId)
        .find((name) => getGameOptionValue(name) === value);
      if (game) {
        state.game = game;
        state.page = 0;
      }
    }
  } else if (customId === "lb:prev") {
    state.page = Math.max(0, state.page - 1);
  } else if (customId === "lb:next") {
    state.page += 1;
  } else {
    return;
  }

  try {
    await interaction.deferUpdate();
    const payload = await buildBoardPayload(guildId, state);
    await interaction.message.edit(payload);
    boardStates.set(guildId, state);
  } catch (error) {
    console.error("Falha ao atualizar o painel interativo:", error);
    await interaction.followUp({
      content: "Não foi possível atualizar o painel. Tente novamente.",
      ephemeral: true,
    });
  }
}

client.on("interactionCreate", (interaction) => {
  void handleInteraction(interaction).catch((error: unknown) => {
    console.error("Falha não tratada ao processar uma interação:", error);
  });
});

let shuttingDown = false;
function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Encerrando o bot (${signal}).`);
  logLifecycleEvent(`Encerramento solicitado por ${signal}.`);
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  for (const timer of boardRefreshTimers.values()) clearTimeout(timer);
  boardRefreshTimers.clear();
  database.closeOpenSessionsAt(Date.now());
  database.setHeartbeat(Date.now());
  client.destroy();
  database.close();
}

process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));

client.login(config.discordToken).catch((error: unknown) => {
  console.error("Não foi possível conectar ao Discord:", error);
});
