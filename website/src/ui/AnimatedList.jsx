/*
 * Adapted from Magic UI Animated List (MIT), discovered on 21st.dev.
 * Source blob: 56028f0446caa9d320e63b5b4c7ed0ceea5a1093
 * Copyright (c) Magic UI. See ../../THIRD_PARTY_NOTICES.md.
 */
import { Children, memo, useEffect, useMemo, useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';

export function AnimatedListItem({ children, still = false }) {
  return (
    <motion.div className="animated-list__item" layout={!still}
      initial={still ? false : { y: -8, opacity: 0 }}
      animate={{ y: 0, opacity: 1 }} exit={still ? undefined : { opacity: 0 }}
      transition={still ? { duration: 0 } : { type: 'spring', stiffness: 350, damping: 40 }}>
      {children}
    </motion.div>
  );
}

export const AnimatedList = memo(function AnimatedList({
  children, className = '', delay = 1000, visibleCount, paused = false,
  reducedMotion = false, newestFirst = true, ...props
}) {
  const systemReducedMotion = useReducedMotion();
  const still = reducedMotion || systemReducedMotion;
  const [index, setIndex] = useState(0);
  const childrenArray = useMemo(() => Children.toArray(children), [children]);
  useEffect(() => {
    if (visibleCount !== undefined || paused || still || index >= childrenArray.length - 1) return;
    const timeout = setTimeout(() => setIndex(previous => previous + 1), delay);
    return () => clearTimeout(timeout);
  }, [index, delay, childrenArray.length, visibleCount, paused, still]);
  const count = visibleCount ?? (still ? childrenArray.length : index + 1);
  const items = childrenArray.slice(0, count);
  if (newestFirst) items.reverse();
  return (
    <div className={`animated-list ${className}`} {...props}>
      <AnimatePresence initial={!still}>
        {items.map(item => <AnimatedListItem key={item.key} still={still || paused}>{item}</AnimatedListItem>)}
      </AnimatePresence>
    </div>
  );
});
