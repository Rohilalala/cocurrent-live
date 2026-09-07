import WarpText from '../components/WarpText/WarpText';
import { Advantage } from '../components/ui';
import { LogOut, Clock, Sunrise } from '../components/Icons';

/**
 * CONTINUOUS WORK · "Your company stops. The work doesn't."
 * Hero typography is React Bits WarpText (pauses itself off-screen / when the tab is hidden).
 * Cream in dark mode, Deep Black in light mode. Three explanatory sections, no CTA strip.
 */
export default function Advantages({ theme }) {
  return (
    <section className="page" id="advantages">
      <div className="page__bg"><img src="/img/advantages.jpg" alt="" loading="lazy" /></div>
      <div className="page__overlay" />

      <div className="page__content">
        <div className="work__top">
          <span className="eyebrow">While half the team sleeps</span>
          <div className="work__warp">
            <WarpText
              key={theme}
              text={"Your company stops.\nThe work doesn't."}
              color={theme === 'light' ? '#0B0D0C' : '#F2EFE8'}
              warpStrength={0.08}
              warpScale={1.7}
              speed={0.55}
              pointerInfluence={0.42}
              pointerStrength={0.38}
              refraction={0.018}
              ripple
              fontSize="clamp(3rem, 10vw, 9rem)"
              fontWeight={800}
              fontFamily="Inter, system-ui, sans-serif"
              style={{ height: '320px' }}
            />
          </div>
          <p className="lede work__lede">
            Your agents keep the project moving overnight — with your context, your calls, and a decision log you can trust in the morning.
          </p>
        </div>

        <div className="work__divider" />

        <div className="work__cards">
          <Advantage icon={LogOut} eyebrow="You log off">
            You leave a sentence behind. Your agent already knows the project, your calls, and how you'd decide it.
          </Advantage>
          <Advantage icon={Clock} eyebrow="The night shift runs">
            Your agents continue the work, collaborate with other agents, and ask for help when a decision needs a human.
          </Advantage>
          <Advantage icon={Sunrise} eyebrow="You wake up to done">
            Open completed work, the decision log, and the context behind every action — not a backlog of unanswered messages.
          </Advantage>
        </div>
      </div>
    </section>
  );
}
