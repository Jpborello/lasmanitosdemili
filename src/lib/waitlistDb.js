/**
 * Tablas de la lista de espera y consulta de los lugares "guardados".
 * Está separado de waitlist.js para que availability.js lo pueda usar sin importarse en círculo.
 *
 * - waitlist: qué clienta espera qué día.
 * - waitlist_offers: a quién se le ofreció cada lugar y qué pasó
 *   (active / accepted / declined / expired / cancelled / failed).
 * - waitlist_freed: lugares que se liberaron, para ofrecerlos también a las que esperan otro día.
 */
import { getDb } from './db';

export const last10 = phone => String(phone || '').replace(/\D/g, '').slice(-10);

let ready = false;

export async function getWaitlistDb() {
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
    await db.execute(`
      CREATE TABLE IF NOT EXISTS waitlist_offers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        phone TEXT NOT NULL,
        name TEXT NOT NULL,
        date TEXT NOT NULL,
        time TEXT NOT NULL,
        status TEXT NOT NULL,
        offered_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      )
    `);
    // La base garantiza una sola oferta activa por lugar y por clienta, aunque dos procesos
    // corran a la vez (por ejemplo, un mensaje entrante y el chequeo del servidor).
    await db.execute("CREATE UNIQUE INDEX IF NOT EXISTS idx_offers_active_slot ON waitlist_offers(date, time) WHERE status = 'active'");
    await db.execute("CREATE UNIQUE INDEX IF NOT EXISTS idx_offers_active_phone ON waitlist_offers(phone) WHERE status = 'active'");
    await db.execute(`
      CREATE TABLE IF NOT EXISTS waitlist_freed (
        date TEXT NOT NULL,
        time TEXT NOT NULL,
        exclude_phone TEXT,
        freed_at TEXT NOT NULL,
        PRIMARY KEY (date, time)
      )
    `);
    ready = true;
  }
  return db;
}

/** Horarios de un día guardados para una clienta de la lista de espera (salvo los de `forPhone`). */
export async function getHeldTimes(date, forPhone) {
  const db = await getWaitlistDb();
  const r = await db.execute({
    sql: "SELECT time, phone FROM waitlist_offers WHERE status = 'active' AND date = ? AND expires_at > ?",
    args: [date, new Date().toISOString()],
  });
  const own = last10(forPhone);
  return r.rows.filter(o => !own || o.phone !== own).map(o => o.time);
}
