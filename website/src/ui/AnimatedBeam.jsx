/*
 * Adapted from Magic UI Animated Beam (MIT), discovered on 21st.dev.
 * Source blob: 3b2e9cb5363398f63a529ae5c2d8a2c1ecf4a55f
 * Copyright (c) Magic UI. See ../../THIRD_PARTY_NOTICES.md.
 */
import { useEffect, useId, useState } from 'react';
import { motion, useAnimationControls, useReducedMotion } from 'motion/react';

export function AnimatedBeam({
  className = '', containerRef, fromRef, toRef, curvature = 0,
  reverse = false, duration = 2.5, delay = 0, pathColor = '#55534f',
  pathWidth = 1.5, pathOpacity = 0.5, gradientStartColor = '#ff783e',
  gradientStopColor = '#ffd1b6', startXOffset = 0, startYOffset = 0,
  endXOffset = 0, endYOffset = 0, active = true, paused = false,
  reducedMotion = false, repeat = Infinity, repeatDelay = 0,
}) {
  const id = useId();
  const systemReducedMotion = useReducedMotion();
  const still = reducedMotion || systemReducedMotion;
  const controls = useAnimationControls();
  const [geometry, setGeometry] = useState({ d: '', width: 0, height: 0, vertical: false });

  useEffect(() => {
    const updatePath = () => {
      if (!containerRef.current || !fromRef.current || !toRef.current) return;
      const container = containerRef.current.getBoundingClientRect();
      const from = fromRef.current.getBoundingClientRect();
      const to = toRef.current.getBoundingClientRect();
      const startX = from.left - container.left + from.width / 2 + startXOffset;
      const startY = from.top - container.top + from.height / 2 + startYOffset;
      const endX = to.left - container.left + to.width / 2 + endXOffset;
      const endY = to.top - container.top + to.height / 2 + endYOffset;
      const vertical = Math.abs(endY - startY) > Math.abs(endX - startX);
      const d = vertical
        ? `M ${startX},${startY} Q ${startX - curvature},${(startY + endY) / 2} ${endX},${endY}`
        : `M ${startX},${startY} Q ${(startX + endX) / 2},${startY - curvature} ${endX},${endY}`;
      setGeometry(previous => previous.d === d && previous.width === container.width && previous.height === container.height
        ? previous : { d, width: container.width, height: container.height, vertical });
    };
    const observer = new ResizeObserver(updatePath);
    [containerRef.current, fromRef.current, toRef.current].filter(Boolean).forEach(element => observer.observe(element));
    updatePath();
    window.addEventListener('resize', updatePath);
    return () => { observer.disconnect(); window.removeEventListener('resize', updatePath); };
  }, [containerRef, fromRef, toRef, curvature, startXOffset, startYOffset, endXOffset, endYOffset]);

  useEffect(() => {
    if (!active || paused || still) { controls.stop(); return; }
    const lead = reverse ? ['90%', '-10%'] : ['10%', '110%'];
    const tail = reverse ? ['100%', '0%'] : ['0%', '100%'];
    controls.start({
      x1: geometry.vertical ? ['0%', '0%'] : lead,
      x2: geometry.vertical ? ['0%', '0%'] : tail,
      y1: geometry.vertical ? lead : ['0%', '0%'],
      y2: geometry.vertical ? tail : ['0%', '0%'],
      transition: { duration, delay, ease: [0.16, 1, 0.3, 1], repeat, repeatDelay },
    });
    return () => controls.stop();
  }, [active, paused, still, geometry.vertical, controls, duration, delay, reverse, repeat, repeatDelay]);

  return (
    <svg aria-hidden="true" fill="none" width={geometry.width} height={geometry.height}
      viewBox={`0 0 ${geometry.width || 1} ${geometry.height || 1}`} className={`animated-beam ${className}`}
      style={{ pointerEvents: 'none', position: 'absolute', inset: 0, overflow: 'visible' }}>
      <path d={geometry.d} stroke={active && still ? gradientStartColor : pathColor}
        strokeWidth={pathWidth} strokeOpacity={active && still ? 0.8 : pathOpacity} strokeLinecap="round" />
      {active && !still && <path d={geometry.d} strokeWidth={pathWidth + 0.5} stroke={`url(#${id})`} strokeLinecap="round" />}
      <defs>
        <motion.linearGradient id={id} gradientUnits="userSpaceOnUse"
          initial={{ x1: '0%', x2: '0%', y1: '0%', y2: '0%' }} animate={controls}>
          <stop stopColor={gradientStartColor} stopOpacity="0" />
          <stop stopColor={gradientStartColor} />
          <stop offset="32.5%" stopColor={gradientStopColor} />
          <stop offset="100%" stopColor={gradientStopColor} stopOpacity="0" />
        </motion.linearGradient>
      </defs>
    </svg>
  );
}
