export type Period = "week" | "month";
export type RankingMetric = "game_time" | "games_played" | "voice_time" | "words";

export interface PeriodRange {
  start: number;
  end: number;
  label: string;
}

const timezone = "America/Sao_Paulo";
const dateFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: timezone,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
const partsFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: timezone,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});
const displayDateFormatter = new Intl.DateTimeFormat("pt-BR", {
  timeZone: timezone,
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
});

function dateKeyAt(timestamp: number): string {
  return dateFormatter.format(new Date(timestamp));
}

function shiftDateKey(dateKey: string, days: number): string {
  const [year, month, day] = dateKey.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day + days));
  return date.toISOString().slice(0, 10);
}

function localMidnight(dateKey: string): number {
  const [year, month, day] = dateKey.split("-").map(Number);
  const targetUtc = Date.UTC(year, month - 1, day);
  let timestamp = targetUtc;

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const parts = Object.fromEntries(
      partsFormatter
        .formatToParts(new Date(timestamp))
        .filter((part) => part.type !== "literal")
        .map((part) => [part.type, Number(part.value)]),
    );
    const representedLocalTime = Date.UTC(
      parts.year,
      parts.month - 1,
      parts.day,
      parts.hour,
      parts.minute,
      parts.second,
    );
    const offset = representedLocalTime - timestamp;
    const adjusted = targetUtc - offset;
    if (adjusted === timestamp) break;
    timestamp = adjusted;
  }
  return timestamp;
}

export function getPeriodRange(period: Period, now = Date.now()): PeriodRange {
  const today = dateKeyAt(now);
  let startDate: string;
  let endDate: string;
  let label: string;

  if (period === "week") {
    const [year, month, day] = today.split("-").map(Number);
    const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
    startDate = shiftDateKey(today, -((weekday + 6) % 7));
    endDate = shiftDateKey(startDate, 7);
    label = `Semana de ${displayDateFormatter.format(new Date(localMidnight(startDate)))} a ${displayDateFormatter.format(new Date(localMidnight(shiftDateKey(endDate, -1))))}`;
  } else {
    const [year, month] = today.split("-").map(Number);
    startDate = `${year}-${String(month).padStart(2, "0")}-01`;
    endDate =
      month === 12
        ? `${year + 1}-01-01`
        : `${year}-${String(month + 1).padStart(2, "0")}-01`;
    label = new Intl.DateTimeFormat("pt-BR", {
      timeZone: timezone,
      month: "long",
      year: "numeric",
    }).format(new Date(now));
    label = label.charAt(0).toUpperCase() + label.slice(1);
  }

  return {
    start: localMidnight(startDate),
    end: localMidnight(endDate),
    label,
  };
}

export function getPeriodBoundaries(
  period: Period,
  after: number,
  through: number,
): number[] {
  const boundaries: number[] = [];
  let cursor = after;

  while (cursor < through) {
    const current = getPeriodRange(period, cursor);
    const boundary = current.start > cursor ? current.start : current.end;
    if (boundary > through) break;
    boundaries.push(boundary);
    cursor = boundary;
  }
  return boundaries;
}

export function countValidWords(content: string): number {
  const words = content.match(/[\p{L}\p{M}]+/gu) ?? [];
  return words.filter((word) => {
    const letters = Array.from(word.normalize("NFC"));
    if (letters.length < 3) return false;

    const normalized = word
      .normalize("NFD")
      .replace(/\p{M}/gu, "")
      .toLocaleLowerCase("pt-BR");
    return !Array.from(normalized).every((letter) => letter === normalized[0]);
  }).length;
}

export function formatDuration(milliseconds: number): string {
  if (milliseconds < 60_000) return "menos de 1 min";
  const totalMinutes = Math.floor(milliseconds / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) return `${minutes} min`;
  if (minutes === 0) return `${hours} h`;
  return `${hours} h ${minutes} min`;
}
