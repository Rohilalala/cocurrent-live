import Workspace from '../components/Workspace';

/**
 * WORKSPACE · the actual Concurrent product. Everything inside is interactive.
 */
export default function WorkspacePage() {
  return (
    <section className="page" id="workspace">
      <div className="page__bg"><img src="/img/workspace.jpg" alt="" loading="lazy" /></div>
      <div className="page__overlay" />

      <div className="page__content workspace-page">
        <div className="workspace-page__intro">
          <h2 className="display display--card">Where the work <span className="accent">happens.</span></h2>
          <p className="lede">One room for people and agents. Click anything — participants, tasks, context, notifications — to see how Concurrent keeps everyone aligned.</p>
        </div>
        <Workspace />
      </div>
    </section>
  );
}
