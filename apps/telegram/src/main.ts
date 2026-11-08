import { createTelegramControlBot } from "../../../packages/channels/src/telegram-bot.js";

const bot = createTelegramControlBot();
const controller = new AbortController();
process.on("SIGINT", () => controller.abort(new Error("SIGINT")));
process.on("SIGTERM", () => controller.abort(new Error("SIGTERM")));

try {
  process.stdout.write(JSON.stringify({ event: "telegram_control_started" }) + "\n");
  await bot.run(controller.signal);
} catch (error) {
  process.stderr.write(JSON.stringify({ event: "telegram_control_failed", message: error instanceof Error ? error.message : "unknown" }) + "\n");
  process.exitCode = 1;
} finally {
  await bot.close();
}
