/*
 * Circle rendering and pointer easing adapted from Magic UI Particles (MIT).
 * The dual-current geometry, scroll advection, tangent trails, and synchronization
 * model are original Cocurrent work. See ../../THIRD_PARTY_NOTICES.md.
 */
import { useEffect, useRef } from 'react';
import { subscribeAnimationFrame } from './animationScheduler';

const TAU = Math.PI * 2;
const SAMPLE_COUNT = 180;
const clamp = (value, minimum = 0, maximum = 1) => Math.min(maximum, Math.max(minimum, value));
const mix = (from, to, amount) => from + (to - from) * amount;
const fraction = (value) => value - Math.floor(value);

const TRAIL_COLORS = [
  'rgba(242,239,230,.12)', 'rgba(242,239,230,.21)', 'rgba(247,244,236,.32)',
  'rgba(255,126,72,.13)', 'rgba(255,126,72,.23)', 'rgba(255,136,78,.36)',
];
const POINT_COLORS = [
  'rgba(242,239,230,.42)', 'rgba(244,241,232,.67)', 'rgba(247,244,236,.9)',
  'rgba(255,126,72,.46)', 'rgba(255,132,76,.7)', 'rgba(255,142,84,.94)',
];
const POINT_SIZES = [0.72, 1.08, 1.52];
const TRAIL_WIDTHS = [0.55, 0.82, 1.12];

function rawWave(x, stream, synchronization, timePhase) {
  const frequency = mix(stream === 0 ? 1.34 : 1.02, 1.18, synchronization);
  const phaseOffset = mix(stream === 0 ? 0.18 : 2.12, 0.56, synchronization);
  const primary = Math.sin(x * TAU * frequency - timePhase + phaseOffset);
  const secondaryOffset = mix(stream === 0 ? 1.02 : 3.38, 1.48, synchronization);
  const secondary = Math.sin(x * TAU * 2.08 - timePhase * 0.68 + secondaryOffset);
  const broad = Math.sin(x * TAU * 0.54 - timePhase * 0.36 + mix(stream === 0 ? 0.3 : 1.5, 0.72, synchronization));
  return primary * 0.7 + secondary * mix(0.28, 0.15, synchronization) + broad * 0.14;
}

function createParticleField(count, stream) {
  const seed = new Float32Array(count);
  const lane = new Float32Array(count);
  const depth = new Uint8Array(count);
  const speed = new Float32Array(count);
  const turbulence = new Float32Array(count);
  const trail = new Float32Array(count);
  const buckets = Array.from({ length: 6 }, () => []);

  for (let index = 0; index < count; index += 1) {
    seed[index] = fraction(index * 0.61803398875 + stream * 0.173);
    const laneSeed = fraction(index * 0.754877666 + stream * 0.211) * 2 - 1;
    lane[index] = Math.sign(laneSeed) * Math.abs(laneSeed) ** 0.88;
    depth[index] = (index * 13 + stream * 5) % 3;
    speed[index] = 0.82 + fraction(index * 0.41421356237) * 0.38;
    turbulence[index] = fraction(index * 0.569840291 + stream * 0.37) * TAU;
    trail[index] = 5.5 + fraction(index * 0.324717957 + stream * 0.13) * 10.5;
    const orange = stream === 1 && (index % 5 === 0 || index % 11 === 0);
    buckets[(orange ? 3 : 0) + depth[index]].push(index);
  }

  return {
    count, seed, lane, depth, speed, turbulence, trail, buckets,
    x: new Float32Array(count), y: new Float32Array(count), slope: new Float32Array(count),
  };
}

export function CoCurrentFlow({ reducedMotion = false, paused = false }) {
  const wrapperRef = useRef(null);
  const canvasRef = useRef(null);
  const controlRef = useRef(null);
  const motionRef = useRef({ distance: 0, time: 0 });
  const pausedRef = useRef(paused);

  useEffect(() => {
    pausedRef.current = paused;
    controlRef.current?.setPaused(paused);
  }, [paused]);

  useEffect(() => {
    const wrapper = wrapperRef.current;
    const canvas = canvasRef.current;
    if (!wrapper || !canvas) return undefined;
    const context = canvas.getContext('2d', { alpha: true, desynchronized: true });
    if (!context) return undefined;

    let width = 0;
    let height = 0;
    let dpr = 1;
    let synchronization = reducedMotion ? 1 : 0;
    let visible = false;
    let isPaused = pausedRef.current;
    let unsubscribe = null;
    let lastTimestamp = 0;
    let lastScrollY = window.scrollY;
    let lastScrollAt = performance.now();
    let boostUntil = 0;
    let targetSpeed = 1;
    let currentSpeed = 1;
    let pointerInside = false;
    let offsetX = 0;
    let offsetY = 0;
    const pointer = { x: 0, y: 0, strength: 0 };
    const eased = { x: 0, y: 0, strength: 0 };
    const sampleY = [new Float32Array(SAMPLE_COUNT + 1), new Float32Array(SAMPLE_COUNT + 1)];
    const sampleSlope = [new Float32Array(SAMPLE_COUNT + 1), new Float32Array(SAMPLE_COUNT + 1)];
    let fields = [createParticleField(1, 0), createParticleField(1, 1)];

    const geometry = () => {
      const mobile = width < 620;
      const laneMax = mobile ? 28 : 46;
      const turbulenceMax = mobile ? 5 : 7;
      const pointerMax = 14;
      const channel = mobile ? 20 : 24;
      const endGap = laneMax * 2 + turbulenceMax * 2 + pointerMax * 2 + channel;
      const startGap = mobile ? Math.max(154, endGap + 34) : Math.max(clamp(width * 0.145, 192, 222), endGap + 42);
      return {
        laneMax, turbulenceMax, pointerMax, channel,
        gap: mix(startGap, endGap, synchronization),
        amplitude: clamp(height * 0.13, mobile ? 38 : 44, mobile ? 52 : 64),
      };
    };

    const calculatePointerOffset = (x, y, maximum) => {
      offsetX = 0;
      offsetY = 0;
      if (!eased.strength || reducedMotion) return;
      const dx = x - eased.x;
      const dy = y - eased.y;
      const radius = Math.min(190, width * 0.23);
      const distance = Math.hypot(dx, dy);
      if (distance >= radius) return;
      const force = (1 - distance / radius) ** 2 * maximum * eased.strength;
      offsetX = dx / Math.max(1, distance) * force * 0.3;
      offsetY = dy / Math.max(1, distance) * force;
    };

    const buildPathSamples = () => {
      const { laneMax, turbulenceMax, pointerMax, channel, gap, amplitude } = geometry();
      const divergenceLimit = Math.max(0, (gap - laneMax * 2 - turbulenceMax * 2 - pointerMax * 2 - channel) / (amplitude * 2));
      const boundedDivergence = Math.min(0.58, divergenceLimit);
      const timePhase = motionRef.current.time * 1.42;

      for (let index = 0; index <= SAMPLE_COUNT; index += 1) {
        const x = index / SAMPLE_COUNT;
        const upper = rawWave(x, 0, synchronization, timePhase);
        const lower = rawWave(x, 1, synchronization, timePhase);
        const common = (upper + lower) * 0.5;
        const divergence = clamp((upper - lower) * 0.5, -boundedDivergence, boundedDivergence);
        sampleY[0][index] = height * 0.53 - gap * 0.5 + (common + divergence) * amplitude;
        sampleY[1][index] = height * 0.53 + gap * 0.5 + (common - divergence) * amplitude;
      }

      for (let stream = 0; stream < 2; stream += 1) {
        for (let index = 0; index <= SAMPLE_COUNT; index += 1) {
          const previous = sampleY[stream][Math.max(0, index - 1)];
          const next = sampleY[stream][Math.min(SAMPLE_COUNT, index + 1)];
          const span = index === 0 || index === SAMPLE_COUNT ? 1 : 2;
          sampleSlope[stream][index] = (next - previous) / Math.max(1, width * span / SAMPLE_COUNT);
        }
      }
      return { laneMax, turbulenceMax, pointerMax };
    };

    const drawFilaments = (stream, laneMax, pointerMax) => {
      const lanes = [-1, -0.76, -0.5, -0.25, 0, 0.25, 0.5, 0.76, 1];
      for (let laneIndex = 0; laneIndex < lanes.length; laneIndex += 1) {
        const lanePosition = lanes[laneIndex];
        context.beginPath();
        for (let index = 0; index <= SAMPLE_COUNT; index += 1) {
          const x = index / SAMPLE_COUNT * width;
          const y = sampleY[stream][index] + lanePosition * laneMax;
          calculatePointerOffset(x, y, pointerMax);
          if (index === 0) context.moveTo(x + offsetX, y + offsetY);
          else context.lineTo(x + offsetX, y + offsetY);
        }
        const edgeFade = 1 - Math.abs(lanePosition) * 0.58;
        const orangeAccent = stream === 1 && (laneIndex === 2 || laneIndex === 6);
        context.strokeStyle = orangeAccent ? `rgba(255,126,72,${0.082 * edgeFade})` : `rgba(242,239,230,${0.062 * edgeFade})`;
        context.lineWidth = laneIndex === 4 ? 0.82 : 0.58;
        context.stroke();
      }
    };

    const prepareParticles = (field, stream, laneMax, turbulenceMax, pointerMax) => {
      for (let index = 0; index < field.count; index += 1) {
        const normalizedX = fraction(field.seed[index] + motionRef.current.distance * field.speed[index]);
        const x = normalizedX * width;
        const scaled = normalizedX * SAMPLE_COUNT;
        const sampleIndex = Math.min(SAMPLE_COUNT - 1, Math.floor(scaled));
        const amount = scaled - sampleIndex;
        const baseY = mix(sampleY[stream][sampleIndex], sampleY[stream][sampleIndex + 1], amount);
        const baseSlope = mix(sampleSlope[stream][sampleIndex], sampleSlope[stream][sampleIndex + 1], amount);
        const depth = field.depth[index];
        const laneEnvelope = laneMax * mix(0.72, 1, depth / 2);
        const compression = 0.9 + Math.sin(normalizedX * TAU * 1.55 - motionRef.current.time * 0.74 + field.turbulence[index]) * 0.1;
        const turbulencePhase = normalizedX * TAU * (2.7 + depth * 0.24) - motionRef.current.time * (0.9 + field.speed[index] * 0.18) + field.turbulence[index];
        const turbulence = Math.sin(turbulencePhase) * turbulenceMax * mix(0.58, 1, depth / 2);
        const y = baseY + field.lane[index] * laneEnvelope * compression + turbulence;
        const turbulenceSlope = Math.cos(turbulencePhase) * turbulenceMax * (2.7 + depth * 0.24) * TAU / Math.max(1, width);
        calculatePointerOffset(x, y, pointerMax);
        field.x[index] = x + offsetX;
        field.y[index] = y + offsetY;
        field.slope[index] = baseSlope + turbulenceSlope;
      }
    };

    const drawParticleField = (field) => {
      for (let bucket = 0; bucket < field.buckets.length; bucket += 1) {
        const indexes = field.buckets[bucket];
        if (!indexes.length) continue;
        const depth = bucket % 3;
        context.beginPath();
        for (let item = 0; item < indexes.length; item += 1) {
          const index = indexes[item];
          const slope = field.slope[index];
          const norm = Math.hypot(1, slope);
          const tx = field.trail[index] / norm;
          const ty = field.trail[index] * slope / norm;
          context.moveTo(field.x[index] - tx, field.y[index] - ty);
          context.lineTo(field.x[index], field.y[index]);
        }
        context.strokeStyle = TRAIL_COLORS[bucket];
        context.lineWidth = TRAIL_WIDTHS[depth];
        context.stroke();

        context.beginPath();
        const radius = POINT_SIZES[depth];
        for (let item = 0; item < indexes.length; item += 1) {
          const index = indexes[item];
          context.moveTo(field.x[index] + radius, field.y[index]);
          context.arc(field.x[index], field.y[index], radius, 0, TAU);
        }
        context.fillStyle = POINT_COLORS[bucket];
        context.fill();
      }
    };

    const draw = () => {
      context.setTransform(dpr, 0, 0, dpr, 0, 0);
      context.clearRect(0, 0, width, height);
      if (!width || !height) return;
      const { laneMax, turbulenceMax, pointerMax } = buildPathSamples();
      drawFilaments(0, laneMax, pointerMax);
      drawFilaments(1, laneMax, pointerMax);
      prepareParticles(fields[0], 0, laneMax, turbulenceMax, pointerMax);
      prepareParticles(fields[1], 1, laneMax, turbulenceMax, pointerMax);
      drawParticleField(fields[0]);
      drawParticleField(fields[1]);
    };

    const readScrollState = (timestamp, measureVelocity = false) => {
      if (reducedMotion) synchronization = 1;
      else {
        const rect = wrapper.getBoundingClientRect();
        synchronization = clamp(-rect.top / Math.max(1, rect.height - window.innerHeight));
      }
      if (!measureVelocity) return;
      const scrollY = window.scrollY;
      const elapsed = Math.max(16, timestamp - lastScrollAt);
      const velocity = Math.abs(scrollY - lastScrollY) / elapsed;
      targetSpeed = clamp(1 + velocity * 0.82, 1, 2.5);
      boostUntil = timestamp + 90;
      lastScrollY = scrollY;
      lastScrollAt = timestamp;
    };

    const onFrame = (timestamp) => {
      if (!lastTimestamp) {
        lastTimestamp = timestamp;
        draw();
        return;
      }
      const elapsedMs = Math.min(50, Math.max(0, timestamp - lastTimestamp));
      lastTimestamp = timestamp;
      if (timestamp > boostUntil) targetSpeed = 1;
      const response = targetSpeed > currentSpeed ? 10 : 2.7;
      currentSpeed += (targetSpeed - currentSpeed) * (1 - Math.exp(-elapsedMs / 1000 * response));
      motionRef.current.distance += elapsedMs / 1000 * 0.074 * currentSpeed;
      motionRef.current.time += elapsedMs / 1000 * currentSpeed;
      const pointerTarget = pointerInside ? 1 : 0;
      const pointerEase = 1 - Math.exp(-elapsedMs / 1000 * 8.5);
      eased.x += (pointer.x - eased.x) * pointerEase;
      eased.y += (pointer.y - eased.y) * pointerEase;
      eased.strength += (pointerTarget - eased.strength) * pointerEase;
      draw();
    };

    const canPlay = () => visible && !isPaused && !reducedMotion && !document.hidden;
    const resetVelocity = () => {
      lastScrollY = window.scrollY;
      lastScrollAt = performance.now();
      boostUntil = 0;
      targetSpeed = 1;
      currentSpeed = 1;
    };
    const reconcileScheduler = () => {
      if (canPlay() && !unsubscribe) {
        resetVelocity();
        lastTimestamp = 0;
        unsubscribe = subscribeAnimationFrame(onFrame);
      } else if (!canPlay() && unsubscribe) {
        unsubscribe();
        unsubscribe = null;
        lastTimestamp = 0;
      }
    };

    const resize = () => {
      width = canvas.clientWidth;
      height = canvas.clientHeight;
      dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      const particleCount = width < 620 ? 360 : 640;
      if (fields[0].count !== particleCount) fields = [createParticleField(particleCount, 0), createParticleField(particleCount, 1)];
      readScrollState(performance.now());
      draw();
    };
    const onScroll = () => {
      readScrollState(performance.now(), true);
      if (visible && !document.hidden && !canPlay() && !isPaused) draw();
    };
    const onPointerMove = (event) => {
      if (reducedMotion || isPaused) return;
      const bounds = canvas.getBoundingClientRect();
      pointer.x = clamp(event.clientX - bounds.left, 0, width);
      pointer.y = clamp(event.clientY - bounds.top, 0, height);
      pointerInside = true;
    };
    const onPointerLeave = () => { pointerInside = false; };
    const onVisibility = () => reconcileScheduler();
    const intersection = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      if (visible) {
        readScrollState(performance.now());
        draw();
      }
      reconcileScheduler();
    }, { rootMargin: '10% 0px' });
    const resizeObserver = new ResizeObserver(resize);

    controlRef.current = {
      setPaused(nextPaused) {
        isPaused = nextPaused;
        if (!nextPaused) resetVelocity();
        reconcileScheduler();
      },
    };
    intersection.observe(wrapper);
    resizeObserver.observe(canvas);
    canvas.addEventListener('pointermove', onPointerMove, { passive: true });
    canvas.addEventListener('pointerleave', onPointerLeave);
    window.addEventListener('scroll', onScroll, { passive: true });
    document.addEventListener('visibilitychange', onVisibility);
    resize();
    reconcileScheduler();

    return () => {
      if (unsubscribe) unsubscribe();
      controlRef.current = null;
      intersection.disconnect();
      resizeObserver.disconnect();
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerleave', onPointerLeave);
      window.removeEventListener('scroll', onScroll);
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
