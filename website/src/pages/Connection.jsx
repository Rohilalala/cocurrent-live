import { useState } from 'react';
import DecryptedText from '../components/DecryptedText/DecryptedText';
import { Human, Agent, Pill } from '../components/ui';
import { Layers, Lock, Sparkle, Users, Close } from '../components/Icons';

/* Stage coordinates on a 1440×620 grid, converted to percentages so paths and nodes align. */
const W = 1440, H = 620;
const pct = (x, y) => ({ left: `${(x / W) * 100}%`, top: `${(y / H) * 100}%` });
const CX = 720, CY = 330;

const NODES = {
  codex: { kind: 'agent', name: 'Codex / ChatGPT', role: 'given the release checklist', state: 'waiting', pos: [1160, 60],
    context: { title: 'Codex · current context', lines: ['Received: Release checklist from Maya\'s agent', 'Reads: Launch brief · v4 (scoped)', 'Now: waiting on the pricing decision'] } },
  claude: { kind: 'agent', name: "Sarah's Claude", role: 'briefed, not asked', state: 'active', pos: [1220, 330],
    context: { title: "Sarah's Claude · current context", lines: ['Briefed from shared context — nobody re-explained', 'Scope: what Sarah can do, nothing more', 'Now: answering #launch on Sarah\'s behalf'] } },
  opencode: { kind: 'agent', name: 'OpenCode', role: 'implementation notes queued', state: 'idle', pos: [1140, 560],
    context: { title: 'OpenCode · current context', lines: ['Queued: Implementation notes', 'Waits for: Codex to finish', 'Context synced · ready'] } },
  sarah: { kind: 'human', initial: 'S', name: 'Sarah', role: 'reviewing #launch', state: 'active', pos: [330, 345],
    context: { title: 'Sarah · active work', lines: ['Reviewing #launch — 8 threads', 'Owns the pricing decision', 'Her Claude drafts, she decides'] } },
  maya: { kind: 'human', initial: 'M', name: "Maya's agent", role: 'speaks for Maya · offline', state: 'offline', pos: [260, 540],
    context: { title: "Maya's agent · active work", lines: ['Pulled the launch context for the night shift', 'Handed the release checklist to Codex', 'Will brief Maya in the morning'] } },
};

const PATHS = {
  codex: `M ${CX + 60} ${CY - 95} C ${CX + 120} ${CY - 240}, ${CX + 200} ${CY - 260}, 1060 60`,
  claude: `M ${CX + 108} ${CY} C ${CX + 200} ${CY - 30}, ${CX + 260} ${CY - 10}, 1120 330`,
  opencode: `M ${CX + 70} ${CY + 90} C ${CX + 120} ${CY + 200}, ${CX + 200} ${CY + 220}, 1040 560`,
  sarah: `M 470 345 C 540 320, 580 310, ${CX - 108} ${CY - 10}`,
  maya: `M 400 540 C 520 520, 600 480, ${CX - 70} ${CY + 90}`,
};

const PILLS = [
  { id: 'brief', label: 'Shared launch brief', pos: [CX, CY - 170], active: true, route: 'Shared context → every agent' },
  { id: 'checklist', label: 'Release checklist', pos: [930, 130], route: "Maya's agent → Codex", icon: Lock },
  { id: 'impl', label: 'Implementation notes', pos: [980, 450], route: 'Codex → OpenCode' },
  { id: 'design', label: 'Design context synced', pos: [1250, 470], route: "Maya → Sarah's Claude" },
  { id: 'research', label: 'Research handed off', pos: [330, 420], route: "Sarah → Maya's agent" },
  { id: 'caught', label: 'Everyone caught up', pos: [520, 540], active: true, route: 'Shared context → Sarah, Maya' },
];

const SHARED = ['Launch brief · v4', 'Pricing decisions (3)', 'Release checklist', 'Design tokens', '#launch · 8 threads'];
/* Heading scramble: decrypts once when the card scrolls into view, then re-glitches on
   hover and on click/tap. */
const DT = {
  characters: 'concurrent·+×',  // lowercase: matches the heading's glyph widths, so the fixed-width cells barely overlap
  parentClassName: 'dt',
  encryptedClassName: 'dt__enc',
  className: 'dt__rev',
  animateOn: 'inViewHover',
  sequential: true,
  revealDirection: 'center',
  speed: 45,
};

/**
 * CONNECTION · "Multiple agents. One shared context."
 * The heading decrypts itself when the card comes into view, and re-scrambles on hover
 * or click.
 */
export default function Connection() {
  const [active, setActive] = useState('claude');
  const [pill, setPill] = useState(null);
  const [showShared, setShowShared] = useState(false);
  const toggle = id => setActive(a => (a === id ? null : id));
  const node = active ? NODES[active] : null;
  const pillInfo = PILLS.find(p => p.id === pill);

  return (
    <section className="page" id="connection">
      <div className="page__bg"><img src="/img/connection.jpg" alt="" loading="lazy" /></div>
      <div className="page__overlay" />

      <div className="page__content">
        <div className="context__card glass">
          <h2 className="display display--card">
            <DecryptedText text="Multiple agents." {...DT} />
            <br />
            <span className="dt-line">
              <DecryptedText text="One " {...DT} />
              <span className="accent"><DecryptedText text="shared context." {...DT} /></span>
            </span>
          </h2>
          <p className="lede">
            Maya's agent pulls the launch context, hands Codex the release checklist, and briefs Sarah's Claude — each with a scoped slice of what its human can do. Nobody re-explained anything.
          </p>
        </div>

        <div className="stage">
          <svg className="stage__paths" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true">
            {Object.entries(PATHS).map(([id, d]) => <path key={id} d={d} className={active === id ? 'is-active' : ''} />)}
            {active && <circle className="stage__signal" r="4"><animateMotion dur="3s" repeatCount="indefinite" path={PATHS[active]} /></circle>}
          </svg>

          <button type="button" className={`node anchor ${showShared ? 'is-open' : ''}`} style={pct(CX, CY)} onClick={() => setShowShared(s => !s)} aria-expanded={showShared}>
            <span className="anchor__outer" />
            <span className="anchor__ring" />
            <span className="anchor__core"><Layers />SHARED<br />CONTEXT</span>
            <span className="anchor__meta">Launch brief · 8 threads · synced</span>
          </button>

          {Object.entries(NODES).map(([id, n]) => n.kind === 'agent'
            ? <Agent key={id} className="node" style={pct(...n.pos)} name={n.name} role={n.role} state={n.state} selected={active === id} onClick={() => toggle(id)} />
            : <Human key={id} className="node" style={pct(...n.pos)} initial={n.initial} name={n.name} role={n.role} state={n.state} selected={active === id} onClick={() => toggle(id)} />)}

          {PILLS.map(p => (
            <Pill key={p.id} icon={p.icon} active={p.active || pill === p.id} className={`node ${p.active ? 'float' : ''}`} style={pct(...p.pos)} onClick={() => setPill(x => (x === p.id ? null : p.id))} title={p.route}>
              {p.label}
            </Pill>
          ))}

          {(node || pillInfo || showShared) && (
            <div className="readout glass">
              <span className="readout__icon">{showShared ? <Layers /> : node ? (node.kind === 'agent' ? <Sparkle /> : <Users />) : <Lock />}</span>
              <div className="readout__body">
                {showShared ? (<><strong>Shared context</strong><ul>{SHARED.map(s => <li key={s}>{s}</li>)}</ul></>)
                  : node ? (<><strong>{node.context.title}</strong><ul>{node.context.lines.map(l => <li key={l}>{l}</li>)}</ul></>)
                  : (<><strong>{pillInfo.label}</strong><ul><li>{pillInfo.route}</li></ul></>)}
              </div>
              <button type="button" className="close close--small" aria-label="Close" onClick={() => { setShowShared(false); setPill(null); setActive(null); }}><Close /></button>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
