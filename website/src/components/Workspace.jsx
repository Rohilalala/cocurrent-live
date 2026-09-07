import { useMemo, useState } from 'react';
import { Human, Agent, TaskRow, Progress, Dot, Notification } from './ui';
import { Close, Lock, Users, Layers, CheckCircle, Sparkle } from './Icons';

/* ------------------------------------------------------------------
   The Concurrent workspace — used in full on the Workspace page and in
   compact form as the product preview on Home. Everything is clickable:
   participants, agents, tasks, checkboxes, shared context, notifications, Live.
------------------------------------------------------------------- */

const PARTICIPANTS = [
  { id: 'maya', kind: 'human', initial: 'M', name: 'Maya', role: 'editing the launch brief', state: 'active',
    detail: { title: 'Maya · editing the launch brief', lines: ['In Launch brief · v4 — section "Positioning"', 'Last edit 3 minutes ago', "Her Claude is drafting release notes alongside her"] } },
  { id: 'maya-claude', kind: 'agent', name: "Maya's Claude", role: 'drafting release notes', state: 'active',
    detail: { title: "Maya's Claude · drafting release notes", lines: ['Context: Launch brief · v4, Pricing decisions (3)', 'Scope: can draft, cannot publish', 'Next: hand the draft to Maya for a read'] } },
  { id: 'sarah', kind: 'human', initial: 'S', name: 'Sarah', role: 'offline · agent speaking for Sarah', state: 'offline',
    detail: { title: 'Sarah · offline since 22:10', lines: ["Sarah's agent is answering with her scoped context", 'Pending: one decision waits for Sarah herself', 'Everything she missed is in the decision log'] } },
  { id: 'codex', kind: 'agent', name: 'Codex', role: 'waiting on a decision', state: 'waiting',
    detail: { title: 'Codex · waiting on a decision', lines: ['Finished: Release checklist (2 minutes ago)', 'Blocked on: Decision — pricing page copy', 'Will resume implementation once a human decides'] } },
  { id: 'opencode', kind: 'agent', name: 'OpenCode', role: 'idle', state: 'idle',
    detail: { title: 'OpenCode · idle', lines: ['Queued: Implementation notes', 'Waiting for Codex to unblock the pricing decision', 'Context synced · ready to start'] } },
];

const TASKS = [
  { id: 'checklist', label: 'Release checklist', who: 'Codex', status: 'complete', info: 'Completed by Codex 2 minutes ago. All 14 items checked; context attached to the launch brief.' },
  { id: 'design', label: 'Design context synced', who: 'Maya', status: 'complete', info: 'Maya synced the design tokens and the latest Figma frames into shared context.' },
  { id: 'impl', label: 'Implementation notes', who: 'OpenCode', status: 'incomplete', info: 'Queued for OpenCode. Starts automatically once the pricing decision lands.' },
  { id: 'pricing', label: 'Decision: pricing page copy', who: 'needs a human', status: 'needs-human', info: 'Needs a human. Sarah owns pricing; her agent has prepared two options to approve or edit.' },
];

const CONTEXT = [
  { id: 'brief', label: 'Launch brief · v4', info: 'The single source of truth for the Q4 release — goals, positioning, timeline. Read by every agent before it acts.' },
  { id: 'pricing', label: 'Pricing decisions (3)', info: 'Three decisions logged with who decided, why, and what changed. One still open.' },
  { id: 'checklist', label: 'Release checklist', info: '14 of 14 items done. Owned by Codex; verified against the brief.' },
  { id: 'tokens', label: 'Design tokens', info: 'Colour, type and spacing tokens synced from design so implementation matches.' },
];

const NOTIFICATIONS = [
  { id: 'n-checklist', title: 'Codex finished the release checklist · 2m', target: { type: 'task', id: 'checklist' }, active: true },
  { id: 'n-call', title: "Sarah's agent needs a call", sub: 'Pricing page copy — approve or edit', target: { type: 'task', id: 'pricing' }, active: true, icon: Users },
  { id: 'n-design', title: 'Design context synced', target: { type: 'context', id: 'tokens' }, icon: Lock },
];

const ACTIVITY = [
  ['2m', 'Codex finished the release checklist'],
  ['3m', 'Maya edited Launch brief · v4'],
  ['5m', "Sarah's agent asked for a decision on pricing copy"],
  ['9m', 'Design context synced by Maya'],
  ['14m', "Maya's Claude started drafting release notes"],
];

export default function Workspace({ compact = false }) {
  const [tasks, setTasks] = useState(TASKS);
  const [sel, setSel] = useState(null); // { type, id }
  const select = (type, id) => setSel(s => (s && s.type === type && s.id === id ? null : { type, id }));
  const is = (type, id) => sel?.type === type && sel?.id === id;

  const toggleTask = id => setTasks(ts => ts.map(t => t.id === id
    ? { ...t, status: t.status === 'complete' ? 'incomplete' : t.status === 'needs-human' ? 'needs-human' : 'complete' }
    : t));

  const done = 3 + tasks.filter(t => t.status === 'complete').length;
  const pct = Math.floor((done / 8) * 100);

  const detail = useMemo(() => {
    if (!sel) return null;
    if (sel.type === 'participant') { const p = PARTICIPANTS.find(x => x.id === sel.id); return { icon: p.kind === 'agent' ? Sparkle : Users, ...p.detail }; }
    if (sel.type === 'task') { const t = tasks.find(x => x.id === sel.id); return { icon: CheckCircle, title: t.status === 'needs-human' ? 'Needs human' : t.label, lines: [t.info, `Owner: ${t.who}`] }; }
    if (sel.type === 'context') { const c = CONTEXT.find(x => x.id === sel.id); return { icon: Layers, title: c.label, lines: [c.info] }; }
    if (sel.type === 'context-all') return { icon: Layers, title: 'Shared context · synced 2m ago', lines: CONTEXT.map(c => `${c.label} — ${c.info}`) };
    if (sel.type === 'live') return { icon: Dot, title: 'Live · current workspace activity', lines: ACTIVITY.map(([t, l]) => `${t} · ${l}`) };
    return null;
  }, [sel, tasks]);

  const openNotification = n => setSel({ type: n.target.type, id: n.target.id });

  return (
    <div className={`workspace-wrap ${compact ? 'is-compact' : ''}`}>
      <Notification className="notice--float notice--top" title={NOTIFICATIONS[0].title} active selected={is('task', 'checklist')} onClick={() => openNotification(NOTIFICATIONS[0])} />

      <div className="workspace glass">
        <div className="workspace__head">
          <div>
            <div className="workspace__title">Launch — Q4 release</div>
            <div className="workspace__meta">3 people · 4 agents · shared context synced</div>
          </div>
          <button type="button" className={`workspace__live ${is('live') ? 'is-selected' : ''}`} onClick={() => select('live')} aria-pressed={is('live')}>
            <Dot /> Live
          </button>
        </div>

        <div className="workspace__cols">
          <div className="workspace__col">
            <span className="caps">Participants</span>
            {PARTICIPANTS.map(p => p.kind === 'human'
              ? <Human key={p.id} initial={p.initial} name={p.name} role={p.role} state={p.state} selected={is('participant', p.id)} onClick={() => select('participant', p.id)} />
              : <Agent key={p.id} name={p.name} role={p.role} state={p.state} selected={is('participant', p.id)} onClick={() => select('participant', p.id)} />)}
          </div>

          <div className="workspace__col">
            <div className="widget">
              <div className="widget__head"><span>Tasks</span><span>{done} of 8 done</span></div>
              {tasks.map(t => (
                <TaskRow key={t.id} task={t} selected={is('task', t.id)} onSelect={() => select('task', t.id)} onToggle={() => toggleTask(t.id)} />
              ))}
              <Progress value={pct} caption={`${pct}% · on track for Thursday`} />
            </div>

            <div className={`widget ${is('context-all') ? 'is-selected' : ''}`}>
              <button type="button" className="widget__head widget__head--btn" onClick={() => select('context-all')} aria-expanded={is('context-all')}>
                <span>Shared context</span><span>synced 2m ago</span>
              </button>
              {CONTEXT.map(c => (
                <button key={c.id} type="button" className={`ctx-item ${is('context', c.id) ? 'is-selected' : ''}`} onClick={() => select('context', c.id)} aria-pressed={is('context', c.id)}>
                  {c.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        {detail && (
          <div className="ws-detail" role="region" aria-live="polite">
            <span className="ws-detail__icon">{detail.icon === Dot ? <Dot /> : <detail.icon />}</span>
            <div className="ws-detail__body">
              <strong>{detail.title}</strong>
              <ul>{detail.lines.map((l, i) => <li key={i}>{l}</li>)}</ul>
            </div>
            <button type="button" className="close close--small" aria-label="Close details" onClick={() => setSel(null)}><Close /></button>
          </div>
        )}
      </div>

      <Notification className="notice--float notice--left" icon={Users} title={NOTIFICATIONS[1].title} sub={NOTIFICATIONS[1].sub} active selected={is('task', 'pricing')} onClick={() => openNotification(NOTIFICATIONS[1])} />
      <Notification className="notice--float notice--right" icon={Lock} title={NOTIFICATIONS[2].title} selected={is('context', 'tokens')} onClick={() => openNotification(NOTIFICATIONS[2])} />
    </div>
  );
}
