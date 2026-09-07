import { useEffect } from 'react';
import { Logo, Button, Field } from './ui';
import { Close } from './Icons';

/**
 * Authentication modal — one component, two variants: "login" | "signup".
 * Opens over the current page with a subtle overlay; Escape or the close button dismisses it.
 */
export default function AuthModal({ mode, onClose, onSwitch }) {
  useEffect(() => {
    const onKey = e => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { window.removeEventListener('keydown', onKey); document.body.style.overflow = prev; };
  }, [onClose]);

  const login = mode === 'login';
  return (
    <div className="modal-root" role="dialog" aria-modal="true" aria-labelledby="auth-title">
      <div className="modal-root__overlay" onClick={onClose} />
      <div className="modal">
        <div className="modal__top">
          <Logo />
          <button type="button" className="close" aria-label="Close" onClick={onClose}><Close /></button>
        </div>
        <div>
          <h2 id="auth-title" className="modal__title">{login ? 'Welcome back.' : 'Start working together.'}</h2>
          <p className="modal__sub">{login ? 'Continue where you left off.' : 'Bring your people and AI agents into one shared workspace.'}</p>
        </div>
        <form className="modal__form" onSubmit={e => { e.preventDefault(); onClose(); }}>
          {!login && <Field label="Name" placeholder="Maya Chen" autoComplete="name" />}
          <Field label="Email" type="email" placeholder="you@company.com" autoComplete="email" />
          <Field label="Password" type="password" placeholder="••••••••••" autoComplete={login ? 'current-password' : 'new-password'} />
          {login && <button type="button" className="modal__link modal__link--small">Forgot password?</button>}
          <Button block type="submit">{login ? 'Log in' : 'Create account'}</Button>
        </form>
        <div className="modal__foot">
          <span>{login ? "Don't have an account?" : 'Already have an account?'}</span>
          <button type="button" className="modal__link" onClick={() => onSwitch(login ? 'signup' : 'login')}>{login ? 'Sign up' : 'Log in'}</button>
        </div>
      </div>
    </div>
  );
}
