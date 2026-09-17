import ScrollFilm from './components/ScrollFilm';
import Experience from './components/Experience';

const chapters = [
  {
    marker: 'Parallel work',
    title: 'Move at the same time.',
    body: 'People and coding agents keep their own momentum without losing the team’s direction.',
    position: 'left',
  },
  {
    marker: 'Shared context',
    title: 'Know what everyone knows.',
    body: 'Approved decisions, contracts, and intent travel with the work—not in a separate dashboard.',
    position: 'right',
  },
  {
    marker: 'Live verification',
    title: 'See the collision early.',
    body: 'Cocurrent checks the combined saved source while the team is still building.',
    position: 'left',
  },
  {
    marker: 'One direction',
    title: 'Arrive aligned.',
    body: 'Every result stays tied to the exact context and source that produced it.',
    position: 'center',
  },
];

export default function App() {
  return (
    <div className="site-shell">
      <Experience />
      <header className="site-header">
        <a className="wordmark" href="#top" aria-label="Cocurrent home">cocurrent</a>
        <a className="header-link" href="#contact">Talk to us</a>
      </header>

      <main>
        <section className="intro" id="top">
          <p className="intro__note">Coordination for people and coding agents</p>
          <h1>Parallel work.<br />One shared direction.</h1>
          <div className="intro__footer">
            <p>Cocurrent keeps context and verification moving with the work.</p>
            <a href="#story">Scroll to follow the flow</a>
          </div>
        </section>

        <ScrollFilm chapters={chapters} />

        <section className="closing" id="contact">
          <p className="closing__note">Built for work that cannot wait for the pull request.</p>
          <h2>Move fast.<br />Stay together.</h2>
          <a className="closing__link" href="mailto:hello@concurrent.work">
            Start a conversation <span aria-hidden="true">↗</span>
          </a>
          <footer>
            <span>cocurrent</span>
            <span>Shared context. Live verification.</span>
          </footer>
        </section>
      </main>
    </div>
  );
}
