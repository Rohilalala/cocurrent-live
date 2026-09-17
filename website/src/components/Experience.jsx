import { useEffect, useRef } from 'react';

const clamp = value => Math.min(1, Math.max(0, value));

export default function Experience() {
  const hostRef = useRef(null);
  const darkRef = useRef(null);

  useEffect(() => {
    const host = hostRef.current;
    const dark = darkRef.current;
    const story = document.getElementById('story');
    const closing = document.getElementById('contact');
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
    const pointer = { x: 0, y: 0 };
    let scene;
    let loading = false;
    let disposed = false;
    let frame = 0;
    let contextLost = false;

    const render = () => {
      frame = 0;
      if (document.hidden) return;
      const height = host.clientHeight;
      const storyBounds = story.getBoundingClientRect();
      const closeBounds = closing.getBoundingClientRect();
      const phase = storyBounds.top > height / 2 ? 'intro' : closeBounds.top > height / 2 ? 'story' : 'outro';
      const progress = phase === 'story'
        ? clamp(-storyBounds.top / Math.max(1, story.offsetHeight - height))
        : phase === 'intro'
          ? clamp(window.scrollY / height)
          : clamp((height - closeBounds.top) / height);

      dark.style.clipPath = `inset(${Math.max(0, storyBounds.top)}px 0 ${Math.max(0, height - storyBounds.bottom)}px 0)`;
      host.dataset.phase = phase;
      host.dataset.progress = progress.toFixed(4);

      // Let the sculpture fade through the paper/dark boundary as the sections pass.
      const boundary = storyBounds.top > 0 ? storyBounds.top : closeBounds.top;
      const crossing = clamp(boundary / height);
      host.style.opacity = reduced.matches ? 1 : Math.abs(crossing * 2 - 1);
      if (!reduced.matches && !contextLost) scene?.draw(progress, pointer, phase);
    };

    const schedule = () => {
      if (!disposed && !frame) frame = requestAnimationFrame(render);
    };
    const load = async () => {
      if (scene || loading || reduced.matches) return;
      loading = true;
      try {
        const { createFlowScene } = await import('./flow-scene');
        if (disposed || reduced.matches) return;
        scene = createFlowScene(host);
        host.dataset.ready = 'true';
        schedule();
      } catch {
        host.dataset.ready = 'false';
      } finally {
        loading = false;
      }
    };
    const move = event => {
      if (event.pointerType !== 'mouse' || reduced.matches) return;
      pointer.x = event.clientX / host.clientWidth * 2 - 1;
      pointer.y = event.clientY / host.clientHeight * 2 - 1;
      schedule();
    };
    const leave = () => {
      pointer.x = 0;
      pointer.y = 0;
      schedule();
    };
    const preferenceChanged = () => {
      leave();
      load();
    };
    const lost = event => {
      event.preventDefault();
      contextLost = true;
      host.dataset.ready = 'false';
    };
    const restored = () => {
      contextLost = false;
      host.dataset.ready = 'true';
      schedule();
    };

    window.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule);
    window.addEventListener('pointermove', move, { passive: true });
    document.documentElement.addEventListener('pointerleave', leave);
    document.addEventListener('visibilitychange', schedule);
    reduced.addEventListener('change', preferenceChanged);
    host.addEventListener('webglcontextlost', lost, true);
    host.addEventListener('webglcontextrestored', restored, true);
    load();
    schedule();

    return () => {
      disposed = true;
      cancelAnimationFrame(frame);
      window.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
      window.removeEventListener('pointermove', move);
      document.documentElement.removeEventListener('pointerleave', leave);
      document.removeEventListener('visibilitychange', schedule);
      reduced.removeEventListener('change', preferenceChanged);
      host.removeEventListener('webglcontextlost', lost, true);
      host.removeEventListener('webglcontextrestored', restored, true);
      scene?.dispose();
    };
  }, []);

  return (
    <div className="experience" aria-hidden="true">
      <div className="experience__dark" ref={darkRef} />
      <div className="experience__scene" ref={hostRef} data-phase="intro">
        <svg className="experience__fallback" viewBox="0 0 1000 400" fill="none">
          {[80, 160, 240, 320].map((y, index) => (
            <g key={y} className={index === 1 ? 'is-signal' : ''}>
              <path d={`M 60 ${y} C 420 ${y} 580 200 940 200`} strokeDasharray="3 12" />
              <circle cx="60" cy={y} r="4" />
            </g>
          ))}
          <circle cx="780" cy="200" r="32" stroke="currentColor" opacity="0.18" />
          <circle cx="780" cy="200" r="11" stroke="#ff5a36" opacity="0.7" />
        </svg>
      </div>
    </div>
  );
}
