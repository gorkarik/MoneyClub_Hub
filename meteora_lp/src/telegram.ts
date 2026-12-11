import { BotConfig } from "./config";

/**
 * Sends a notification through the shared MoneyClub Telegram bot.
 * Never polls getUpdates (only tgcontrol.py polls), so there are zero conflicts.
 */
export async function sendTelegram(cfg: BotConfig, htmlText: string): Promise<void> {
  if (!cfg.telegramToken || !cfg.telegramChatId) return;
  const header = "🌊 <b>MONEY CLUB · Meteora LP (Solana)</b>\n━━━━━━━━━━━━━━━━━━\n";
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
