/**
 * Carga de un turno a mano por Mili (desde Strella). Misma lógica que la carga manual del
 * panel admin (/api/admin/appointments): el turno queda confirmado directamente, en cualquier
 * horario, y la clienta queda registrada como confiable si es nueva.
 */
import crypto from 'crypto';
import { getDb } from './db';
import { normalizePhone } from './phone';
import { DEFAULT_SERVICES, MILI_WHATSAPP_NUMBER } from './constants';

export async function createManualAppointment({ name, phone, noPhone, date, time, serviceId }) {
  const clientName = String(name || '').trim();
  if (!clientName) return { error: 'Falta el nombre de la clienta' };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || '')) || !/^\d{2}:\d{2}$/.test(String(time || ''))) {
    return { error: 'Fecha u hora inválida' };
  }

  const db = await getDb();
  const service = await db.execute({ sql: 'SELECT id, name, price FROM services WHERE id = ?', args: [serviceId] });
  const serviceRow = service.rows[0] || DEFAULT_SERVICES.find(s => s.id === serviceId);
  if (!serviceRow) return { error: `No existe el servicio "${serviceId}"` };

  let finalPhone;
  if (noPhone) {
    finalPhone = `sintel_${Date.now()}_${String(Math.floor(Math.random() * 1000)).padStart(3, '0')}`;
  } else {
    finalPhone = normalizePhone(phone);
    if (!finalPhone || finalPhone.length < 6) return { error: 'Falta el teléfono de la clienta (o aclarar que no tiene celular)' };
    const owner = normalizePhone(process.env.MILI_PHONE_NUMBER || MILI_WHATSAPP_NUMBER);
    if (finalPhone.slice(-10) === owner.slice(-10)) return { error: 'Ese es el teléfono de Mili, no de una clienta' };
    // Si la clienta ya existe (aunque esté guardada con otro formato), se usa su teléfono tal cual
    const existing = await db.execute({ sql: 'SELECT phone FROM clients WHERE substr(phone, -10) = ? LIMIT 1', args: [finalPhone.slice(-10)] });
    if (existing.rows[0]) finalPhone = existing.rows[0].phone;
  }

  const taken = await db.execute({
    sql: 'SELECT client_name FROM appointments WHERE appointment_date = ? AND appointment_time = ?',
    args: [date, time],
  });
  if (taken.rows.length) return { error: `Ese horario ya está ocupado por ${taken.rows[0].client_name}` };

  const createdAt = new Date().toISOString();
  const id = crypto.randomUUID();
  await db.execute({
    sql: `INSERT INTO clients (phone, name, created_at, trust_status) VALUES (?, ?, ?, 'trusted')
          ON CONFLICT(phone) DO UPDATE SET name = excluded.name`,
    args: [finalPhone, clientName, createdAt],
  });
  await db.execute({
    sql: `INSERT INTO appointments (id, client_name, client_phone, appointment_date, appointment_time, service, price, status, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'confirmed', ?)`,
    args: [id, clientName, finalPhone, date, time, serviceRow.id, serviceRow.price || 0, createdAt],
  });

  return {
    ok: true,
    appointment: {
      id, client_name: clientName, client_phone: finalPhone, appointment_date: date, appointment_time: time,
      service: serviceRow.name, price: serviceRow.price || 0, status: 'confirmed',
    },
    sinCelular: Boolean(noPhone),
  };
}
