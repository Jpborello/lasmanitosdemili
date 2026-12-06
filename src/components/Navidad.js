'use client';

/**
 * Detalles navideños de la web: nieve en la portada, guirnalda de luces arriba del menú y
 * gorrito de Papá Noel en el logo. Se prenden solos del 1 de diciembre al 6 de enero
 * (hora Argentina) y se apagan el 7 de enero: no hay que tocar nada para sacarlos.
 *
 * La fecha se calcula en el navegador (después de cargar), porque la página se genera
 * estática y si no quedaría "congelada" con la fecha del deploy.
 */
import { useEffect, useState } from 'react';
import styles from '@/styles/navidad.module.css';

function isChristmasSeason(now = new Date()) {
  const [month, day] = now
    .toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' })
    .split('-')
    .slice(1)
    .map(Number);
  return month === 12 || (month === 1 && day <= 6);
}

function useChristmasSeason() {
  const [active, setActive] = useState(false);
  useEffect(() => {
    // ?navidad=1 permite verlo fuera de temporada (para probar)
    const forced = new URLSearchParams(window.location.search).get('navidad') === '1';
    const id = setTimeout(() => setActive(forced || isChristmasSeason()), 0);
    return () => clearTimeout(id);
  }, []);
  return active;
}

/** Copitos de nieve cayendo sobre la portada (posiciones al azar, generadas en el navegador). */
export function Snowfall({ count = 36 }) {
  const active = useChristmasSeason();
  const [flakes, setFlakes] = useState([]);

  useEffect(() => {
    if (!active) return;
    const id = setTimeout(() => {
      setFlakes(Array.from({ length: count }, (_, i) => ({
        id: i,
        left: Math.random() * 100,
        size: 4 + Math.random() * 6,
        duration: 9 + Math.random() * 9,
        delay: -Math.random() * 18,
        drift: (Math.random() * 2 - 1) * 40,
        opacity: 0.55 + Math.random() * 0.4,
      })));
    }, 0);
    return () => clearTimeout(id);
  }, [active, count]);

  if (!active) return null;
  return (
    <div className={styles.snow} aria-hidden="true">
      {flakes.map(f => (
        <span
          key={f.id}
          className={styles.flake}
          style={{
            left: `${f.left}%`,
            width: `${f.size}px`,
            height: `${f.size}px`,
            opacity: f.opacity,
            animationDuration: `${f.duration}s`,
            animationDelay: `${f.delay}s`,
            '--drift': `${f.drift}px`,
          }}
        />
      ))}
    </div>
  );
}

const BULB_COLORS = ['#e23b4a', '#d4a24c', '#2f9e5b', '#f28ab2'];

/** Guirnalda de lucecitas titilando arriba del menú. */
export function ChristmasLights({ count = 36 }) {
  const active = useChristmasSeason();
  if (!active) return null;
  return (
    <div className={styles.lights} aria-hidden="true">
      {Array.from({ length: count }, (_, i) => (
        <span
          key={i}
          className={styles.bulb}
          style={{
            '--bulb': BULB_COLORS[i % BULB_COLORS.length],
            animationDelay: `${(i % 7) * 0.35}s`,
          }}
        />
      ))}
    </div>
  );
}

/** Gorrito de Papá Noel apoyado sobre el logo. */
export function SantaHat() {
  const active = useChristmasSeason();
  if (!active) return null;
  return (
    <svg className={styles.hat} viewBox="0 0 64 56" aria-hidden="true">
      {/* gorro */}
      <path d="M8 40 C 14 18, 34 4, 52 10 C 46 16, 44 24, 46 34 Z" fill="#d7263d" />
      <path d="M8 40 C 14 18, 34 4, 52 10 C 48 14, 46 18, 45 22 C 36 16, 22 22, 16 38 Z" fill="#b51d31" opacity="0.55" />
      {/* borde de piel */}
      <rect x="4" y="36" width="46" height="12" rx="6" fill="#fdfaf6" stroke="#e8dcd2" strokeWidth="1" />
      {/* pompón */}
      <circle cx="53" cy="10" r="7" fill="#fdfaf6" stroke="#e8dcd2" strokeWidth="1" />
    </svg>
  );
}
