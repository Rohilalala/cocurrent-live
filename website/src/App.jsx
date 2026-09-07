import { useCallback, useEffect, useState } from 'react';
import Nav from './components/Nav';
import AuthModal from './components/AuthModal';
import Home from './pages/Home';
import Connection from './pages/Connection';
import WorkspacePage from './pages/WorkspacePage';
import Advantages from './pages/Advantages';
import Contact from './pages/Contact';
import usePerformance from './hooks/usePerformance';

/* Internal page ids (never shown as numbers to the user). */
const PAGES = [
  { id: 'home', label: 'Home' },
  { id: 'connection', label: 'Connection' },
  { id: 'workspace', label: 'Workspace' },
  { id: 'advantages', label: 'Advantages' },
  { id: 'contact', label: 'Contact' },
];

const readTheme = () => {
  const q = new URLSearchParams(window.location.search).get('theme');
  if (q === 'light' || q === 'dark') return q;
  try {
    const saved = localStorage.getItem('concurrent-theme');
    if (saved === 'light' || saved === 'dark') return saved;
  } catch { /* storage unavailable */ }
  return window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
};

export default function App() {
  const [theme, setTheme] = useState(readTheme);
  const [auth, setAuth] = useState(() => { const a = new URLSearchParams(window.location.search).get('auth'); return a === 'login' || a === 'signup' ? a : null; });
  const [active, setActive] = useState('home');
  const { lite, setLite } = usePerformance();

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try { localStorage.setItem('concurrent-theme', theme); } catch { /* ignore */ }
  }, [theme]);

  useEffect(() => {
    const obs = new IntersectionObserver(entries => {
      entries.forEach(e => e.isIntersecting && setActive(e.target.id));
    }, { threshold: 0.5 });
    PAGES.forEach(p => { const el = document.getElementById(p.id); if (el) obs.observe(el); });
    return () => obs.disconnect();
  }, []);

  const toggleTheme = useCallback(() => setTheme(t => (t === 'dark' ? 'light' : 'dark')), []);
  const closeAuth = useCallback(() => setAuth(null), []);
  const goTo = useCallback(id => document.getElementById(id)?.scrollIntoView({ behavior: 'smooth' }), []);

  // Preview hook: ?only=<page id> renders a single page (used by scripts/shoot.mjs).
  const only = new URLSearchParams(window.location.search).get('only');
  const show = id => !only || only === id;

  return (
    <>
      <Nav theme={theme} onToggleTheme={toggleTheme} onOpenAuth={setAuth} active={active} goTo={goTo} />
      <nav className="dots" aria-label="Pages">
        {PAGES.map(p => (
          <button key={p.id} type="button" className={`dots__dot ${active === p.id ? 'is-active' : ''}`} title={p.label} aria-label={p.label} aria-current={active === p.id ? 'page' : undefined} onClick={() => goTo(p.id)} />
        ))}
      </nav>
      <main>
        {show('home') && <Home onOpenAuth={setAuth} goTo={goTo} />}
        {show('connection') && <Connection />}
        {show('workspace') && <WorkspacePage />}
        {show('advantages') && <Advantages theme={theme} />}
        {show('contact') && <Contact lite={lite} setLite={setLite} />}
      </main>
      {auth && <AuthModal mode={auth} onClose={closeAuth} onSwitch={setAuth} />}
    </>
  );
}
