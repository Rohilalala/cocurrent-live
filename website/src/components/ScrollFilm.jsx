import { useEffect, useRef, useState } from 'react';

const clamp = value => Math.min(1, Math.max(0, value));

export default function ScrollFilm({ chapters }) {
  const sectionRef = useRef(null);
  const [active, setActive] = useState(0);

  useEffect(() => {
    const section = sectionRef.current;
    if (!section) return undefined;
    let disposed = false;
    let frame = 0;
    const render = () => {
      frame = 0;
      if (document.hidden) return;
      const rect = section.getBoundingClientRect();
      const distance = Math.max(1, section.offsetHeight - section.firstElementChild.offsetHeight);
      const progress = clamp(-rect.top / distance);
      section.style.setProperty('--film-progress', progress.toFixed(4));
      const nextChapter = Math.min(chapters.length - 1, Math.floor(progress * chapters.length));
      setActive(current => current === nextChapter ? current : nextChapter);
    };
    const update = () => {
      if (!frame && !disposed) frame = window.requestAnimationFrame(render);
    };
    window.addEventListener('scroll', update, { passive: true });
    window.addEventListener('resize', update);
    document.addEventListener('visibilitychange', update);
    update();

    return () => {
      disposed = true;
      window.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
      document.removeEventListener('visibilitychange', update);
      window.cancelAnimationFrame(frame);
    };
  }, [chapters.length]);

  const chapter = chapters[active];

  return (
    <section className="film" id="story" ref={sectionRef} aria-label="How Cocurrent keeps parallel work aligned">
      <div className="film__sticky">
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
