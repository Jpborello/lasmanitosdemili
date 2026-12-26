/**
 * Lista de espera: cuando se libera un lugar, Strella se lo ofrece a UNA clienta por vez.
 *
 * - Orden: primero las que esperan ese día (la que se anotó antes va primero) y después las que
 *   esperan otros días, también por orden de anotación.
 * - La clienta tiene 1 hora para confirmar. Mientras tanto el lugar queda guardado: no lo puede
 *   reservar otra por la web ni por el bot (Mili sí puede usarlo a mano).
 * - Si no contesta o dice que no, se le ofrece a la siguiente.
 * - Nunca de noche, ni tan tarde que la hora para contestar caiga de noche.
 *
 * checkWaitlist() se puede llamar las veces que haga falta: cierra las ofertas vencidas y manda
 * las que correspondan. La llaman las cancelaciones, los mensajes que entran, el chequeo
 * del servidor (/api/health/whatsapp) y las tandas de la mañana y de las 17 hs.
 */
import { getAvailableTimes, getBookingSettings } from './availability';
import { todayAR } from './turno20';
import { isQuietHours, sleep, randomBetween } from './humanize';
import { sendWhatsAppMessage, getEvolutionState } from './whatsapp';
import { isChatTurnedOff, saveAssistant, getHealth, setHealth } from './botStore';
import { getWaitlistDb, last10 } from './waitlistDb';
import { WHATSAPP_OFF } from './whatsappOff';

const DAY_NAMES = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
const MINUTE = 60 * 1000;
const OFFER_MS = 60 * MINUTE;
// Si la clienta está contestando justo cuando vence, se le da este margen (hasta 2 hs en total)
const TALKING_MS = 15 * MINUTE;
const MAX_OFFER_MS = 2 * OFFER_MS;
// No se ofrece un lugar que empieza en menos de esto: no llegaría a confirmar y venir
const MIN_LEAD_MS = 2 * 60 * MINUTE;
// A quien espera otro día se le ofrece como mucho hasta esta cantidad de días después del que quería
const LATER_DAYS = 3;
const MAX_OFFERS_PER_DAY = 2;
const MAX_SENDS_PER_RUN = 5;

const chatOf = phone => `549${last10(phone)}@s.whatsapp.net`;
const slotStart = (date, time) => new Date(`${date}T${time}:00-03:00`).getTime();
const addDays = (date, days) => {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};
const hourAR = iso => new Date(iso).toLocaleTimeString('en-GB', {
  timeZone: 'America/Argentina/Buenos_Aires', hour: '2-digit', minute: '2-digit',
});

export const prettyDate = date => {
  const d = new Date(`${date}T12:00:00`);
  return `${DAY_NAMES[d.getDay()]} ${d.getDate()}/${d.getMonth() + 1}`;
};

export async function addToWaitlist({ phone, name, date }) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) return { error: 'Fecha inválida' };
  if (date < todayAR()) return { error: 'Esa fecha ya pasó' };
  const db = await getWaitlistDb();
  // Si ya estaba anotada conserva su lugar en la fila (no se toca created_at)
  await db.execute({
    sql: `INSERT INTO waitlist (phone, name, date, created_at) VALUES (?, ?, ?, ?)
          ON CONFLICT(phone, date) DO UPDATE SET notified_at = NULL`,
    args: [phone, name, date, new Date().toISOString()],
  });
  return { ok: true, fecha: date };
}

/** Saca a la clienta de la lista de espera (de un día, o de todos si no se pasa fecha). */
export async function removeFromWaitlist({ phone, date }) {
  const db = await getWaitlistDb();
  const r = await db.execute({
    sql: `DELETE FROM waitlist WHERE substr(phone, -10) = ? ${date ? 'AND date = ?' : ''}`,
    args: date ? [last10(phone), date] : [last10(phone)],
  });
  return r.rowsAffected;
}

export async function listWaitlist() {
  const db = await getWaitlistDb();
  const r = await db.execute({
    sql: 'SELECT name, phone, date, notified_at FROM waitlist WHERE date >= ? ORDER BY date, id',
    args: [todayAR()],
  });
  return r.rows;
}

/** Ofertas que están esperando respuesta ahora. */
export async function listActiveOffers() {
  const db = await getWaitlistDb();
  const r = await db.execute({
    sql: "SELECT name, phone, date, time, expires_at FROM waitlist_offers WHERE status = 'active' AND expires_at > ? ORDER BY date, time",
    args: [new Date().toISOString()],
  });
  return r.rows.map(o => ({ ...o, vence: hourAR(o.expires_at) }));
}

/** Última oferta de las últimas 24 hs a esta clienta, si está activa o se le venció. */
export async function getRecentOffer(phone) {
  const db = await getWaitlistDb();
  const r = await db.execute({
    sql: 'SELECT date, time, status, expires_at FROM waitlist_offers WHERE phone = ? AND offered_at >= ? ORDER BY id DESC LIMIT 1',
    args: [last10(phone), new Date(Date.now() - 24 * 60 * MINUTE).toISOString()],
  });
  const offer = r.rows[0];
  if (!offer || !['active', 'expired'].includes(offer.status)) return null;
  const active = offer.status === 'active' && offer.expires_at > new Date().toISOString();
  return { date: offer.date, time: offer.time, active, vence: hourAR(offer.expires_at) };
}

export async function hasActiveOffer(phone) {
  return Boolean((await getRecentOffer(phone))?.active);
}

/** La clienta dijo que no: el lugar pasa a la siguiente. */
export async function declineOffer(phone) {
  const db = await getWaitlistDb();
  const r = await db.execute({
    sql: "UPDATE waitlist_offers SET status = 'declined' WHERE phone = ? AND status = 'active'",
    args: [last10(phone)],
  });
  return r.rowsAffected > 0;
}

/**
 * Se liberó un lugar (cancelación u horario habilitado): lo anota y lo ofrece ya mismo.
 * `excludePhone`: la clienta que lo canceló, para no ofrecerle su propio turno.
 */
export async function slotFreed({ date, time, excludePhone }) {
  const db = await getWaitlistDb();
  await db.execute({
    sql: `INSERT INTO waitlist_freed (date, time, exclude_phone, freed_at) VALUES (?, ?, ?, ?)
          ON CONFLICT(date, time) DO UPDATE SET exclude_phone = excluded.exclude_phone, freed_at = excluded.freed_at`,
    args: [date, time, last10(excludePhone) || null, new Date().toISOString()],
  });
  return checkWaitlist();
}

async function setOfferStatus(db, id, status) {
  await db.execute({ sql: "UPDATE waitlist_offers SET status = ? WHERE id = ? AND status = 'active'", args: [status, id] });
}

/** Cierra las ofertas activas que ya se tomaron, vencieron o dejaron de tener sentido. */
async function settleOffers(db, freeTimes) {
  const now = Date.now();
  const active = await db.execute("SELECT * FROM waitlist_offers WHERE status = 'active'");
  for (const offer of active.rows) {
    const booked = await db.execute({
      sql: 'SELECT client_phone FROM appointments WHERE appointment_date = ? AND appointment_time = ?',
      args: [offer.date, offer.time],
    });
    if (booked.rows[0]) {
      const accepted = last10(booked.rows[0].client_phone) === offer.phone;
      await setOfferStatus(db, offer.id, accepted ? 'accepted' : 'cancelled');
      // Ya consiguió su lugar: sale de la lista de espera
      if (accepted) await removeFromWaitlist({ phone: offer.phone });
      continue;
    }
    if (!(await freeTimes(offer.date)).includes(offer.time)) {
      await setOfferStatus(db, offer.id, 'cancelled'); // Mili bloqueó el horario, o ya pasó
      continue;
    }
    if (new Date(offer.expires_at).getTime() > now) continue;

    const last = await db.execute({
      sql: "SELECT MAX(created_at) AS at FROM bot_messages WHERE chat = ? AND role = 'user' AND created_at > ?",
      args: [chatOf(offer.phone), offer.offered_at],
    });
    const until = last.rows[0]?.at
      ? Math.min(new Date(last.rows[0].at).getTime() + TALKING_MS, new Date(offer.offered_at).getTime() + MAX_OFFER_MS)
      : 0;
    if (until > now) {
      await db.execute({ sql: "UPDATE waitlist_offers SET expires_at = ? WHERE id = ? AND status = 'active'", args: [new Date(until).toISOString(), offer.id] });
    } else {
      await setOfferStatus(db, offer.id, 'expired');
    }
  }
}

/** Quién sigue en la fila para un lugar (o null si no queda nadie). */
async function nextCandidate(db, { date, time, excludePhone }, entries) {
  const exact = entries.filter(e => e.date === date);
  const others = entries.filter(e => e.date !== date && date <= addDays(e.date, LATER_DAYS));
  const seen = new Set();
  const today = new Date(`${todayAR()}T00:00:00-03:00`).toISOString();

  for (const entry of [...exact, ...others]) {
    const phone = last10(entry.phone);
    if (seen.has(phone) || phone === excludePhone) continue;
    seen.add(phone);

    const offers = await db.execute({
      sql: 'SELECT date, time, status, offered_at FROM waitlist_offers WHERE phone = ?',
      args: [phone],
    });
    if (offers.rows.some(o => o.status === 'active' || (o.date === date && o.time === time))) continue;
    if (offers.rows.filter(o => o.offered_at >= today).length >= MAX_OFFERS_PER_DAY) continue;

    // Ya tiene turno: ese mismo día, o (si espera otro día) antes del lugar que se ofrece
    const own = await db.execute({
      sql: 'SELECT appointment_date AS d FROM appointments WHERE substr(client_phone, -10) = ? AND appointment_date >= ?',
      args: [phone, todayAR()],
    });
    if (own.rows.some(a => a.d === date || (entry.date !== date && a.d < date))) continue;

    const blocked = await db.execute({
      sql: "SELECT 1 FROM clients WHERE substr(phone, -10) = ? AND trust_status = 'blocked' LIMIT 1",
      args: [phone],
    });
    if (blocked.rows.length || (await isChatTurnedOff(chatOf(phone)))) continue;
    return entry;
  }
  return null;
}

async function sendOffer(db, { date, time }, entry) {
  const phone = last10(entry.phone);
  const now = Date.now();
  const expiresAt = new Date(now + OFFER_MS).toISOString();
  let offerId;
  try {
    // Primero se guarda el lugar y después se manda: si otro proceso ganó de mano, falla acá
    const r = await db.execute({
      sql: `INSERT INTO waitlist_offers (phone, name, date, time, status, offered_at, expires_at)
            VALUES (?, ?, ?, ?, 'active', ?, ?)`,
      args: [phone, entry.name, date, time, new Date(now).toISOString(), expiresAt],
    });
    offerId = Number(r.lastInsertRowid);
  } catch (err) {
    if (String(err?.message || '').includes('UNIQUE')) return false;
    throw err;
  }

  const firstName = String(entry.name).trim().split(' ')[0];
  const why = entry.date === date
    ? 'Como estabas en la lista de espera, te lo ofrezco a vos primero.'
    : `Sé que esperabas para el ${prettyDate(entry.date)}, pero por si te sirve te lo ofrezco a vos.`;
  const text = `💅 *¡Hola ${firstName}!* Soy Strella, la asistente de Mili.\n\nSe liberó un lugar el *${prettyDate(date)} a las ${time}*. ${why}\n\nTe lo guardo *1 hora*, hasta las *${hourAR(expiresAt)}*. ¿Lo querés? Si no me contestás, se lo paso a la siguiente ✨`;

  const res = await sendWhatsAppMessage({ to: entry.phone, text, typingMs: randomBetween(2000, 3500) });
  if (!res?.success) {
    await setOfferStatus(db, offerId, 'failed');
    return false;
  }
  await db.execute({ sql: 'UPDATE waitlist SET notified_at = ? WHERE id = ?', args: [new Date().toISOString(), entry.id] });
  // Queda en la charla, así Strella entiende un "sí, dale" a secas
  await saveAssistant(chatOf(phone), text);
  return true;
}

/** Cierra ofertas vencidas y ofrece los lugares libres a la que sigue. Devuelve cuántas ofertas mandó. */
export async function checkWaitlist() {
  if (WHATSAPP_OFF || isQuietHours()) return 0;
  const db = await getWaitlistDb();
  const settings = await getBookingSettings(db);
  const cache = {};
  const freeTimes = async date => {
    cache[date] ??= (await getAvailableTimes(db, date, settings, { ignoreHolds: true })).available;
    return cache[date];
  };

  await settleOffers(db, freeTimes);

  // La hora para contestar tiene que caer entera de día
  if (isQuietHours(new Date(Date.now() + OFFER_MS))) return 0;

  const entries = (await db.execute({
    sql: 'SELECT id, phone, name, date, created_at FROM waitlist WHERE date >= ? ORDER BY created_at, id',
    args: [todayAR()],
  })).rows;
  if (!entries.length) return 0;

  const freed = (await db.execute({
    sql: 'SELECT date, time, exclude_phone FROM waitlist_freed WHERE date >= ?',
    args: [todayAR()],
  })).rows;

  const slots = new Map();
  for (const f of freed) slots.set(`${f.date}_${f.time}`, { date: f.date, time: f.time, excludePhone: f.exclude_phone });
  for (const date of new Set(entries.map(e => e.date))) {
    for (const time of await freeTimes(date)) {
      if (!slots.has(`${date}_${time}`)) slots.set(`${date}_${time}`, { date, time });
    }
  }

  const held = new Set((await db.execute("SELECT date, time FROM waitlist_offers WHERE status = 'active'")).rows.map(o => `${o.date}_${o.time}`));
  let sent = 0;
  for (const [key, slot] of [...slots].sort(([a], [b]) => a.localeCompare(b))) {
    if (sent >= MAX_SENDS_PER_RUN) break;
    if (held.has(key) || slotStart(slot.date, slot.time) - Date.now() < MIN_LEAD_MS) continue;
    if (!(await freeTimes(slot.date)).includes(slot.time)) continue;

    const entry = await nextCandidate(db, slot, entries);
    if (!entry) continue;

    // Sin conexión no se ofrece nada: si no, se "gastarían" clientas de la fila sin avisarles
    if (sent === 0 && process.env.EVOLUTION_DRY_RUN !== 'true' && (await getEvolutionState()) !== 'open') return 0;
    if (sent > 0) await sleep(randomBetween(2000, 5000));

    // Si nadie de ese día lo toma, sigue con las que esperan otros días
    await db.execute({
      sql: 'INSERT OR IGNORE INTO waitlist_freed (date, time, freed_at) VALUES (?, ?, ?)',
      args: [slot.date, slot.time, new Date().toISOString()],
    });
    if (await sendOffer(db, slot, entry)) sent++;
  }
  return sent;
}

/** Igual que checkWaitlist, pero como mucho una vez cada 2 minutos (se llama con cada mensaje que entra). */
export async function tickWaitlist() {
  const last = await getHealth('waitlist_tick_at');
  if (last && Date.now() - new Date(last).getTime() < 2 * MINUTE) return 0;
  await setHealth('waitlist_tick_at', new Date().toISOString());
  return checkWaitlist();
}
