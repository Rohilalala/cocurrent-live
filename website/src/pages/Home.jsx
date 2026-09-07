import GridDistortion from '../components/GridDistortion/GridDistortion';
import RotatingText from '../components/RotatingText/RotatingText';
import { Button, Dot } from '../components/ui';

/* "direction" around the world — the hero's last word rotates through these on a loop.
   English leads: it is the site's language, so it is what the headline reads on load. */
const DIRECTIONS = [
  'direction.',  // English
  'दिशा.',        // Hindi
  'כיוון.',        // Hebrew
  'سمت.',         // Urdu
  'दिक्.',         // Sanskrit
  '方向.',        // Japanese
  'দিক.',         // Bengali
  'ਦਿਸ਼ਾ.',        // Punjabi
];

/**
 * HOME · "Independent work. One shared direction."
 * The supplied black-and-white hallway is the Page 1 environment and the imageSrc of the
 * React Bits GridDistortion canvas, which covers the ENTIRE viewport: the whole corridor
 * bends organically with the pointer. Always mounted, full size, its own rAF loop.
 */
export default function Home({ onOpenAuth, goTo }) {
  return (
    <section className="page" id="home">
      <div className="page__bg home__bg" aria-hidden="true">
        <GridDistortion
          imageSrc="/img/hallway.jpg"
          grid={10}
          mouse={0.1}
          strength={0.15}
          relaxation={0.9}
          className="custom-class"
        />
      </div>
      <div className="page__overlay page__overlay--home" />

      <div className="page__content home__content">
        <div className="home__hero">
          <span className="eyebrow"><Dot /> Multiplayer AI workspace</span>
          <h1 className="display display--hero">
            Independent<br />work.<br />One shared<br />
            <span className="accent">
              <RotatingText
                texts={DIRECTIONS}
                mainClassName="hero-roll"
                staggerFrom="last"
                animatePresenceMode="popLayout"
                initial={{ y: '100%' }}
                animate={{ y: 0 }}
                exit={{ y: '-120%' }}
                staggerDuration={0.025}
                transition={{ type: 'spring', damping: 30, stiffness: 400 }}
                rotationInterval={2000}
                splitBy="characters"
                auto
                loop
              />
            </span>
          </h1>
          <p className="lede">
            People and AI agents work in parallel. A shared context keeps everyone — human or agent — aligned on where the work is going.
          </p>
          <div>
            <div className="cta-row">
              <Button onClick={() => onOpenAuth('signup')}>Get started</Button>
              <Button variant="secondary" onClick={() => goTo('connection')}>See how it works</Button>
            </div>
            <p className="cta-note">Free for teams up to 5 · No credit card</p>
          </div>
        </div>
      </div>
    </section>
  );
}
