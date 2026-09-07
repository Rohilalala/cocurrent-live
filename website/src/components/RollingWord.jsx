import { useEffect, useRef, useState } from 'react';

/**
 * One large typography slot whose word rolls vertically through a sequence.
 * Only one word is prominent at a time; the column slides up one row per step
 * with a CSS transform transition (compositor-only). The timer pauses while the
 * tab is hidden and the component sits still for reduced-motion users.
 */
export default function RollingWord({ words, interval = 2400, className = '' }) {
  const [index, setIndex] = useState(0);
  const reduced = useRef(typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
  // the list is padded with its first word so the wrap-around is a seamless forward roll
  const list = [...words, words[0]];

  useEffect(() => {
    if (reduced.current) return undefined;
    let timer = 0;
    const start = () => { stop(); timer = window.setInterval(() => setIndex(i => i + 1), interval); };
    const stop = () => { if (timer) { clearInterval(timer); timer = 0; } };
    const onVisibility = () => (document.hidden ? stop() : start());
    start();
    document.addEventListener('visibilitychange', onVisibility);
    return () => { stop(); document.removeEventListener('visibilitychange', onVisibility); };
  }, [interval]);

  // after rolling onto the padded copy, jump back to the real first word without a transition
  const [noTransition, setNoTransition] = useState(false);
  useEffect(() => {
    if (index !== list.length - 1) return undefined;
    const t = setTimeout(() => {
      setNoTransition(true);
      setIndex(0);
      requestAnimationFrame(() => requestAnimationFrame(() => setNoTransition(false)));
    }, 600);
    return () => clearTimeout(t);
  }, [index, list.length]);

  const current = list[index % list.length];
  return (
    <span className={`roll ${className}`} aria-live="polite" aria-atomic="true" aria-label={current}>
      <span className={`roll__track ${noTransition ? 'roll__track--instant' : ''}`} style={{ transform: `translateY(calc(${-index} * var(--roll-row)))` }} aria-hidden="true">
        {list.map((w, i) => <span key={i} className={`roll__word ${i === index ? 'is-active' : ''}`}>{w}</span>)}
      </span>
    </span>
  );
}
