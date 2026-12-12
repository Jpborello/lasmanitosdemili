// Interruptor general de los WhatsApp automáticos (Strella y todos los avisos).
// En true: no sale NINGÚN WhatsApp automático (respuestas a clientas, confirmaciones,
// recordatorios, resumen a Mili, reseñas, lista de espera, alertas) y Strella no
// responde las órdenes de Mili. La web, el panel y los emails siguen funcionando igual,
// y no se borra ningún dato.
// Para volver a prender todo: crear de nuevo la instancia en Evolution (se borró el
// 11/12/2026), escanear el QR, configurar el webhook, actualizar EVOLUTION_API_KEY en
// Vercel, y recién ahí poner false acá, commitear y pushear.
export const WHATSAPP_OFF = true;
