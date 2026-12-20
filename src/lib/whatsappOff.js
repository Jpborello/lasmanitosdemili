// Interruptor general de los WhatsApp automáticos (Strella y todos los avisos).
// En true: no sale NINGÚN WhatsApp automático (respuestas a clientas, confirmaciones,
// recordatorios, resumen a Mili, reseñas, lista de espera, alertas) y Strella no
// responde las órdenes de Mili. La web, el panel y los emails siguen funcionando igual,
// y no se borra ningún dato.
// Para apagar todo de nuevo: poner true acá, commitear y pushear.
// (Se apagó el 11/12/2026 y se volvió a prender el 20/12/2026.)
export const WHATSAPP_OFF = false;
