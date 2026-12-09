import { redirect } from 'next/navigation';
import { SITE_PAUSED } from '@/lib/pausa';

export const metadata = {
  title: 'Sitio en mantenimiento',
  robots: { index: false },
};

// Pantalla negra que muestra la pausa general (ver src/lib/pausa.js y src/proxy.js).
export default function NoDisponible() {
  // Sin pausa, esta página no tiene sentido: a la home
  if (!SITE_PAUSED) redirect('/');

  return (
    <main
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 9999,
        backgroundColor: '#000',
        color: '#fff',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '32px 16px',
        textAlign: 'center',
      }}
    >
      <div style={{ maxWidth: '460px' }}>
        <h1 style={{ fontWeight: 500, fontSize: '1.7rem', lineHeight: 1.4, color: '#fff' }}>
          Por el momento el sitio se encuentra en mantenimiento
        </h1>
      </div>
    </main>
  );
}
