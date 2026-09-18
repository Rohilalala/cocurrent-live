import { useEffect, useRef, useState } from 'react';
import { AmbientField } from './ui/AmbientField';
import { ScrollVideo } from './ui/ScrollVideo';

const FRAGMENTS = [
  { id: 'intent', label: 'INTENT', detail: 'WHAT WE ARE BUILDING', left: 8, top: 14, scatterX: -44, scatterY: 30, tone: 'dark' },
  { id: 'decision', label: 'DECISION / 042', detail: 'LEAD APPROVED', left: 55, top: 8, scatterX: 50, scatterY: -22, tone: 'orange' },
  { id: 'constraint', label: 'CONSTRAINT', detail: 'AUTH SESSION / V4', left: 67, top: 48, scatterX: 70, scatterY: 38, tone: 'line' },
  { id: 'change', label: 'SAVED CHANGE', detail: 'SOURCE 91CD', left: 24, top: 59, scatterX: -58, scatterY: 46, tone: 'paper' },
];

const ALIGN_WORDS = [
  { text: 'ONE', x: -72, y: 78, rotate: -11 },
  { text: 'SHARED', x: 30, y: -68, rotate: 7 },
  { text: 'CONTEXT', x: 84, y: 64, rotate: -6 },
];

const localAsset = (value) => typeof value === 'string' && value.startsWith('/') && !value.startsWith('//') ? value : undefined;
const createFragmentPositions = () => Object.fromEntries(FRAGMENTS.map(({ id }) => [id, { x: 0, y: 0 }]));

function useReducedMotion() {
  const [reduced, setReduced] = useState(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  useEffect(() => {
    const query = window.matchMedia('(prefers-reduced-motion: reduce)');
    const update = () => setReduced(query.matches);
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  return reduced;
}

function useScatterScale() {
  const getScale = () => window.innerWidth <= 900 ? 0.4 : 1;
  const [scale, setScale] = useState(getScale);
  useEffect(() => {
    const update = () => setScale(getScale());
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);
  return scale;
}

function Brand() {
  return <span className="brand"><img src="/brand/concurrent-logo-mark.svg" alt="" /><b>COCURRENT</b></span>;
}

function FragmentPlayground({ reducedMotion }) {
  const fieldRef = useRef(null);
  const dragRef = useRef(null);
  const [assembled, setAssembled] = useState(reducedMotion);
  const [positions, setPositions] = useState(createFragmentPositions);

  useEffect(() => {
    if (reducedMotion) return undefined;
    const node = fieldRef.current;
    if (!node) return undefined;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) {
        setAssembled(true);
        observer.disconnect();
      }
    }, { threshold: 0.32 });
    observer.observe(node);
    return () => observer.disconnect();
  }, [reducedMotion]);

  useEffect(() => {
    const node = fieldRef.current;
    if (!node) return undefined;
    let width = node.clientWidth;
    let height = node.clientHeight;
    const observer = new ResizeObserver(() => {
      const nextWidth = node.clientWidth;
      const nextHeight = node.clientHeight;
      if (nextWidth !== width || nextHeight !== height) {
        width = nextWidth;
        height = nextHeight;
        dragRef.current = null;
        setPositions(createFragmentPositions());
      }
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const moveByKey = (id, event) => {
    const directions = { ArrowLeft: [-8, 0], ArrowRight: [8, 0], ArrowUp: [0, -8], ArrowDown: [0, 8] };
    if (!directions[event.key]) return;
    event.preventDefault();
    const bounds = fieldRef.current?.getBoundingClientRect();
    const element = event.currentTarget.getBoundingClientRect();
    if (!bounds) return;
    const [deltaX, deltaY] = directions[event.key];
    setPositions((current) => {
      const position = current[id];
      const x = Math.min(position.x + bounds.right - element.right, Math.max(position.x + bounds.left - element.left, position.x + deltaX));
      const y = Math.min(position.y + bounds.bottom - element.bottom, Math.max(position.y + bounds.top - element.top, position.y + deltaY));
      return { ...current, [id]: { x, y } };
    });
  };

  const startDrag = (id, event) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    const bounds = fieldRef.current?.getBoundingClientRect();
    const element = event.currentTarget.getBoundingClientRect();
    if (!bounds) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    const current = positions[id];
    dragRef.current = {
      id, pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, current,
      minX: current.x + bounds.left - element.left,
      maxX: current.x + bounds.right - element.right,
      minY: current.y + bounds.top - element.top,
      maxY: current.y + bounds.bottom - element.bottom,
    };
  };

  const drag = (event) => {
    const active = dragRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    const x = Math.min(active.maxX, Math.max(active.minX, active.current.x + event.clientX - active.startX));
    const y = Math.min(active.maxY, Math.max(active.minY, active.current.y + event.clientY - active.startY));
    setPositions((current) => ({ ...current, [active.id]: { x, y } }));
  };

  const stopDrag = (event) => {
    if (dragRef.current?.pointerId === event.pointerId) dragRef.current = null;
  };

  const reset = () => setPositions(createFragmentPositions());

  return (
    <div className={`fragment-field${assembled || reducedMotion ? ' is-assembled' : ''}`} ref={fieldRef}>
      <div className="fragment-field__axis" aria-hidden="true"><span>LOCAL</span><i /><span>SHARED</span></div>
      {FRAGMENTS.map((fragment, index) => (
        <div className={`fragment-slot fragment-slot--${fragment.id}`} key={fragment.id} style={{ left: `${fragment.left}%`, top: `${fragment.top}%`, '--scatter-x': `${fragment.scatterX}px`, '--scatter-y': `${fragment.scatterY}px`, '--delay': `${index * 80}ms` }}>
          <button
            className={`fragment fragment--${fragment.tone}`}
            type="button"
            aria-label={`Move ${fragment.label}. Use arrow keys or drag.`}
            style={{ transform: `translate3d(${positions[fragment.id].x}px, ${positions[fragment.id].y}px, 0)` }}
            onKeyDown={(event) => moveByKey(fragment.id, event)}
            onPointerDown={(event) => startDrag(fragment.id, event)}
            onPointerMove={drag}
            onPointerUp={stopDrag}
            onPointerCancel={stopDrag}
          >
            <span>0{index + 1}</span><strong>{fragment.label}</strong><small>{fragment.detail}</small>
          </button>
        </div>
      ))}
      <button className="fragment-reset" type="button" onClick={reset}>RESET POSITIONS ↺</button>
      <p className="fragment-hint">DRAG THE FRAGMENTS · ARROW KEYS ALSO WORK</p>
    </div>
  );
}

function AlignmentInstallation({ value, setValue, scale }) {
  const scatter = (100 - value) / 100 * scale;
  return (
    <div className="alignment-installation">
      <div className="alignment-stage" aria-label={`Context alignment ${value} percent`}>
        <div className="alignment-stage__frame" aria-hidden="true"><span>SEPARATE</span><span>SHARED</span></div>
        <div className="alignment-phrase" aria-hidden="true">
          {ALIGN_WORDS.map((word) => (
            <span key={word.text} style={{ transform: `translate3d(${word.x * scatter}px, ${word.y * scatter}px, 0) rotate(${word.rotate * scatter}deg)`, opacity: 0.54 + value * 0.0046 }}>{word.text}</span>
          ))}
        </div>
      </div>
      <div className="alignment-control">
        <label htmlFor="alignment">ALIGNMENT <output>{String(value).padStart(3, '0')}</output></label>
        <input id="alignment" type="range" min="0" max="100" value={value} onChange={(event) => setValue(Number(event.target.value))} />
        <div><span>SEPARATE</span><span>ONE CONTEXT</span></div>
      </div>
    </div>
  );
}

export default function App() {
  const reducedMotion = useReducedMotion();
  const scatterScale = useScatterScale();
  const [paused, setPaused] = useState(false);
  const [documentVisible, setDocumentVisible] = useState(!document.hidden);
  const [alignment, setAlignment] = useState(28);
  const scrollVideoSrc = localAsset(import.meta.env.VITE_SCROLL_VIDEO_URL) ?? '/cocurrent-hero.mp4';
  const motionPaused = paused || !documentVisible;

  useEffect(() => {
    const update = () => setDocumentVisible(!document.hidden);
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  }, []);

  return (
    <div className="site" id="top">
      <a className="skip-link" href="#main">Skip to content</a>
      <header className="site-header">
        <a href="#top" aria-label="Cocurrent home"><Brand /></a>
        <nav aria-label="Primary navigation"><a href="#concept">CONCEPT</a><a href="#playground">PLAYGROUND</a><a href="#agents">AGENTS</a></nav>
        <span className="preview-label"><i />PRIVATE PREVIEW</span>
        <button className="motion-control" type="button" aria-pressed={paused} onClick={() => setPaused((current) => !current)} disabled={reducedMotion}>{paused ? 'PLAY AMBIENT' : 'PAUSE AMBIENT'}</button>
      </header>

      <main id="main">
        <div className="opening-environment">
          <AmbientField variant="hero" paused={motionPaused} reducedMotion={reducedMotion} interactionSelector=".opening-environment" />
          <section className="hero" aria-labelledby="hero-title">
            <div className="hero__grain" aria-hidden="true" />
            <div className="hero__annotation hero__annotation--left"><span>CONTEXT LAYER</span><b>BUILD / 01</b></div>
            <div className="hero__annotation hero__annotation--right"><span>MULTI-AGENT</span><b>MCP / CONTEXT</b></div>
            <div className="hero__content">
              <p className="eyebrow">COCURRENT / SHARED DIRECTION</p>
              <h1 id="hero-title">Many agents.<br />One shared context.</h1>
              <p className="hero__summary">Shared context and live verification for coding agents.</p>
              <a className="explore-link" href="#concept">EXPLORE THE IDEA <span>↓</span></a>
            </div>
          </section>

          <section className="paper-chapter" id="concept" aria-labelledby="context-title">
            <div className="chapter-index chapter-index--dark"><span>01 / CONTEXT</span><i /><small>INFORMATION TRAVELS WITH THE WORK</small></div>
            <div className="paper-copy"><h2 id="context-title">Work travels.<br />Context should, too.</h2><div><p>Every coding session starts with a different view.</p><p>Decisions, constraints, and changes should move together.</p></div></div>
            <FragmentPlayground reducedMotion={reducedMotion} />
          </section>
        </div>

        <section className="installation" id="playground" aria-labelledby="installation-title">
          <div className="chapter-index chapter-index--dark"><span>02 / COORDINATION</span><i /><small>MOVE THE CONTROL TO ALIGN</small></div>
          <div className="installation__intro"><h2 id="installation-title">Separate work.<br />Shared direction.</h2><p>Approved context before work.<br />Live verification while you build.</p></div>
          <AlignmentInstallation value={alignment} setValue={setAlignment} scale={scatterScale} />
        </section>

        <ScrollVideo src={scrollVideoSrc} reducedMotion={reducedMotion} />

        <section className="agents" id="agents" aria-labelledby="agents-title">
          <div className="chapter-index"><span>04 / AGENTS</span><i /><small>PILOT SURFACES</small></div>
          <div className="agents__intro"><h2 id="agents-title">More sessions.<br />The same direction.</h2><p>Context stays useful where the work already happens.</p></div>
          <div className="agent-names" aria-label="Pilot coding agents">
            <div><span>01</span><strong>Claude Code</strong><small>PILOT CLIENT</small></div>
            <div><span>02</span><strong>Codex</strong><small>PILOT CLIENT</small></div>
            <div><span>↳</span><strong>MCP context</strong><small>DELIVERY LAYER</small></div>
          </div>
        </section>
      </main>

      <footer className="private-close">
        <div className="private-close__brand"><Brand /><span>PRIVATE / FOR NOW</span></div>
        <p>Cocurrent is being prepared for multi-agent teams.</p>
        <a href="#top">BACK TO TOP ↑</a>
        <small>SHARED CONTEXT · LIVE VERIFICATION</small>
      </footer>
    </div>
  );
}
