import "dotenv/config";
import { once } from "node:events";
import {
  ChannelType,
  Client,
  GatewayIntentBits,
  PermissionFlagsBits,
  REST,
  Routes,
  SlashCommandBuilder,
} from "discord.js";

const token = process.env.DISCORD_TOKEN?.trim();
const clientId = process.env.CLIENT_ID?.trim();
const legacyGuildIds = [
  process.env.GUILD_ID?.trim(),
  ...(process.env.LEGACY_GUILD_IDS?.split(",").map((id) => id.trim()) ?? []),
].filter((id): id is string => Boolean(id));

if (!token || !clientId) {
  throw new Error("Configure DISCORD_TOKEN e CLIENT_ID no arquivo .env.");
}

const commands = [
  new SlashCommandBuilder()
    .setName("ranking")
    .setDescription("Cria ou atualiza o painel interativo de rankings neste canal.")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .toJSON(),
  new SlashCommandBuilder()
    .setName("rankingcargo")
    .setDescription("Gerencia cargos que não aparecem nos rankings.")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addSubcommand((subcommand) =>
      subcommand
        .setName("adicionar")
        .setDescription("Exclui um cargo de todos os rankings.")
        .addRoleOption((option) =>
          option
            .setName("cargo")
            .setDescription("Cargo a excluir dos rankings")
            .setRequired(true),
        ),
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName("remover")
        .setDescription("Volta a incluir um cargo nos rankings.")
        .addRoleOption((option) =>
          option
            .setName("cargo")
            .setDescription("Cargo que voltará a aparecer nos rankings")
            .setRequired(true),
        ),
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName("listar")
        .setDescription("Mostra os cargos atualmente excluídos."),
    )
    .toJSON(),
  new SlashCommandBuilder()
    .setName("rankinganuncio")
    .setDescription("Configura anúncios de vencedores e o cargo de notificações.")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addSubcommand((subcommand) =>
      subcommand
        .setName("canal")
        .setDescription("Define o canal de anúncios para uma categoria.")
        .addStringOption((option) =>
          option
            .setName("categoria")
            .setDescription("Categoria do ranking")
            .setRequired(true)
            .addChoices(
              { name: "Tempo em jogos", value: "game_time" },
              { name: "Jogos diferentes", value: "games_played" },
              { name: "Tempo em call", value: "voice_time" },
              { name: "Palavras escritas", value: "words" },
            ),
        )
        .addChannelOption((option) =>
          option
            .setName("canal")
            .setDescription("Canal para anúncios semanais e mensais")
            .setRequired(true)
            .addChannelTypes(ChannelType.GuildText),
        ),
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName("limparcanal")
        .setDescription("Desativa anúncios automáticos para uma categoria.")
        .addStringOption((option) =>
          option
            .setName("categoria")
            .setDescription("Categoria do ranking")
            .setRequired(true)
            .addChoices(
              { name: "Tempo em jogos", value: "game_time" },
              { name: "Jogos diferentes", value: "games_played" },
              { name: "Tempo em call", value: "voice_time" },
              { name: "Palavras escritas", value: "words" },
            ),
        ),
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName("cargo")
        .setDescription("Define o cargo pingado e gerenciado pelo botão de inscrição.")
        .addRoleOption((option) =>
          option
            .setName("cargo")
            .setDescription("Cargo de notificações de vencedores")
            .setRequired(true),
        ),
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName("limparcargo")
        .setDescription("Remove o cargo de notificações configurado."),
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName("listar")
        .setDescription("Mostra os canais e cargo de anúncios configurados."),
    )
    .toJSON(),
];

const rest = new REST({ version: "10" }).setToken(token);
const client = new Client({ intents: [GatewayIntentBits.Guilds] });

try {
  await client.login(token);
  if (!client.isReady()) await once(client, "clientReady");

  const deployed = await rest.put(Routes.applicationCommands(clientId), { body: commands });
  console.log(`Comandos globais publicados: ${Array.isArray(deployed) ? deployed.length : 0}.`);

  const guildIds = new Set([...legacyGuildIds, ...client.guilds.cache.keys()]);
  const legacyCommandNames = new Set([
    "ranking",
    "ranking-cargo",
    "ranking-anuncio",
    "rankingcargo",
    "rankinganuncio",
  ]);

  for (const guildId of guildIds) {
    try {
      const guildRoute = Routes.applicationGuildCommands(clientId, guildId);
      const guildCommands = (await rest.get(guildRoute)) as Array<{ id: string; name: string }>;
      const rankingCommands = guildCommands.filter((command) =>
        legacyCommandNames.has(command.name),
      );

      for (const command of rankingCommands) {
        await rest.delete(
          Routes.applicationGuildCommand(clientId, guildId, command.id),
        );
      }
      if (rankingCommands.length > 0) {
        console.log(
          `Comandos locais removidos do servidor ${guildId}: ${rankingCommands.map((command) => command.name).join(", ")}.`,
        );
      }
    } catch (error) {
      console.error(`Não foi possível limpar comandos locais no servidor ${guildId}:`, error);
    }
  }
} finally {
  client.destroy();
}

console.log("Os comandos globais podem levar algum tempo para aparecer em todos os servidores.");
