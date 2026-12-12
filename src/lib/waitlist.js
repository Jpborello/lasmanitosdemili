/**
 * Lista de espera: si un día está completo, la clienta se anota para ese día. Cuando aparece
 * lugar ese día (alguien cancela, o Mili habilita un horario), Strella les avisa a las anotadas
 * con los horarios libres; la primera que confirma se lo lleva (lo reserva el bot como siempre).
 *
 * Nunca avisa de noche: si se libera algo de noche, el aviso sale con la tanda de la mañana
 * o con la de las 17 hs (las dos llaman a checkWaitlist).
 */
import { getDb } from './db';
import { getAvailableTimes, getBookingSettings } from './availability';
import { todayAR } from './turno20';
import { isQuietHours } from './humanize';
import { sendWhatsAppMessage } from './whatsapp';
import { isChatTurnedOff } from './botStore';
import { WHATSAPP_OFF } from './whatsappOff';

const DAY_NAMES = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
let ready = false;

async function getWaitlistDb() {
  const db = await getDb();
  if (!ready) {
    await db.execute(`
      CREATE TABLE IF NOT EXISTS waitlist (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        phone TEXT NOT NULL,
        name TEXT NOT NULL,
        date TEXT NOT NULL,
        created_at TEXT NOT NULL,
        notified_at TEXT
      )
    `);
    await db.execute('CREATE UNIQUE INDEX IF NOT EXISTS idx_waitlist_phone_date ON waitlist(phone, date)');
    ready = true;
  }
  return db;
}

export const prettyDate = date => {
  const d = new Date(`${date}T12:00:00`);
  return `${DAY_NAMES[d.getDay()]} ${d.getDate()}/${d.getMonth() + 1}`;
};

export async function addToWaitlist({ phone, name, date }) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) return { error: 'Fecha inválida' };
  if (date < todayAR()) return { error: 'Esa fecha ya pasó' };
  const db = await getWaitlistDb();
  await db.execute({
    sql: `INSERT INTO waitlist (phone, name, date, created_at) VALUES (?, ?, ?, ?)
          ON CONFLICT(phone, date) DO UPDATE SET notified_at = NULL`,
    args: [phone, name, date, new Date().toISOString()],
  });
  return { ok: true, fecha: date };
}

export async function listWaitlist() {
  const db = await getWaitlistDb();
  const r = await db.execute({
    sql: 'SELECT name, phone, date, notified_at FROM waitlist WHERE date >= ? ORDER BY date, id',
    args: [todayAR()],
  });
  return r.rows;
}

/**
 * Avisa a las anotadas en lista de espera de los días que ahora tienen lugar.
 * `onlyDate`: revisar solo ese día (por ejemplo, justo después de una cancelación).
 * Devuelve cuántos avisos mandó.
 */
export async function checkWaitlist({ onlyDate } = {}) {
  if (WHATSAPP_OFF || isQuietHours()) return 0;
  const db = await getWaitlistDb();
  const pending = await db.execute({
    sql: `SELECT id, phone, name, date FROM waitlist
          WHERE notified_at IS NULL AND date >= ? ${onlyDate ? 'AND date = ?' : ''}
          ORDER BY date, id`,
    args: onlyDate ? [todayAR(), onlyDate] : [todayAR()],
  });
  if (!pending.rows.length) return 0;

  const settings = await getBookingSettings(db);
  const freeByDate = {};
  let sent = 0;
  for (const entry of pending.rows) {
    if (!(entry.date in freeByDate)) {
      freeByDate[entry.date] = (await getAvailableTimes(db, entry.date, settings)).available;
    }
    const free = freeByDate[entry.date];
    if (!free.length) continue;
    if (await isChatTurnedOff(`549${String(entry.phone).slice(-10)}@s.whatsapp.net`)) continue;

    const firstName = String(entry.name).split(' ')[0];
    const times = free.map(t => `*${t}*`).join(', ');
    const res = await sendWhatsAppMessage({
      to: entry.phone,
      text: `¡Hola ${firstName}! 💅 Soy Strella, la asistente de Mili.\n\nSe liberó lugar el *${prettyDate(entry.date)}* (estabas en la lista de espera): ${times}.\n\nSi lo querés, respondeme con el horario y te lo reservo. ¡Ojo que se lo lleva la primera que confirma! ✨`,
    });
    if (res?.success) {
      await db.execute({ sql: 'UPDATE waitlist SET notified_at = ? WHERE id = ?', args: [new Date().toISOString(), entry.id] });
      sent++;
    }
  }
  return sent;
}
