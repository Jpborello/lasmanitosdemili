/**
 * Módulo para el envío automático de mensajes de WhatsApp
 * Soporta Evolution API, Green API, UltraMsg y Meta Cloud API (en ese orden de prioridad).
 */

import { pickOne, isAutomatedText } from './humanize';
import { WHATSAPP_OFF } from './whatsappOff';

/**
 * Formatear número telefónico para formato internacional E.164 (ej: 5493413022674)
 */
export function formatPhoneNumber(phone) {
  if (!phone) return '';
  let clean = phone.replace(/\D/g, '');
  
  // Si empieza con 0 en Argentina, quitarlo
  if (clean.startsWith('0')) {
    clean = clean.substring(1);
  }
  
  // Si no tiene código de país Argentina (54), agregarlo
  if (!clean.startsWith('54')) {
    clean = `54${clean}`;
  }
  
  // Si en Argentina falta el 9 después de 54 (ej: 5411...), agregarlo (54911...)
  if (clean.startsWith('54') && !clean.startsWith('549')) {
    clean = `549${clean.substring(2)}`;
  }

  return clean;
}

/**
 * Enviar un texto por Evolution API (v2). `number` puede ser el número en formato
 * internacional (5493413022674) o un JID de WhatsApp (ej. ...@s.whatsapp.net / @lid).
 * Guarda el id del mensaje enviado para que el bot sepa que no lo escribió Mili a mano.
 */
function evolutionConfig() {
  return {
    baseUrl: (process.env.EVOLUTION_API_URL || '').replace(/\/+$/, ''),
    apiKey: process.env.EVOLUTION_API_KEY,
    instance: encodeURIComponent(process.env.EVOLUTION_INSTANCE || ''),
  };
}

/**
 * Marca un mensaje recibido como leído (los tildes azules), como haría una persona
 * al abrir el chat. Si falla no pasa nada: es solo cosmético.
 */
export async function markEvolutionRead(remoteJid, id) {
  if (WHATSAPP_OFF) return;
  const { baseUrl, apiKey, instance } = evolutionConfig();
  if (process.env.EVOLUTION_DRY_RUN === 'true') return;
  try {
    await fetch(`${baseUrl}/chat/markMessageAsRead/${instance}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: apiKey },
      body: JSON.stringify({ readMessages: [{ remoteJid, fromMe: false, id }] }),
    });
  } catch (err) {
    console.error('No se pudo marcar como leído:', err);
  }
}

/** Estado de la conexión de la instancia en Evolution ('open', 'close', 'connecting' o null si no responde). */
export async function getEvolutionState() {
  const { baseUrl, apiKey, instance } = evolutionConfig();
  try {
    const response = await fetch(`${baseUrl}/instance/connectionState/${instance}`, { headers: { apikey: apiKey } });
    if (!response.ok) return null;
    const data = await response.json();
    return data?.instance?.state || null;
  } catch {
    return null;
  }
}

async function findEvolutionContacts(where) {
  const { baseUrl, apiKey, instance } = evolutionConfig();
  const response = await fetch(`${baseUrl}/chat/findContacts/${instance}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: apiKey },
    body: JSON.stringify({ where }),
  });
  if (!response.ok) return [];
  const data = await response.json();
  return Array.isArray(data) ? data : [];
}

/**
 * Algunos chats llegan solo con un identificador interno de WhatsApp (@lid), sin el
 * número. Como respaldo, se busca en los contactos del WhatsApp de Mili el contacto
 * con número que tiene el MISMO nombre de perfil que ese @lid. Solo se usa si hay
 * exactamente uno (si hay dos "Eli" con número, no se adivina). El resultado se guarda
 * para no repetir la búsqueda.
 */
export async function resolvePhoneFromLid(lid) {
  if (!lid || !lid.endsWith('@lid')) return null;
  const { getLidPhone, saveLidPhone } = await import('./botStore');

  const cached = await getLidPhone(lid);
  if (cached) return cached;

  try {
    const [lidContact] = await findEvolutionContacts({ remoteJid: lid });
    const name = lidContact?.pushName?.trim();
    if (!name) return null;

    const sameName = (await findEvolutionContacts({ pushName: name }))
      .filter(c => c.pushName?.trim() === name && c.remoteJid?.endsWith('@s.whatsapp.net'));
    if (sameName.length !== 1) return null;

    const phone = sameName[0].remoteJid.split('@')[0];
    await saveLidPhone(lid, phone);
    return phone;
  } catch (err) {
    console.error('No se pudo resolver el número del @lid:', err);
    return null;
  }
}

/**
 * ¿Mili escribió a mano en este chat en las últimas `hours` horas?
 * Mira el historial real de WhatsApp en Evolution (incluye lo que escribió antes de que
 * existiera el bot o desde otro dispositivo). Los mensajes que mandó el sistema no cuentan.
 * Si Evolution no responde, por las dudas se asume que sí (mejor no meterse).
 */
export async function hasRecentManualReply(jids, hours) {
  const { baseUrl, apiKey, instance } = evolutionConfig();
  const since = Math.floor(Date.now() / 1000) - hours * 3600;
  const { wasSentBySystem } = await import('./botStore');

  try {
    for (const remoteJid of [...new Set(jids.filter(Boolean))]) {
      const response = await fetch(`${baseUrl}/chat/findMessages/${instance}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', apikey: apiKey },
        body: JSON.stringify({ where: { key: { remoteJid, fromMe: true } }, limit: 20 }),
      });
      if (!response.ok) return true;
      const data = await response.json();
      const records = data?.messages?.records || (Array.isArray(data) ? data : []);
      for (const msg of records) {
        if (!msg?.key?.fromMe) continue;
        if (Number(msg.messageTimestamp) < since) continue;
        if (await wasSentBySystem(msg.key.id)) continue;
        // Confirmaciones y avisos automáticos no cuentan como "Mili escribió a mano"
        const msgText = msg.message?.conversation || msg.message?.extendedTextMessage?.text || '';
        if (isAutomatedText(msgText)) continue;
        return true;
      }
    }
    return false;
  } catch (err) {
    console.error('No se pudo revisar el historial del chat:', err);
    return true;
  }
}

/**
 * `typingMs`: si se pasa, Evolution muestra "escribiendo..." durante ese tiempo
 * antes de mandar el mensaje.
 */
export async function sendEvolutionText(number, text, { typingMs } = {}) {
  if (WHATSAPP_OFF) return { success: false, error: 'WhatsApp automático apagado' };
  const { baseUrl, apiKey, instance } = evolutionConfig();

  // Modo prueba: lee de Evolution pero nunca manda mensajes
  if (process.env.EVOLUTION_DRY_RUN === 'true') {
    console.log(`[DRY RUN] No se envía a ${number} (escribiendo ${typingMs || 0} ms):\n${text}`);
    return { success: true, data: { dryRun: true } };
  }

  const body = { number, text };
  if (typingMs) body.delay = Math.round(typingMs);

  const response = await fetch(`${baseUrl}/message/sendText/${instance}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: apiKey },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    console.error('❌ Error Evolution API:', data);
    return { success: false, error: data?.response?.message?.toString() || data?.message || 'Error en Evolution API' };
  }

  try {
    const { recordSentId } = await import('./botStore');
    await recordSentId(data?.key?.id);
  } catch (err) {
    console.error('No se pudo registrar el id del mensaje enviado:', err);
  }

  return { success: true, data };
}

export function isEvolutionConfigured() {
  return Boolean(process.env.EVOLUTION_API_URL && process.env.EVOLUTION_API_KEY && process.env.EVOLUTION_INSTANCE);
}

/**
 * Enviar mensaje de WhatsApp usando el proveedor configurado en .env.local
 */
export async function sendWhatsAppMessage({ to, text, typingMs }) {
  // Va antes de elegir proveedor, para que tampoco salga por Green API, UltraMsg o Meta
  if (WHATSAPP_OFF) return { success: false, error: 'WhatsApp automático apagado' };
  try {
    const formattedPhone = formatPhoneNumber(to);
    if (!formattedPhone) {
      return { success: false, error: 'Número de teléfono inválido' };
    }

    // 0. Evolution API (WhatsApp de Mili conectado por QR, el mismo que usa el bot)
    if (isEvolutionConfigured()) {
      const result = await sendEvolutionText(formattedPhone, text, { typingMs });
      if (result.success) console.log('✅ Mensaje WhatsApp enviado por Evolution');
      return result;
    }

    // 1. Opciones con Green API (QR directo desde celular de Mili)
    const greenInstance = process.env.GREEN_API_INSTANCE_ID;
    const greenToken = process.env.GREEN_API_TOKEN;
    const greenBaseUrl = process.env.GREEN_API_URL || 'https://api.green-api.com';

    if (greenInstance && greenToken) {
      const url = `${greenBaseUrl}/waInstance${greenInstance}/sendMessage/${greenToken}`;
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chatId: `${formattedPhone}@c.us`,
          message: text,
        }),
      });
      const data = await response.json();
      if (!response.ok) {
        console.error('❌ Error Green API:', data);
        return { success: false, error: data.message || 'Error en Green API' };
      }
      console.log('✅ Mensaje WhatsApp enviado por Green API:', data);
      return { success: true, data };
    }

    // 2. Opciones con UltraMsg (QR directo desde celular de Mili)
    const ultramsgInstance = process.env.ULTRAMSG_INSTANCE_ID;
    const ultramsgToken = process.env.ULTRAMSG_TOKEN;

    if (ultramsgInstance && ultramsgToken) {
      const url = `https://api.ultramsg.com/${ultramsgInstance}/messages/chat`;
      const params = new URLSearchParams({
        token: ultramsgToken,
        to: formattedPhone,
        body: text,
      });
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: params,
      });
      const data = await response.json();
      if (!response.ok) {
        console.error('❌ Error UltraMsg:', data);
        return { success: false, error: data.error || 'Error en UltraMsg' };
      }
      console.log('✅ Mensaje WhatsApp enviado por UltraMsg:', data);
      return { success: true, data };
    }

    // 3. Fallback: Meta Cloud API (si se usan credenciales de Meta)
    const metaToken = process.env.META_WA_TOKEN;
    const metaPhoneId = process.env.META_WA_PHONE_NUMBER_ID;

    if (metaToken && metaPhoneId) {
      const url = `https://graph.facebook.com/v18.0/${metaPhoneId}/messages`;
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${metaToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: formattedPhone,
          type: 'text',
          text: { preview_url: false, body: text },
        }),
      });
      const data = await response.json();
      if (!response.ok) {
        console.error('❌ Error Meta API:', data);
        return { success: false, error: data.error?.message || 'Error en Meta API' };
      }
      console.log('✅ Mensaje WhatsApp enviado por Meta API:', data);
      return { success: true, data };
    }

    console.warn('⚠️ No hay proveedor de WhatsApp configurado en .env.local');
    return { success: false, error: 'Proveedor no configurado' };
  } catch (error) {
    console.error('❌ Excepción al enviar WhatsApp:', error);
    return { success: false, error: error.message };
  }
}

// Link a Mis Turnos que va en los mensajes a las clientas
const MIS_TURNOS_LINE = '📲 *Mis turnos:* podés ver tus reservas cuando quieras en https://lasmanitosdemili.com.ar/mis-turnos';

/**
 * 1. Notificar a Mili cuando una clienta agenda un turno
 */
export async function notifyAdminNewAppointment(appointment) {
  const miliPhone = process.env.MILI_PHONE_NUMBER || '5493413022674';

  const message = `💅 *¡NUEVO TURNO RESERVADO!*

👤 *Clienta:* ${appointment.client_name}
📱 *Teléfono:* ${appointment.client_phone}
📅 *Fecha:* ${appointment.appointment_date}
⏰ *Hora:* ${appointment.appointment_time} hs
✨ *Servicio:* ${appointment.service}
💰 *Precio:* $${appointment.price}`;

  return await sendWhatsAppMessage({ to: miliPhone, text: message });
}

/**
 * 2. Enviar agradecimiento y datos del turno a la clienta
 */
export async function sendClientConfirmation(appointment) {
  const message = `💖 *¡Hola ${appointment.client_name}!*

Muchísimas gracias por confiar en mí y reservar tu turno en *Las Manitos de Mili* 💅✨.

📌 *Detalles de tu reserva:*
🗓️ *Fecha:* ${appointment.appointment_date}
⏰ *Hora:* ${appointment.appointment_time} hs
✨ *Servicio:* ${appointment.service}

¡Te espero con los brazos abiertos! Si tenés alguna duda o necesitás reprogramar, podés responder a este mensaje. 😊

${MIS_TURNOS_LINE}`;

  return await sendWhatsAppMessage({ to: appointment.client_phone, text: message });
}

/**
 * 3. Enviar recordatorio 1 día antes a la clienta
 */
export async function sendClientReminder(appointment, { typingMs } = {}) {
  // Varias versiones del mismo recordatorio, para no mandar siempre el mismo texto idéntico
  const firstName = String(appointment.client_name || '').split(' ')[0] || appointment.client_name;
  // "lunes 7/12" en vez de "2026-12-07"
  const d = new Date(`${appointment.appointment_date}T12:00:00`);
  const prettyDate = Number.isNaN(d.getTime())
    ? appointment.appointment_date
    : `${['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'][d.getDay()]} ${d.getDate()}/${d.getMonth() + 1}`;
  appointment = { ...appointment, appointment_date: prettyDate };
  const greeting = pickOne([`🌸 *¡Hola ${firstName}!*`, `💅 *¡Hola ${firstName}!*`, `✨ *Hola ${firstName}, ¿cómo estás?*`]);
  const body = pickOne([
    `Te recuerdo que mañana *${appointment.appointment_date}* a las *${appointment.appointment_time} hs* tenés tu turno en *Las Manitos de Mili* 💅 para *${appointment.service}*.`,
    `Te escribo para recordarte tu turno de mañana *${appointment.appointment_date}* a las *${appointment.appointment_time} hs* (${appointment.service}) en *Las Manitos de Mili* 💅`,
    `Mañana *${appointment.appointment_date}* a las *${appointment.appointment_time} hs* te espero para *${appointment.service}* en *Las Manitos de Mili* 💅`,
  ]);
  const closing = pickOne([
    'Si tenés algún inconveniente, avisame con anticipación porfa. ¡Nos vemos mañana! 🥰',
    'Cualquier cosa que te surja, avisame con tiempo así reacomodo. ¡Te espero! 🥰',
    'Si no podés venir, avisame así le doy el lugar a otra clienta. ¡Nos vemos! 💖',
  ]);

  const message = `${greeting}\n\n${body}\n\n${closing}\n\n${MIS_TURNOS_LINE}`;

  return await sendWhatsAppMessage({ to: appointment.client_phone, text: message, typingMs });
}

/**
 * 4. Avisar a Mili que una clienta restringida reservó y su seña está pendiente de aprobación
 */
export async function notifyAdminDepositPending(appointment, depositAmount) {
  const miliPhone = process.env.MILI_PHONE_NUMBER || '5493413022674';

  const message = `⚠️ *SEÑA PENDIENTE DE APROBACIÓN*

👤 *Clienta:* ${appointment.client_name} (restringida por incumplimientos previos)
📱 *Teléfono:* ${appointment.client_phone}
📅 *Fecha:* ${appointment.appointment_date}
⏰ *Hora:* ${appointment.appointment_time} hs
✨ *Servicio:* ${appointment.service}
💰 *Seña requerida:* $${depositAmount}

El turno queda en espera hasta que confirmes el pago de la seña desde el panel de Turnos.`;

  return await sendWhatsAppMessage({ to: miliPhone, text: message });
}

/**
 * 5. Avisar a la clienta restringida que su turno quedó a la espera del pago de la seña
 */
export async function sendClientDepositInstructions(appointment, depositAmount, instructions) {
  const instructionsBlock = instructions && instructions.trim()
    ? `\n\n📌 *Cómo pagar:*\n${instructions.trim()}`
    : '';

  const message = `💅 *¡Hola ${appointment.client_name}!*

Tu turno para el *${appointment.appointment_date}* a las *${appointment.appointment_time} hs* (${appointment.service}) quedó reservado, pero está sujeto al pago de una seña de *$${depositAmount}*.

Por motivos de tiempo y valorando mi trabajo y el tiempo de las demás clientas, para las reservas se debe realizar un depósito de $${depositAmount}, el cual será reintegrado al finalizar el trabajo. Si el turno no se cancela con 24 horas de anticipación, la seña no será devuelta y se procederá a la inmediata expulsión del salón. Espero sepas entender, ¡muchas gracias! 💖${instructionsBlock}

Ni bien reciba tu pago, te confirmo el turno por acá. 😊

${MIS_TURNOS_LINE}`;

  return await sendWhatsAppMessage({ to: appointment.client_phone, text: message });
}
