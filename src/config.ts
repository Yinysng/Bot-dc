import "dotenv/config";

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`A variável ${name} não está definida. Configure o arquivo .env.`);
  }
  return value;
}

export const config = {
  discordToken: requiredEnv("DISCORD_TOKEN"),
  clientId: requiredEnv("CLIENT_ID"),
  rankChannelId: process.env.RANK_CHANNEL_ID?.trim() || undefined,
  databasePath: process.env.DATABASE_PATH?.trim() || "data/leaderboard.sqlite",
} as const;
