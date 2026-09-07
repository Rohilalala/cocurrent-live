import { useEffect, useRef } from 'react';

/**
 * Scroll-driven controller around the React Bits DecryptedText look.
 *
 * DecryptedText's public API only supports time-based reveals (hover / view / click),
 * so this wrapper reproduces its rendering (one span per character, the same
 * parent / revealed / encrypted class names and the same "center" reveal order)
 * but takes the reveal amount from `progressRef` (0 → 1), which the page updates
 * from its scroll position. Nothing here touches React state per frame: the spans
 * are updated directly inside one requestAnimationFrame loop that idles when the
 * tab is hidden, so scrolling up simply re-encrypts the letters again.
 */
const computeOrder = (len, dir) => {
  const order = [];
  if (dir === 'start') { for (let i = 0; i < len; i++) order.push(i); return order; }
  if (dir === 'end') { for (let i = len - 1; i >= 0; i--) order.push(i); return order; }
  const middle = Math.floor(len / 2);
  let offset = 0;
  while (order.length < len) {
    if (offset % 2 === 0) { const idx = middle + offset / 2; if (idx >= 0 && idx < len) order.push(idx); }
    else { const idx = middle - Math.ceil(offset / 2); if (idx >= 0 && idx < len) order.push(idx); }
    offset++;
  }
  return order.slice(0, len);
};

export default function ScrollDecryptedText({
  text,
  progressRef,
  characters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ·+×',
  revealDirection = 'center',
  scrambleInterval = 90,
  className = '',
  parentClassName = '',
  encryptedClassName = '',
}) {
  const rootRef = useRef(null);

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return undefined;
    const spans = Array.from(root.children);
    const len = text.length;
    const rank = new Array(len);
    computeOrder(len, revealDirection).forEach((idx, r) => { rank[idx] = r; });
    const pool = characters.split('');
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

    if (reduced) {
      spans.forEach((s, i) => { s.textContent = text[i]; s.className = className; });
      return undefined;
    }

    let raf = 0, lastScramble = 0, lastProgress = -1;
    const tick = now => {
      raf = requestAnimationFrame(tick);
      if (document.hidden) return;
      const p = Math.min(1, Math.max(0, progressRef.current || 0));
      const revealedCount = Math.round(p * len);
      const scramble = now - lastScramble >= scrambleInterval;
      if (p === lastProgress && !scramble) return;
      if (p === lastProgress && revealedCount >= len) return; // fully revealed: nothing left to scramble
      if (scramble) lastScramble = now;
      lastProgress = p;
      for (let i = 0; i < len; i++) {
        const s = spans[i];
        if (text[i] === ' ') continue;
        if (rank[i] < revealedCount) {
          if (s.dataset.r !== '1') { s.textContent = text[i]; s.className = className; s.dataset.r = '1'; }
        } else if (scramble || s.dataset.r !== '0') {
          s.textContent = pool[Math.floor(Math.random() * pool.length)];
          s.className = encryptedClassName; s.dataset.r = '0';
        }
      }
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [text, characters, revealDirection, scrambleInterval, className, encryptedClassName, progressRef]);

  return (
    <span ref={rootRef} className={parentClassName} aria-label={text} role="text">
      {text.split('').map((ch, i) => <span key={i} aria-hidden="true">{ch}</span>)}
    </span>
  );
}
