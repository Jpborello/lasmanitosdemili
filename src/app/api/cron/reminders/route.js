import { NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { sendClientReminder, sendWhatsAppMessage } from '@/lib/whatsapp';
import { sendClientReminderEmail } from '@/lib/email';
import { sleep, randomBetween, pickOne } from '@/lib/humanize';
import { isChatTurnedOff } from '@/lib/botStore';
import { checkWaitlist, prettyDate } from '@/lib/waitlist';
import { isNoPhone } from '@/lib/phone';
import { MILI_WHATSAPP_NUMBER } from '@/lib/constants';
import { WHATSAPP_OFF } from '@/lib/whatsappOff';

export const maxDuration = 300;

const SITE_URL = `https://www.${process.env.SITE_HOST || 'lasmanitosdemili.com.ar'}`;
const OWNER_LAST10 = String(process.env.MILI_PHONE_NUMBER || MILI_WHATSAPP_NUMBER).replace(/\D/g, '').slice(-10);
// Tiempo total que puede usar esta tanda (el límite de la función es 300 s)
const TIME_BUDGET_MS = 240000;

const arDate = (offsetDays = 0) =>
  new Date(Date.now() + offsetDays * 86400000).toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' });

/**
 * ¿Se le puede escribir a este teléfono? No a clientas sin celular, no al número de Mili
 * (sus turnos cargados como "Yo") y no a chats donde Mili apagó el bot.
 */
async function canMessage(phone) {
  if (!phone || isNoPhone(phone)) return false;
  const last10 = String(phone).replace(/\D/g, '').slice(-10);
  if (last10.length < 8 || last10 === OWNER_LAST10) return false;
  return !(await isChatTurnedOff(`549${last10}@s.whatsapp.net`));
}

async function ensureReviewTable(db) {
  await db.execute(`
    CREATE TABLE IF NOT EXISTS review_requests (
      appointment_id TEXT PRIMARY KEY,
      phone TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `);
}

/**
 * Tanda diaria de las 17 hs (ver vercel.json):
 * 1. Resumen de la agenda de mañana para Mili (a su propio WhatsApp).
 * 2. Recordatorios a las clientas con turno mañana.
 * 3. Pedido de reseña a las clientas que vinieron (turnos de los últimos 3 días).
 * 4. Avisos de la lista de espera, si se liberó lugar.
 */
export async function GET(request) {
  try {
    const authHeader = request.headers.get('authorization');
    const { searchParams } = new URL(request.url);
    const expectedSecret = process.env.CRON_SECRET;
    if (!expectedSecret) {
      console.error('CRON_SECRET no está configurado: se rechaza la ejecución del cron por seguridad.');
      return NextResponse.json({ error: 'CRON_SECRET no configurado en el servidor.' }, { status: 500 });
    }
    if (authHeader !== `Bearer ${expectedSecret}` && searchParams.get('secret') !== expectedSecret) {
      return NextResponse.json({ error: 'No autorizado' }, { status: 401 });
    }

    const startedAt = Date.now();
    const hasTime = () => Date.now() - startedAt < TIME_BUDGET_MS;
    const tomorrowStr = arDate(1);
    const db = await getDb();

    const result = await db.execute({
      // service_name: nombre del servicio (con "AS service" chocaba con la columna a.service)
      sql: `SELECT a.*, COALESCE(s.name, a.service) AS service_name
            FROM appointments a LEFT JOIN services s ON s.id = a.service
            WHERE a.appointment_date = ? AND a.status IN ('confirmed', 'pending_deposit', 'pending_payment')
            ORDER BY a.appointment_time`,
      args: [tomorrowStr],
    });
    const tomorrowAppts = result.rows.map(r => ({ ...r, service: r.service_name }));

    // WhatsApp apagado: solo salen los recordatorios por email
    if (WHATSAPP_OFF) {
      let emails = 0;
      for (const appt of tomorrowAppts.filter(a => a.status === 'confirmed' && a.client_email)) {
        await sendClientReminderEmail(appt)
          .then(() => { emails++; })
          .catch(err => console.error(`Error recordatorio email ${appt.client_name}:`, err));
      }
      return NextResponse.json({ success: true, tomorrow: tomorrowStr, off: 'WhatsApp automático apagado', emails });
    }

    // 1. Resumen para Mili
    let summarySent = false;
    try {
      const lines = tomorrowAppts.map(a =>
        `• *${a.appointment_time}* ${a.client_name} — ${a.service}${a.status !== 'confirmed' ? ' _(pendiente de seña)_' : ''}`
      );
      const text = tomorrowAppts.length
        ? `📋 *Tu agenda de mañana (${prettyDate(tomorrowStr)})*\n\n${lines.join('\n')}\n\nTotal: ${tomorrowAppts.length} turno${tomorrowAppts.length === 1 ? '' : 's'} 💅`
        : `📋 *Tu agenda de mañana (${prettyDate(tomorrowStr)})*\n\nNo tenés turnos 🌸`;
      const res = await sendWhatsAppMessage({ to: process.env.MILI_PHONE_NUMBER || MILI_WHATSAPP_NUMBER, text });
      summarySent = Boolean(res?.success);
    } catch (err) {
      console.error('Error mandando el resumen a Mili:', err);
    }

    // 2. Recordatorios (solo turnos confirmados)
    let remindersSent = 0;
    let first = true;
    for (const appt of tomorrowAppts.filter(a => a.status === 'confirmed')) {
      if (appt.client_email) {
        await sendClientReminderEmail(appt).catch(err => console.error(`Error recordatorio email ${appt.client_name}:`, err));
      }
      if (!(await canMessage(appt.client_phone))) continue;
      // Espaciados y con "escribiendo...": ráfagas de mensajes iguales son patrón de spam para Meta
      if (!first && hasTime()) await sleep(randomBetween(2000, 5000));
      first = false;
      try {
        const res = await sendClientReminder(appt, { typingMs: hasTime() ? randomBetween(2000, 4000) : undefined });
        if (res?.success) remindersSent++;
      } catch (err) {
        console.error(`Error enviando recordatorio a ${appt.client_name}:`, err);
      }
    }

    // 3. Pedido de reseña (turnos de los últimos 3 días, una vez por turno y como mucho
    //    una vez cada 60 días por clienta). Solo si queda tiempo; lo que no entre, sale mañana.
    let reviewsSent = 0;
    try {
      await ensureReviewTable(db);
      const past = await db.execute({
        sql: `SELECT a.id, a.client_name, a.client_phone FROM appointments a
              WHERE a.appointment_date >= ? AND a.appointment_date < ? AND a.status = 'confirmed'
                AND a.id NOT IN (SELECT appointment_id FROM review_requests)
              ORDER BY a.appointment_date, a.appointment_time`,
        args: [arDate(-3), arDate(0)],
      });
      const since60 = new Date(Date.now() - 60 * 86400000).toISOString();
      for (const appt of past.rows) {
        if (!hasTime()) break;
        const last10 = String(appt.client_phone).replace(/\D/g, '').slice(-10);
        const recent = await db.execute({
          sql: 'SELECT 1 FROM review_requests WHERE substr(phone, -10) = ? AND created_at >= ? LIMIT 1',
          args: [last10, since60],
        });
        // Se marca igual aunque no se mande, para no volver a evaluarlo todos los días
        await db.execute({
          sql: 'INSERT OR IGNORE INTO review_requests (appointment_id, phone, created_at) VALUES (?, ?, ?)',
          args: [appt.id, appt.client_phone, new Date().toISOString()],
        });
        if (recent.rows.length || !(await canMessage(appt.client_phone))) continue;

        const firstName = String(appt.client_name).split(' ')[0];
        await sleep(randomBetween(2000, 4000));
        const res = await sendWhatsAppMessage({
          to: appt.client_phone,
          typingMs: randomBetween(2000, 3500),
          text: pickOne([
            `¡Hola ${firstName}! 🤍 Soy Strella, la asistente de Mili. ¿Cómo quedaron tus uñas? Si tenés un minutito, nos ayudaría un montón que dejes tu opinión acá: ${SITE_URL}/#opiniones 💅`,
            `Hola ${firstName} 💅 ¡Gracias por venir! Si te gustó cómo quedaron, ¿nos dejás una opinioncita? Nos ayuda muchísimo: ${SITE_URL}/#opiniones ✨`,
          ]),
        });
        if (res?.success) reviewsSent++;
      }
    } catch (err) {
      console.error('Error en pedidos de reseña:', err);
    }

    // 4. Lista de espera
    const waitlistNotified = hasTime() ? await checkWaitlist().catch(() => 0) : 0;

    return NextResponse.json({
      success: true,
      tomorrow: tomorrowStr,
      summarySent,
      found: tomorrowAppts.length,
      remindersSent,
      reviewsSent,
      waitlistNotified,
    });
  } catch (error) {
    console.error('Error en la tanda de las 17 hs:', error);
    return NextResponse.json({ error: 'Error procesando la tanda diaria' }, { status: 500 });
  }
}
