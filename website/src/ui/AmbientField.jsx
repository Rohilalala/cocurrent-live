/*
 * Particle drawing and pointer easing adapted from Magic UI Particles (MIT).
 * Discovered on 21st.dev; upstream blob 73e9b24af476b2956d875540856c8177a4f23bfb.
 * The folded field geometry, cursor waves, and lifecycle are Cocurrent adaptations.
 * Copyright (c) Magic UI. See ../../THIRD_PARTY_NOTICES.md.
 */
import { useEffect, useRef } from 'react';

const TAU = Math.PI * 2;
const clamp = (n, a, b) => Math.max(a, Math.min(b, n));

export function AmbientField({
  variant = 'hero', paused = false, reducedMotion = false,
  interactionSelector, className = '',
}) {
  const containerRef = useRef(null);
  const canvasRef = useRef(null);
  const playbackRef = useRef({ paused, reducedMotion });
  const syncRef = useRef(() => {});

  useEffect(() => {
    playbackRef.current = { paused, reducedMotion };
    syncRef.current();
  }, [paused, reducedMotion]);

  useEffect(() => {
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (!container || !canvas) return undefined;
    const context = canvas.getContext('2d', { alpha: true });
    if (!context) return undefined;
    const owner = (interactionSelector && container.closest(interactionSelector)) || container.closest('section') || container.parentElement;
    const media = window.matchMedia('(prefers-reduced-motion: reduce)');
    let inView = false;
    let frame = 0;
    let previousTime = 0;
    let phase = 0.4;
    let width = 0;
    let height = 0;
    let dpr = 1;
    let pointerInside = false;
    let activity = 0;
    const mouse = { x: 0, y: 0 };
    const eased = { x: 0, y: 0 };
    const dust = Array.from({ length: 74 }, (_, i) => ({
      x: ((i * 0.61803398875) % 1),
      y: ((i * 0.38196601125 + 0.19) % 1),
      translateX: 0, translateY: 0,
      size: 0.55 + (i % 4) * 0.21,
      targetAlpha: 0.14 + (i % 5) * 0.045,
      magnetism: 0.4 + (i % 7) * 0.17,
    }));

    const canMove = () => !playbackRef.current.paused && !playbackRef.current.reducedMotion && !media.matches;
    const canPlay = () => canMove() && inView && !document.hidden;
    const drawCircle = (x, y, size, alpha, orange = false) => {
      context.beginPath();
      context.arc(x, y, size, 0, TAU);
      context.fillStyle = orange ? `rgba(248,116,65,${alpha})` : `rgba(224,225,218,${alpha})`;
      context.fill();
    };

    const draw = (delta = 0) => {
      context.setTransform(dpr, 0, 0, dpr, 0, 0);
      context.clearRect(0, 0, width, height);
      if (!width || !height) return;
      const moving = canMove();
      phase += moving ? delta * 0.000095 : 0;
      const ease = moving ? 1 - Math.exp(-delta / 115) : 0;
      eased.x += (mouse.x - eased.x) * ease;
      eased.y += (mouse.y - eased.y) * ease;
      activity += ((pointerInside ? 1 : 0) - activity) * ease;

      const light = context.createRadialGradient(width * 0.68, height * 0.61, 0, width * 0.68, height * 0.61, width * 0.36);
      light.addColorStop(0, 'rgba(210,72,33,0.055)');
      light.addColorStop(1, 'rgba(210,72,33,0)');
      context.fillStyle = light;
      context.fillRect(0, 0, width, height);

      const cols = width < 600 ? 106 : 164;
      const rows = width < 600 ? 25 : 34;
      const sceneHeight = Math.min(height, Math.max(680, window.innerHeight * 0.9));
      const radiusX = width * (width < 600 ? 0.78 : 0.44);
      const radiusY = sceneHeight * 0.24;
      const centerX = width * (variant === 'hero' ? 0.55 : 0.5);
      const centerY = sceneHeight * (variant === 'hero' ? 0.68 : 0.52);
      const tilt = variant === 'hero' ? -0.23 : 0.16;
      const cosTilt = Math.cos(tilt);
      const sinTilt = Math.sin(tilt);
      const pointerX = width / 2 + eased.x;
      const pointerY = height / 2 + eased.y;
      const influence = clamp(width * 0.32, 170, 330);
      const parallaxX = clamp(eased.x, -width / 2, width / 2) * activity;
      const parallaxY = clamp(eased.y, -sceneHeight / 2, sceneHeight / 2) * activity;

      // One continuous canvas carries a foreground fold and a quieter lower fold.
      const folds = height > sceneHeight * 1.3 ? 2 : 1;
      for (let layer = 0; layer < folds; layer++) {
       const layerRows = layer ? Math.round(rows * 0.65) : rows;
       for (let row = 0; row < layerRows; row++) {
        const across = row / (layerRows - 1) * 2 - 1;
        for (let column = 0; column < cols; column++) {
          const angle = column / cols * TAU + layer * 0.45;
          const fold = Math.sin(angle * 2 + phase) * 0.3;
          const depth = (Math.sin(angle + phase * 0.24) + 1) / 2;
          const ring = 1 + across * 0.27;
          const dx = Math.cos(angle) * radiusX * ring;
          const dy = Math.sin(angle) * radiusY * ring + across * Math.cos(angle * 2 + phase) * sceneHeight * 0.12 + fold * sceneHeight * 0.08;
          let x = centerX + dx * cosTilt - dy * sinTilt + parallaxX * (0.035 + depth * 0.065);
          let y = (layer ? height * 0.83 : centerY) + dx * sinTilt + dy * cosTilt + parallaxY * (0.025 + depth * 0.045);
          const distanceX = x - pointerX;
          const distanceY = y - pointerY;
          const distance = Math.hypot(distanceX, distanceY);
          const proximity = Math.max(0, 1 - distance / influence);
          if (activity > 0.001 && proximity > 0) {
            const wave = Math.sin(distance * 0.026 - phase * 8) * 13 * proximity;
            const force = (proximity ** 2 * 95 + wave) * activity;
            x += distanceX / Math.max(distance, 1) * force;
            y += distanceY / Math.max(distance, 1) * force;
          }
          const edge = Math.sin((across + 1) / 2 * Math.PI);
          const alpha = clamp(((0.27 + depth * 0.58) * (0.58 + edge * 0.42) + proximity * activity * 0.32) * (layer ? 0.62 : 1), 0, 1);
          const orange = Math.cos(angle - phase * 0.2) > 0.62 && row % 4 === 0;
          drawCircle(x, y, 0.65 + depth * 0.85 + proximity * activity * 0.35, alpha, orange);
        }
       }
      }

      for (const circle of dust) {
        if (moving) {
          circle.translateX += (parallaxX / (28 / circle.magnetism) - circle.translateX) / 25;
          circle.translateY += (parallaxY / (28 / circle.magnetism) - circle.translateY) / 25;
        }
        const x = circle.x * width + circle.translateX;
        const y = ((circle.y + phase * 0.017) % 1) * height + circle.translateY;
        drawCircle(x, y, circle.size, circle.targetAlpha);
      }
    };

    const tick = (time) => {
      if (!canPlay()) { frame = 0; return; }
      const delta = previousTime ? time - previousTime : 34;
      if (delta >= 32) {
        draw(Math.min(delta, 60));
        previousTime = time;
      }
      frame = requestAnimationFrame(tick);
    };
    const sync = () => {
      cancelAnimationFrame(frame);
      frame = 0;
      previousTime = 0;
      if (canPlay()) {
        frame = requestAnimationFrame(tick);
      } else {
        draw();
      }
    };
    syncRef.current = sync;

    const resize = () => {
      width = container.clientWidth;
      height = container.clientHeight;
      dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      draw();
    };
    const onPointer = (event) => {
      if (!canMove()) return;
      const bounds = container.getBoundingClientRect();
      mouse.x = clamp(event.clientX - bounds.left - width / 2, -width / 2, width / 2);
      mouse.y = clamp(event.clientY - bounds.top - height / 2, -height / 2, height / 2);
      pointerInside = true;
    };
    const onLeave = () => { pointerInside = false; };
    const resizeObserver = new ResizeObserver(resize);
    resizeObserver.observe(container);
    const observer = new IntersectionObserver(([entry]) => {
      inView = entry.isIntersecting;
      sync();
    }, { threshold: 0 });
    observer.observe(container);
    owner?.addEventListener('pointermove', onPointer, { passive: true });
    owner?.addEventListener('pointerleave', onLeave);
    document.addEventListener('visibilitychange', sync);
    media.addEventListener('change', sync);
    resize();
    sync();
    return () => {
      cancelAnimationFrame(frame);
      resizeObserver.disconnect();
      observer.disconnect();
      owner?.removeEventListener('pointermove', onPointer);
      owner?.removeEventListener('pointerleave', onLeave);
      document.removeEventListener('visibilitychange', sync);
      media.removeEventListener('change', sync);
      syncRef.current = () => {};
    };
  }, [variant, interactionSelector]);

  return (
    <div ref={containerRef} className={`ambient-field ${className}`} aria-hidden="true"
      style={{ position: 'absolute', inset: 0, pointerEvents: 'none', overflow: 'hidden' }}>
      <canvas ref={canvasRef} className="ambient-field__canvas"
        style={{ position: 'absolute', inset: 0, width: '100%', height: '100%' }} />
    </div>
  );
}
