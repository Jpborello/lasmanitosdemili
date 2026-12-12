import { NextResponse } from 'next/server';
import { answerPendingChats } from '@/lib/pendingReplies';
import { checkWaitlist } from '@/lib/waitlist';
import { WHATSAPP_OFF } from '@/lib/whatsappOff';

export const maxDuration = 300;

/**
 * Corre a la mañana (ver vercel.json): responde los mensajes que las clientas mandaron
 * durante la noche, cuando el bot no contesta. Arranca con "buen día", de a una clienta
 * por vez y con pausas, como haría una persona al revisar el celular.
 */
export async function GET(request) {
  const expectedSecret = process.env.CRON_SECRET;
  if (!expectedSecret) {
    return NextResponse.json({ error: 'CRON_SECRET no configurado' }, { status: 500 });
  }
  const { searchParams } = new URL(request.url);
  const authHeader = request.headers.get('authorization');
  if (authHeader !== `Bearer ${expectedSecret}` && searchParams.get('secret') !== expectedSecret) {
    return NextResponse.json({ error: 'No autorizado' }, { status: 401 });
  }
  if (WHATSAPP_OFF || process.env.BOT_ENABLED === 'false') {
    return NextResponse.json({ ok: true, skipped: 'bot apagado' });
  }

  const startedAt = Date.now();
  // Mensajes de las últimas 14 hs (desde la tarde/noche anterior)
  const { pending, results } = await answerPendingChats({
    sinceIso: new Date(Date.now() - 14 * 3600 * 1000).toISOString(),
    extraContext: 'La clienta escribió durante la noche y recién ahora, a la mañana, le estás respondiendo. Arrancá con un "¡Buen día!" (sin pedir disculpas largas) y respondé lo que pidió.',
    budgetMs: 200000,
    limit: 20,
  });

  // Lista de espera: si durante la noche se liberó lugar, avisar ahora (de noche no se avisa)
  const waitlistNotified = Date.now() - startedAt < 240000 ? await checkWaitlist().catch(() => 0) : 0;

  return NextResponse.json({ ok: true, pending, results, waitlistNotified });
}
