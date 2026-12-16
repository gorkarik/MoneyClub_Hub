import { BotConfig, getProfileBadge } from "./config";

/**
 * Sends a notification through the dedicated Dual-Wallet Meteora Telegram bot.
 * Never polls getUpdates (only tg_bot.py polls).
 */
export async function sendTelegram(cfg: BotConfig, htmlText: string): Promise<void> {
  if (!cfg.telegramToken || !cfg.telegramChatId) return;
  const badge = getProfileBadge(cfg.profile);
  const header = `🌊 <b>Meteora Dual Bot · [${badge}]</b>\n━━━━━━━━━━━━━━━━━━\n`;
  try {
    const res = await fetch(`https://api.telegram.org/bot${cfg.telegramToken}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: cfg.telegramChatId,
        text: header + htmlText,
        parse_mode: "HTML",
        disable_web_page_preview: true,
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      console.error(`[TG] HTTP ${res.status}`);
    }
  } catch (e: any) {
    console.error(`[TG] Ошибка отправки: ${e?.message || e}`);
  }
}
