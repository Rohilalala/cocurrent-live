/*
 * Circle rendering and pointer easing adapted from Magic UI Particles (MIT).
 * The dual-current geometry, scroll advection, tangent trails, and synchronization
 * model are original Cocurrent work. See ../../THIRD_PARTY_NOTICES.md.
 */
import { useEffect, useRef } from 'react';

const TAU = Math.PI * 2;
const clamp = (value, minimum = 0, maximum = 1) => Math.min(maximum, Math.max(minimum, value));
const mix = (from, to, amount) => from + (to - from) * amount;

function waveAt(x, stream, progress) {
  const initialFrequency = stream === 0 ? 1.42 : 1.12;
  const initialPhase = stream === 0 ? 0.2 : 2.05;
  const sharedFrequency = 1.24;
  const sharedPhase = 0.68 + progress * 0.9;
  const frequency = mix(initialFrequency, sharedFrequency, progress);
  const phase = mix(initialPhase, sharedPhase, progress);
  const primary = Math.sin(x * TAU * frequency + phase);
  const secondaryPhase = stream === 0 ? 1.1 : 3.4;
  const secondary = Math.sin(x * TAU * 2.15 + mix(secondaryPhase, 1.55, progress));
  return primary * 0.78 + secondary * mix(0.28, 0.1, progress);
}

export function CoCurrentFlow({ reducedMotion = false }) {
  const wrapperRef = useRef(null);
  const canvasRef = useRef(null);

  useEffect(() => {
    const wrapper = wrapperRef.current;
    const canvas = canvasRef.current;
    if (!wrapper || !canvas) return undefined;
    const context = canvas.getContext('2d', { alpha: true });
    if (!context) return undefined;

    let width = 0;
    let height = 0;
    let dpr = 1;
    let progress = reducedMotion ? 1 : 0;
    let visible = false;
    let frame = 0;
    let pointerInside = false;
    const pointer = { x: 0, y: 0, strength: 0 };
    const eased = { x: 0, y: 0, strength: 0 };

    const drawCircle = (x, y, radius, color) => {
      context.beginPath();
      context.arc(x, y, radius, 0, TAU);
      context.fillStyle = color;
      context.fill();
    };

    const ribbonY = (normalizedX, stream, lane, currentProgress) => {
      const laneMax = width < 620 ? 16 : 22;
      const endGap = width < 620 ? 88 : clamp(width * 0.085, 100, 120);
      const startGap = width < 620 ? 132 : clamp(width * 0.14, 150, 180);
      const gap = mix(startGap, endGap, currentProgress);
      const center = height * 0.58 + (stream === 0 ? -gap / 2 : gap / 2);
      const amplitude = clamp(height * 0.075, 24, 44);
      const upper = waveAt(normalizedX, 0, currentProgress);
      const lower = waveAt(normalizedX, 1, currentProgress);
      const common = (upper + lower) / 2;
      const divergenceLimit = Math.max(0, (gap - laneMax * 2 - 30 - 6 - 20) / (amplitude * 2));
      const boundedDivergence = Math.min(0.48, divergenceLimit);
      const divergence = clamp((upper - lower) / 2, -boundedDivergence, boundedDivergence);
      const shape = common + (stream === 0 ? divergence : -divergence);
      return center + shape * amplitude + lane;
    };

    const particleY = (normalizedX, stream, lane, lanePosition, currentProgress) => {
      const ripple = Math.sin(normalizedX * TAU * (2.1 + Math.abs(lanePosition) * 0.7) + lanePosition * 2.4 + stream * 0.8)
        * 3 * mix(1, 0.65, currentProgress);
      return ribbonY(normalizedX, stream, lane, currentProgress) + ripple;
    };

    const pointerOffset = (x, y) => {
      if (!eased.strength) return { x: 0, y: 0 };
      const dx = x - eased.x;
      const dy = y - eased.y;
      const radius = Math.min(180, width * 0.22);
      const distance = Math.hypot(dx, dy);
      if (distance >= radius) return { x: 0, y: 0 };
      const force = (1 - distance / radius) ** 2 * 15 * eased.strength;
      return { x: dx / Math.max(1, distance) * force * 0.32, y: dy / Math.max(1, distance) * force };
    };

    const particleSlope = (normalizedX, stream, lane, lanePosition, currentProgress) => {
      const step = 0.002;
      const deltaY = particleY(normalizedX + step, stream, lane, lanePosition, currentProgress)
        - particleY(normalizedX - step, stream, lane, lanePosition, currentProgress);
      return deltaY / Math.max(1, step * 2 * width);
    };

    const traceFilament = (stream, lane, alpha) => {
      context.beginPath();
      for (let step = 0; step <= 96; step += 1) {
        const normalizedX = step / 96;
        const x = normalizedX * width;
        const y = ribbonY(normalizedX, stream, lane, progress);
        const influence = reducedMotion ? { x: 0, y: 0 } : pointerOffset(x, y);
        if (step === 0) context.moveTo(x + influence.x, y + influence.y);
        else context.lineTo(x + influence.x, y + influence.y);
      }
      context.strokeStyle = stream === 0 ? `rgba(242,239,230,${alpha})` : `rgba(255,123,72,${alpha})`;
      context.lineWidth = 0.7;
      context.stroke();
    };

    const draw = () => {
      context.setTransform(dpr, 0, 0, dpr, 0, 0);
      context.clearRect(0, 0, width, height);
      if (!width || !height) return;

      const laneMax = width < 620 ? 16 : 22;
      [-1, -0.67, -0.33, 0, 0.33, 0.67, 1].forEach((lanePosition) => {
        const edgeFade = 1 - Math.abs(lanePosition) * 0.5;
        traceFilament(0, lanePosition * laneMax, 0.075 * edgeFade);
        traceFilament(1, lanePosition * laneMax, 0.085 * edgeFade);
      });

      const count = width < 620 ? 220 : 420;
      for (let stream = 0; stream < 2; stream += 1) {
        for (let index = 0; index < count; index += 1) {
          const seed = (index * 0.61803398875 + stream * 0.173) % 1;
          const normalizedX = (seed + progress * 0.62) % 1;
          const x = normalizedX * width;
          const lanePosition = ((index * 0.754877666 + stream * 0.211) % 1) * 2 - 1;
          const lane = lanePosition * laneMax;
          const y = particleY(normalizedX, stream, lane, lanePosition, progress);
          const influence = reducedMotion ? { x: 0, y: 0 } : pointerOffset(x, y);
          const px = x + influence.x;
          const py = y + influence.y;
          const slope = particleSlope(normalizedX, stream, lane, lanePosition, progress);
          const tangentLength = 4 + (index % 7) * 1.35;
          const norm = Math.hypot(1, slope);
          const tx = tangentLength / norm;
          const ty = tangentLength * slope / norm;
          const depth = 0.42 + ((index * 13) % 17) / 17 * 0.58;
          const edgeFade = 1 - Math.abs(lanePosition) * 0.48;
          const orange = stream === 1 && index % 4 !== 0;
          const trailAlpha = (0.085 + depth * 0.23) * edgeFade;
          const trail = orange ? `rgba(255,118,66,${trailAlpha})` : `rgba(242,239,230,${trailAlpha * 0.92})`;
          context.beginPath();
          context.moveTo(px - tx, py - ty);
          context.lineTo(px, py);
          context.strokeStyle = trail;
          context.lineWidth = 0.55 + depth * 0.65;
          context.stroke();
          const pointAlpha = (0.44 + depth * 0.46) * edgeFade;
          drawCircle(px, py, 0.48 + depth * 0.7, orange ? `rgba(255,132,76,${pointAlpha})` : `rgba(244,241,232,${pointAlpha * 0.94})`);
        }
      }
    };

    const updateProgress = () => {
      if (reducedMotion) {
        progress = 1;
        return;
      }
      const rect = wrapper.getBoundingClientRect();
      const travel = Math.max(1, rect.height - window.innerHeight);
      progress = clamp(-rect.top / travel);
    };

    const step = () => {
      frame = 0;
      if (!visible || document.hidden) return;
      updateProgress();
      const targetStrength = pointerInside && !reducedMotion ? 1 : 0;
      eased.x += (pointer.x - eased.x) * 0.16;
      eased.y += (pointer.y - eased.y) * 0.16;
      eased.strength += (targetStrength - eased.strength) * 0.14;
      draw();
      const unsettled = !reducedMotion && (Math.abs(pointer.x - eased.x) > 0.35 || Math.abs(pointer.y - eased.y) > 0.35 || Math.abs(targetStrength - eased.strength) > 0.012);
      if (unsettled) frame = window.requestAnimationFrame(step);
      else if (!reducedMotion) {
        eased.x = pointer.x;
        eased.y = pointer.y;
        eased.strength = targetStrength;
        draw();
      }
    };

    const schedule = () => {
      if (!frame && visible && !document.hidden) frame = window.requestAnimationFrame(step);
    };
    const resize = () => {
      width = canvas.clientWidth;
      height = canvas.clientHeight;
      dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      schedule();
    };
    const onPointerMove = (event) => {
      if (reducedMotion) return;
      const bounds = canvas.getBoundingClientRect();
      pointer.x = clamp(event.clientX - bounds.left, 0, width);
      pointer.y = clamp(event.clientY - bounds.top, 0, height);
      pointerInside = true;
      schedule();
    };
    const onPointerLeave = () => {
      pointerInside = false;
      schedule();
    };
    const onVisibility = () => {
      if (!document.hidden) schedule();
      else if (frame) {
        window.cancelAnimationFrame(frame);
        frame = 0;
      }
    };
    const intersection = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      if (visible) schedule();
      else if (frame) {
        window.cancelAnimationFrame(frame);
        frame = 0;
      }
    }, { rootMargin: '10% 0px' });
    const resizeObserver = new ResizeObserver(resize);
    intersection.observe(wrapper);
    resizeObserver.observe(canvas);
    wrapper.addEventListener('pointermove', onPointerMove, { passive: true });
    wrapper.addEventListener('pointerleave', onPointerLeave);
    window.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule);
    document.addEventListener('visibilitychange', onVisibility);
    resize();
    return () => {
      window.cancelAnimationFrame(frame);
      intersection.disconnect();
      resizeObserver.disconnect();
      wrapper.removeEventListener('pointermove', onPointerMove);
      wrapper.removeEventListener('pointerleave', onPointerLeave);
      window.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [reducedMotion]);

  return (
    <section className={`coflow${reducedMotion ? ' coflow--static' : ''}`} id="playground" ref={wrapperRef} aria-labelledby="coflow-title">
      <div className="coflow__sticky">
        <div className="coflow__stage">
          <div className="chapter-index chapter-index--dark"><span>02 / CO-CURRENT FLOW</span><i /><small>SCROLL TO SYNCHRONIZE</small></div>
          <div className="coflow__intro"><h2 id="coflow-title">Different agents.<br />Same direction.</h2><p>Independent work.<br />Shared context.</p></div>
          <div className="coflow__canvas-wrap">
            <canvas ref={canvasRef} aria-hidden="true" />
            <div className="coflow__legend" aria-hidden="true"><span>INDEPENDENT</span><i /><span>SYNCHRONIZED</span></div>
          </div>
        </div>
      </div>
    </section>
  );
}
