// Interruptor general de los WhatsApp automáticos (Strella y todos los avisos).
// En true: no sale NINGÚN WhatsApp automático (respuestas a clientas, confirmaciones,
// recordatorios, resumen a Mili, reseñas, lista de espera, alertas) y Strella no
// responde las órdenes de Mili. La web, el panel y los emails siguen funcionando igual,
// y no se borra ningún dato.
// Para volver a prender todo: poner false acá, commitear y pushear.
// (Se apagó el 11/12/2026, se prendió el 20/12/2026 y se apagó de nuevo el 27/12/2026, hasta nuevo aviso.)
export const WHATSAPP_OFF = true;
