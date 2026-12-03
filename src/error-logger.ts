import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { format } from "node:util";

const logPath = resolve("data", "bot.log");
const originalConsoleError = console.error.bind(console);

function appendLog(message: string): void {
  try {
    mkdirSync(dirname(logPath), { recursive: true });
    appendFileSync(logPath, `${new Date().toISOString()} ${message}\n`, "utf8");
  } catch (error) {
    originalConsoleError("Could not write bot.log:", error);
  }
}

console.error = (...args: unknown[]) => {
  originalConsoleError(...args);
  appendLog(format(...args));
};

process.on("uncaughtExceptionMonitor", (error, origin) => {
  appendLog(`Uncaught exception (${origin}): ${error.stack ?? error.message}`);
});

process.on("warning", (warning) => {
  appendLog(`Process warning: ${warning.stack ?? warning.message}`);
});

export function logLifecycleEvent(message: string): void {
  appendLog(message);
}
