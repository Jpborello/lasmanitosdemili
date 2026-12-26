/**
 * Contesta los chats donde la clienta escribió y nadie le respondió todavía.
 * La usan:
 * - el cron de la mañana (mensajes que llegaron de noche), y
 * - el chequeo de cada hora (/api/health/whatsapp), como red de seguridad de día: si una
 *   respuesta no salió (por ejemplo, porque se cortó por tiempo), se contesta con disculpas.
 * Respeta las mismas reglas que el webhook: solo clientas registradas, nunca en chats donde
 * Mili apagó el bot, y si Mili está escribiendo a mano solo se mete por turnos o cancelaciones.
 */
import { findRegisteredClient } from './bot';
import { replyToChat } from './botReply';
import { hasRecentManualReply } from './whatsapp';
import { sleep, randomBetween, isBookingIntent } from './humanize';
import { hasActiveOffer } from './waitlist';
import { getUnansweredChats, isChatPaused, isChatTurnedOff, resumeChat } from './botStore';

export async function answerPendingChats({ sinceIso, minAgeMs = 0, extraContext, budgetMs = 40000, limit = 10 }) {
  const pauseHours = Number(process.env.BOT_PAUSE_HOURS) || 12;
  const startedAt = Date.now();
  const pending = (await getUnansweredChats(sinceIso))
    .filter(item => !item.lastAt || Date.now() - new Date(item.lastAt).getTime() >= minAgeMs);
  const results = [];

  for (const item of pending.slice(0, limit)) {
    // Dejar margen para no cortar una respuesta a la mitad por el límite de tiempo
    if (Date.now() - startedAt > budgetMs) { results.push({ chat: item.chat, result: 'sin tiempo' }); continue; }

    const phone = item.chat.endsWith('@s.whatsapp.net') ? item.chat.split('@')[0] : null;
    if (!phone) { results.push({ chat: item.chat, result: 'sin número' }); continue; }
    if (item.chat.startsWith('admin:')) continue;

    const client = await findRegisteredClient(phone);
    if (!client) { results.push({ chat: item.chat, result: 'no registrada' }); continue; }
    if (await isChatTurnedOff(item.chat)) { results.push({ chat: item.chat, result: 'bot apagado en el chat' }); continue; }

    const asksForBooking = item.texts.some(isBookingIntent) || (await hasActiveOffer(phone));
    if (asksForBooking) {
      if (await isChatPaused(item.chat)) await resumeChat(item.chat);
    } else if ((await isChatPaused(item.chat)) || (await hasRecentManualReply([item.chat], pauseHours))) {
      results.push({ chat: item.chat, result: 'Mili está llevando el chat' });
      continue;
    }

    try {
      const sent = await replyToChat({ chat: item.chat, client, phone, readJid: item.chat, readId: item.lastWaId, pauseHours, extraContext });
      results.push({ chat: item.chat, result: sent ? 'respondido' : 'sin respuesta' });
    } catch (err) {
      console.error('Error respondiendo un chat pendiente:', err);
      results.push({ chat: item.chat, result: 'error' });
    }
    await sleep(randomBetween(3000, 7000));
  }

  return { pending: pending.length, results };
}
