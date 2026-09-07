// Stroked 24px icon set. Colour comes from `currentColor`.
const base = { width: 20, height: 20, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' };

export const Sun = props => (
  <svg {...base} {...props}><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41" /></svg>
);
export const Moon = props => (
  <svg {...base} {...props}><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" /></svg>
);
export const Close = props => <svg {...base} {...props}><path d="M18 6 6 18M6 6l12 12" /></svg>;
export const ArrowRight = props => <svg {...base} {...props}><path d="M5 12h14M13 6l6 6-6 6" /></svg>;
export const Check = props => <svg {...base} {...props}><path d="M20 6 9 17l-5-5" /></svg>;
export const CheckCircle = props => <svg {...base} {...props}><circle cx="12" cy="12" r="9" /><path d="m8.5 12 2.5 2.5 4.5-5" /></svg>;
export const Lock = props => <svg {...base} {...props}><rect x="4" y="11" width="16" height="10" rx="2" /><path d="M8 11V7a4 4 0 0 1 8 0v4" /></svg>;
export const LogOut = props => <svg {...base} {...props}><path d="M10 4H5v16h5M14 8l4 4-4 4M8 12h10" /></svg>;
export const Clock = props => <svg {...base} {...props}><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></svg>;
export const Sunrise = props => <svg {...base} {...props}><path d="M3 18h18M5 14a7 7 0 0 1 14 0M12 3v3M4.2 8.2l2 2M19.8 8.2l-2 2" /></svg>;
export const Sparkle = props => <svg {...base} {...props}><path d="M12 3v4M12 17v4M3 12h4M17 12h4M6.3 6.3l2.8 2.8M14.9 14.9l2.8 2.8M6.3 17.7l2.8-2.8M14.9 9.1l2.8-2.8" /></svg>;
export const Layers = props => <svg {...base} {...props}><path d="m12 3 9 5-9 5-9-5 9-5zM3 13l9 5 9-5M3 17l9 5 9-5" /></svg>;
export const Mail = props => <svg {...base} {...props}><rect x="3" y="5" width="18" height="14" rx="2" /><path d="m3 7 9 6 9-6" /></svg>;
export const Menu = props => <svg {...base} {...props}><path d="M4 7h16M4 12h16M4 17h16" /></svg>;
export const LinkedIn = props => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" {...props}><path d="M6.5 8.5h-3V20h3V8.5zM5 4a1.8 1.8 0 1 1 0 3.6A1.8 1.8 0 0 1 5 4zm4.5 4.5h2.9v1.6c.4-.8 1.5-1.9 3.4-1.9 3.6 0 4.2 2.3 4.2 5.4V20h-3v-5.6c0-1.4 0-3.1-1.9-3.1s-2.2 1.5-2.2 3V20h-3V8.5z" /></svg>
);
export const Users = props => <svg {...base} {...props}><circle cx="9" cy="8" r="3.5" /><path d="M2.5 20a6.5 6.5 0 0 1 13 0M16 5a3.5 3.5 0 0 1 0 7M21.5 20a6.5 6.5 0 0 0-4.5-6.2" /></svg>;
