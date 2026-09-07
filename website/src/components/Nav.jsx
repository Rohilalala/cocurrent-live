import { useState } from 'react';
import { Logo, ModeSwitch } from './ui';
import { Menu, Close } from './Icons';

export default function Nav({ theme, onToggleTheme, onOpenAuth, active, goTo }) {
  const [open, setOpen] = useState(false);
  const nav = (e, id) => { e.preventDefault(); setOpen(false); goTo(id); };
  return (
    <nav className="nav glass" aria-label="Primary">
      <Logo onClick={e => nav(e, 'home')} />
      <div className={`nav__right ${open ? 'is-open glass' : ''}`}>
        <a className={`nav__item ${active === 'home' ? 'nav__item--active' : ''}`} href="#home" onClick={e => nav(e, 'home')}>Home</a>
        <button className="nav__item" type="button" onClick={() => { setOpen(false); onOpenAuth('login'); }}>Login / Sign Up</button>
        <a className={`nav__item ${active === 'contact' ? 'nav__item--active' : ''}`} href="#contact" onClick={e => nav(e, 'contact')}>Contact Us</a>
        <span className="nav__divider" />
        <ModeSwitch theme={theme} onToggle={onToggleTheme} />
        <button className="nav__item nav__menu" type="button" aria-label="Menu" aria-expanded={open} onClick={() => setOpen(o => !o)}>
          {open ? <Close /> : <Menu />}
        </button>
      </div>
    </nav>
  );
}
