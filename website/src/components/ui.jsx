import { ArrowRight, Check, CheckCircle, Sparkle, Sun, Moon } from './Icons';

/* ---------- Logo: the supplied Concurrent mark (outer cream C, inner orange C, centre dot) + wordmark ----------
   Vector redraw of public/brand/concurrent-logo-source.jpeg so it works on light and dark backgrounds. */
export function Logo({ onClick }) {
  return (
    <a className="logo" href="#home" aria-label="Concurrent home" onClick={onClick}>
      <svg className="logo__mark" viewBox="0 0 64 64" aria-hidden="true">
        <path d="M47.43 13.61 A24 24 0 1 0 47.43 50.39" fill="none" stroke="currentColor" strokeWidth="4.5" strokeLinecap="round" />
        <path d="M40.6 19.71 A15 15 0 1 0 40.6 44.29" fill="none" stroke="#FF633F" strokeWidth="5" strokeLinecap="round" />
        <circle cx="32" cy="32" r="3" fill="currentColor" />
      </svg>
      <span className="logo__word">Concurrent</span>
    </a>
  );
}

/* ---------- Mode switch: horizontal sliding pill ---------- */
export function ModeSwitch({ theme, onToggle }) {
  const dark = theme === 'dark';
  return (
    <button
      type="button"
      role="switch"
      aria-checked={dark}
      aria-label={dark ? 'Switch to light mode' : 'Switch to dark mode'}
      className="switch"
      onClick={onToggle}
    >
      <Sun className="switch__icon switch__icon--sun" />
      <Moon className="switch__icon switch__icon--moon" />
      <span className="switch__thumb">{dark ? <Moon /> : <Sun />}</span>
    </button>
  );
}

/* ---------- Buttons ---------- */
export function Button({ variant = 'primary', icon = true, block = false, children, ...rest }) {
  const cls = ['btn', `btn--${variant}`, block && 'btn--block'].filter(Boolean).join(' ');
  return (
    <button type="button" className={cls} {...rest}>
      {children}
      {icon && <ArrowRight />}
    </button>
  );
}

/* ---------- Status indicator ---------- */
export const Dot = ({ state = 'active' }) => <span className={`dot dot--${state}`} aria-hidden="true" />;

/* ---------- Context pill ---------- */
export function Pill({ active = false, icon: Icon = CheckCircle, children, style, className = '', onClick, title }) {
  const Tag = onClick ? 'button' : 'span';
  return (
    <Tag type={onClick ? 'button' : undefined} onClick={onClick} title={title} aria-pressed={onClick ? active : undefined}
      className={`pill glass ${active ? 'pill--active' : ''} ${className}`} style={style}>
      <Icon />
      {children}
    </Tag>
  );
}

/* ---------- Human / AI agent cards (selectable) ---------- */
const dotFor = state => (state === 'active' ? 'active' : state === 'waiting' ? 'idle' : 'asleep');

export function Human({ initial, name, role, state = 'active', selected = false, onClick, className = '', style }) {
  const Tag = onClick ? 'button' : 'div';
  return (
    <Tag type={onClick ? 'button' : undefined} onClick={onClick} aria-pressed={onClick ? selected : undefined}
      className={`person glass ${selected ? 'is-selected' : ''} ${state === 'offline' ? 'is-offline' : ''} ${className}`} style={style}>
      <span className="person__avatar person__avatar--human">{initial}</span>
      <span className="person__text">
        <span className="person__name">{name}</span>
        <span className="person__role">{role}</span>
      </span>
      <Dot state={dotFor(state)} />
    </Tag>
  );
}

export function Agent({ name, role, state = 'active', selected = false, onClick, className = '', style }) {
  const Tag = onClick ? 'button' : 'div';
  return (
    <Tag type={onClick ? 'button' : undefined} onClick={onClick} aria-pressed={onClick ? selected : undefined}
      className={`person glass ${state === 'active' ? 'person--working' : ''} ${selected ? 'is-selected' : ''} ${state === 'offline' || state === 'idle' ? 'is-offline' : ''} ${className}`} style={style}>
      <span className="person__avatar person__avatar--agent"><Sparkle /></span>
      <span className="person__text">
        <span className="person__name">{name}</span>
        <span className="person__role">{role}</span>
      </span>
      <Dot state={dotFor(state)} />
    </Tag>
  );
}

/* ---------- Advantage card ---------- */
export function Advantage({ icon: Icon, eyebrow, children }) {
  return (
    <article className="advantage glass">
      <div className="advantage__head">
        <Icon />
        <span className="advantage__eyebrow">{eyebrow}</span>
      </div>
      <p className="advantage__body">{children}</p>
    </article>
  );
}

/* ---------- Task checkbox + row ---------- */
export function Checkbox({ status, onToggle, label }) {
  const done = status === 'complete';
  return (
    <button type="button" role="checkbox" aria-checked={done} aria-label={label}
      className={`task__box ${done ? 'is-done' : ''} ${status === 'needs-human' ? 'is-human' : ''}`}
      onClick={e => { e.stopPropagation(); onToggle?.(); }}>
      {done && <Check />}
    </button>
  );
}

export function TaskRow({ task, selected, onSelect, onToggle }) {
  return (
    <div role="button" tabIndex={0} aria-pressed={selected}
      className={`task ${task.status === 'complete' ? 'is-done' : ''} ${task.status === 'needs-human' ? 'needs-human' : ''} ${selected ? 'is-selected' : ''}`}
      onClick={onSelect} onKeyDown={e => (e.key === 'Enter' || e.key === ' ') && onSelect()}>
      <Checkbox status={task.status} onToggle={onToggle} label={task.label} />
      <span className="task__label">{task.label}</span>
      <span className="task__who">{task.who}</span>
    </div>
  );
}

/* ---------- Progress bar ---------- */
export function Progress({ value, caption }) {
  return (
    <div>
      <div className="progress" role="progressbar" aria-valuenow={value} aria-valuemin="0" aria-valuemax="100">
        <div className="progress__fill" style={{ width: `${value}%` }} />
      </div>
      {caption && <div className="task__who" style={{ marginTop: 6 }}>{caption}</div>}
    </div>
  );
}

/* ---------- Activity notification ---------- */
export function Notification({ icon: Icon = CheckCircle, title, sub, active = false, selected = false, onClick, className = '', style }) {
  return (
    <button type="button" onClick={onClick} aria-pressed={selected}
      className={`notice glass ${active ? 'notice--active' : ''} ${selected ? 'is-selected' : ''} ${sub ? 'notice--rich' : ''} ${className}`} style={style}>
      <Icon />
      <span className="notice__text">
        <strong>{title}</strong>
        {sub && <span>{sub}</span>}
      </span>
      {active && <Dot />}
    </button>
  );
}

/* ---------- Input ---------- */
export function Field({ label, type = 'text', placeholder, autoComplete }) {
  const id = `field-${label.toLowerCase().replace(/\s+/g, '-')}`;
  return (
    <label className="field" htmlFor={id}>
      <span className="field__label">{label}</span>
      <input id={id} type={type} placeholder={placeholder} autoComplete={autoComplete} />
    </label>
  );
}
