import { useEffect, useState } from 'react';

/**
 * Optional "reduced effects" mode. It never removes the React Bits effects
 * (GridDistortion, DecryptedText, WarpText, ScrambledText) — it only drops backdrop blur,
 * ambient float/spin animations and the decorative glow.
 *  - `?lite=1` / `?lite=0` forces it and the choice is remembered in localStorage.
 *  - `prefers-reduced-motion: reduce` turns it on by default.
 *  - The footer toggle ("Effects: full / reduced") switches it at any time.
 */
const KEY = 'concurrent-lite';

const initial = () => {
  const q = new URLSearchParams(window.location.search).get('lite');
  if (q === '1' || q === '0') return q === '1';
  try { const s = localStorage.getItem(KEY); if (s === '1' || s === '0') return s === '1'; } catch { /* ignore */ }
  return !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
};

export default function usePerformance() {
  const [lite, setLiteState] = useState(initial);
  const setLite = v => {
    setLiteState(v);
    try { localStorage.setItem(KEY, v ? '1' : '0'); } catch { /* ignore */ }
  };
  useEffect(() => { document.documentElement.dataset.lite = lite ? '1' : '0'; }, [lite]);
  return { lite, setLite };
}
