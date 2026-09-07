import ScrambledText from '../components/ScrambledText/ScrambledText';
import RollingWord from '../components/RollingWord';
import { Button } from '../components/ui';
import { LinkedIn, Mail } from '../components/Icons';

const WORDS = ['together.', 'aligned.', 'connected.', 'in sync.', 'parallel.', 'collectively.'];

/**
 * CONTACT · "Let's build together." The calm, cinematic ending.
 * The last line of the statement rolls vertically through collaboration synonyms;
 * the invitation copy uses React Bits ScrambledText (pointer-reactive).
 */
export default function Contact({ lite, setLite }) {
  return (
    <section className="page" id="contact">
      <div className="page__bg"><img src="/img/contact.jpg" alt="" loading="lazy" /></div>
      <div className="page__overlay" />

      <div className="page__content" style={{ paddingBottom: 120 }}>
        <div className="contact__grid">
          <h2 className="contact__statement">
            Let's<br />build<br />
            <RollingWord words={WORDS} className="accent contact__roll" />
          </h2>
          <div className="contact__content">
            <ScrambledText className="contact__scramble" radius={100} duration={1.2} speed={0.5} scrambleChars=".:">
              Have a project, idea, or question? We'd love to hear from you.
            </ScrambledText>
            <a className="contact__cta" href="mailto:hello@concurrent.work"><Button>Contact us</Button></a>
            <a className="contact__mail" href="mailto:hello@concurrent.work">hello@concurrent.work</a>
          </div>
        </div>
      </div>

      <footer className="footer">
        <div className="footer__links">
          <a href="https://www.linkedin.com" target="_blank" rel="noreferrer"><LinkedIn /> LinkedIn</a>
          <a href="mailto:hello@concurrent.work"><Mail /> Email</a>
          {setLite && (
            <button type="button" className="footer__lite" onClick={() => setLite(!lite)} aria-pressed={lite}>
              {lite ? 'Effects: reduced' : 'Effects: full'}
            </button>
          )}
        </div>
        <span className="footer__copy">© 2026 Concurrent</span>
      </footer>
    </section>
  );
}
