import { useEffect, useId, useRef, useState } from 'react';

const clamp = (value, minimum = 0, maximum = 1) => Math.min(maximum, Math.max(minimum, value));

export function ScrollVideo({ src = '/cocurrent-hero.mp4', reducedMotion = false }) {
  const titleId = useId();
  const wrapperRef = useRef(null);
  const videoRef = useRef(null);
  const durationRef = useRef(0);
  const targetRef = useRef(0);
  const seekingRef = useRef(false);
  const visibleRef = useRef(false);
  const frameRef = useRef(0);
  const [media, setMedia] = useState({ src, status: 'loading' });
  const status = media.src === src ? media.status : 'loading';
  const ready = status === 'ready';
  const scrubEnabled = ready && !reducedMotion;

  useEffect(() => {
    const wrapper = wrapperRef.current;
    const video = videoRef.current;
    if (!wrapper || !video) return undefined;
    durationRef.current = video.readyState >= 1 && Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
    targetRef.current = 0;
    seekingRef.current = false;

    const applyLatestSeek = () => {
      if (!scrubEnabled || !visibleRef.current || document.hidden || !durationRef.current) return;
      if (seekingRef.current || video.seeking) return;
      const target = targetRef.current;
      if (Math.abs(video.currentTime - target) < 0.012) return;
      seekingRef.current = true;
      try {
        video.currentTime = target;
      } catch {
        seekingRef.current = false;
      }
    };

    const update = () => {
      frameRef.current = 0;
      const rect = wrapper.getBoundingClientRect();
      const viewport = window.innerHeight;
      const fallbackProgress = reducedMotion ? 0.5 : clamp((viewport - rect.top) / Math.max(1, rect.height + viewport));
      wrapper.style.setProperty('--cinema-drift', `${reducedMotion ? 0 : (fallbackProgress - 0.5) * 220}px`);
      wrapper.style.setProperty('--cinema-turn', `${reducedMotion ? 0 : (fallbackProgress - 0.5) * 24}deg`);
      wrapper.style.setProperty('--cinema-scale', reducedMotion ? '1' : String(0.92 + fallbackProgress * 0.16));
      if (!scrubEnabled || !durationRef.current) return;
      const travel = Math.max(1, rect.height - viewport);
      const progress = clamp(-rect.top / travel);
      const endEpsilon = Math.min(1 / 30, durationRef.current * 0.002);
      targetRef.current = progress * Math.max(0, durationRef.current - endEpsilon);
      applyLatestSeek();
    };

    const schedule = () => {
      if (visibleRef.current && !frameRef.current) frameRef.current = window.requestAnimationFrame(update);
    };
    const onSeeked = () => {
      seekingRef.current = false;
      if (Math.abs(video.currentTime - targetRef.current) >= 0.012) schedule();
    };
    const onVisibility = () => {
      if (!document.hidden) schedule();
    };
    const intersection = new IntersectionObserver(([entry]) => {
      visibleRef.current = entry.isIntersecting;
      if (entry.isIntersecting) schedule();
    }, { rootMargin: '15% 0px' });
    const resize = new ResizeObserver(schedule);
    intersection.observe(wrapper);
    resize.observe(wrapper);
    window.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule);
    document.addEventListener('visibilitychange', onVisibility);
    video.addEventListener('seeked', onSeeked);
    schedule();
    return () => {
      window.cancelAnimationFrame(frameRef.current);
      frameRef.current = 0;
      intersection.disconnect();
      resize.disconnect();
      window.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
      document.removeEventListener('visibilitychange', onVisibility);
      video.removeEventListener('seeked', onSeeked);
      visibleRef.current = false;
      seekingRef.current = false;
    };
  }, [src, scrubEnabled, reducedMotion]);

  const onMetadata = (event) => {
    const video = event.currentTarget;
    if (videoRef.current !== video) return;
    if (!Number.isFinite(video.duration) || video.duration <= 0) {
      setMedia({ src, status: 'error' });
      return;
    }
    durationRef.current = video.duration;
    targetRef.current = 0;
    video.currentTime = 0;
    setMedia({ src, status: 'ready' });
  };

  return (
    <section className={`scroll-video scroll-video--${scrubEnabled ? 'scrub' : ready ? 'static' : 'fallback'}`} ref={wrapperRef} aria-labelledby={titleId}>
      <div className="scroll-video__sticky">
        <video key={src} ref={videoRef} src={src} muted playsInline preload="metadata" aria-hidden="true" onLoadedMetadata={onMetadata} onError={(event) => { if (videoRef.current === event.currentTarget) setMedia({ src, status: 'error' }); }} />
        <div className="scroll-video__fallback" aria-hidden="true"><i /><i /><i /><span>CO</span></div>
        <div className="scroll-video__shade" aria-hidden="true" />
        <header className="scroll-video__copy">
          <span>03 / CINEMATIC STUDY</span>
          <h2 id={titleId}>Context in motion.</h2>
          <p>{ready ? (reducedMotion ? 'A still moment from the shared flow.' : 'Scroll to move through the shared flow.') : 'A shared direction, taking shape.'}</p>
        </header>
        <span className="scroll-video__status">{ready ? (reducedMotion ? 'STATIC FRAME' : 'SCROLL / SCRUB') : 'ABSTRACT STUDY'}</span>
      </div>
    </section>
  );
}
