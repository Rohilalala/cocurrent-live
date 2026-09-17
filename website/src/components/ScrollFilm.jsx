import { useEffect, useRef, useState } from 'react';

const clamp = value => Math.min(1, Math.max(0, value));

export default function ScrollFilm({ chapters }) {
  const sectionRef = useRef(null);
  const sceneRef = useRef(null);
  const [active, setActive] = useState(0);

  useEffect(() => {
    const section = sectionRef.current;
    const host = sceneRef.current;
    if (!section || !host) return undefined;
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
    let scene;
    let disposed = false;
    let frame = 0;
    let visible = false;
    const pointer = { x: 0, y: 0 };
    const render = () => {
      frame = 0;
      if (document.hidden) return;
      const rect = section.getBoundingClientRect();
      const distance = Math.max(1, section.offsetHeight - host.parentElement.offsetHeight);
      const progress = clamp(-rect.top / distance);
      section.style.setProperty('--film-progress', progress.toFixed(4));
      const nextChapter = Math.min(chapters.length - 1, Math.floor(progress * chapters.length));
      setActive(current => current === nextChapter ? current : nextChapter);
      if (visible && !reducedMotion.matches) scene?.draw(progress, pointer);
    };
    const update = () => {
      if (!frame && !disposed) frame = window.requestAnimationFrame(render);
    };
    const move = event => {
      if (event.pointerType !== 'mouse' || reducedMotion.matches) return;
      const rect = host.getBoundingClientRect();
      pointer.x = clamp((event.clientX - rect.left) / rect.width) * 2 - 1;
      pointer.y = clamp((event.clientY - rect.top) / rect.height) * 2 - 1;
      update();
    };
    const leave = () => {
      pointer.x = 0;
      pointer.y = 0;
      update();
    };
    const load = () => {
      if (reducedMotion.matches || scene) return;
      import('./flow-scene').then(({ createFlowScene }) => {
        if (disposed || scene) return;
        scene = createFlowScene(host);
        host.dataset.ready = 'true';
        update();
      }).catch(() => { host.dataset.ready = 'false'; });
    };
    const preferenceChanged = () => {
      leave();
      load();
    };

    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      if (visible) { load(); update(); }
    });
    observer.observe(section);
    const sticky = host.parentElement;
    sticky.addEventListener('pointermove', move);
    sticky.addEventListener('pointerleave', leave);
    host.addEventListener('webglcontextlost', () => { host.dataset.ready = 'false'; }, { once: true, capture: true });
    window.addEventListener('scroll', update, { passive: true });
    window.addEventListener('resize', update);
    document.addEventListener('visibilitychange', update);
    reducedMotion.addEventListener('change', preferenceChanged);
    update();

    return () => {
      disposed = true;
      observer.disconnect();
      sticky.removeEventListener('pointermove', move);
      sticky.removeEventListener('pointerleave', leave);
      window.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
      document.removeEventListener('visibilitychange', update);
      reducedMotion.removeEventListener('change', preferenceChanged);
      window.cancelAnimationFrame(frame);
      scene?.dispose();
    };
  }, [chapters.length]);

  const chapter = chapters[active];

  return (
    <section className="film" id="story" ref={sectionRef} aria-label="How Cocurrent keeps parallel work aligned">
      <div className="film__sticky">
        <div ref={sceneRef} className="film__scene" aria-hidden="true">
          <svg className="film__fallback" viewBox="0 0 1000 400" fill="none">
            {[80, 140, 200, 260, 320].map((y, index) => (
              <g key={y} stroke={index === 2 ? '#ff5a36' : '#f1eee6'} opacity={index === 2 ? 1 : 0.4}>
                <path d={`M 60 ${y} C 420 ${y} 580 200 940 200`} />
                <circle cx="60" cy={y} r="4" fill="currentColor" />
              </g>
            ))}
          </svg>
        </div>

        <div className="film__topline">
          <span>How it stays aligned</span>
          <span>{String(active + 1).padStart(2, '0')} / {String(chapters.length).padStart(2, '0')}</span>
        </div>

        <article key={active} className={`film__chapter film__chapter--${chapter.position}`}>
          <p>{chapter.marker}</p>
          <h2>{chapter.title}</h2>
          <div className="film__chapter-body">{chapter.body}</div>
        </article>

        <div className="film__progress" aria-hidden="true">
          <span />
        </div>
      </div>
    </section>
  );
}
