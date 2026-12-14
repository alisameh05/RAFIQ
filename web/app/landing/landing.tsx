import Image from 'next/image';
import { BlurText, RafiqLogo, SpotlightCard } from '../pen';
import { EntryActions } from './entry-actions';
import type { LandingFilmAssets } from './film-config';
import { HeroStory } from './hero-story';
import { LandingFilm } from './landing-film';
import { sampleEvents } from './sample-data';
import { SampleEvidence } from './sample-evidence';
import './landing.css';

export function Landing({ signupOpen, film }: { signupOpen: boolean; film?: LandingFilmAssets }) {
  const [warning, pause] = sampleEvents;

  return (
    <div className="landing rafiq-theme" id="top">
      <a className="landing-skip" href="#sample">Skip to sample session</a>
      <header className="landing-header">
        <div className="landing-shell landing-nav">
          <span className="landing-brand">
            <RafiqLogo variant="animated" />
          </span>
          <nav aria-label="Landing">
            <a href="#sample">How it works</a>
            <a href="#agent">RAFIQ Agent</a>
          </nav>
        </div>
        <HeroStory signupOpen={signupOpen} />
      </header>

      <main className="landing-main">
        <section className="landing-shell landing-sample" id="sample" aria-labelledby="sample-title" tabIndex={-1}>
          <p className="landing-label">Sample session · Synthetic data</p>
          <h2 id="sample-title">Parked vehicle</h2>
          <figure className="landing-scene">
            <Image
              className="landing-scene-photo"
              src="/landing/generated.png"
              alt="Staged driver with eyes closed in a parked vehicle"
              width={1584}
              height={672}
              loading="eager"
              unoptimized
            />
            <figcaption>
              <span className="landing-symbol" aria-hidden="true">!</span>
              <span><strong>{warning.title}</strong><br />Sustained eye closure · {warning.durationSeconds} s</span>
            </figcaption>
            <div className="landing-scene-obstructed" aria-hidden="true">
              <Image src="/landing/camera-obstructed.webp" alt="" width={1000} height={424} unoptimized />
              <div className="landing-scene-note">
                <span className="landing-symbol">Ⅱ</span>
                <span><strong>{pause.title}</strong><br />{pause.reason}.</span>
              </div>
            </div>
          </figure>
          <ul className="landing-facts">
            <li>
              <SpotlightCard>
                <div className="landing-fact-body">
                  <span className="landing-symbol" aria-hidden="true">!</span>
                  <div>
                    <h3>Warning</h3>
                    <p>Eyes closed for {warning.durationSeconds} seconds at {warning.time}.</p>
                  </div>
                </div>
              </SpotlightCard>
            </li>
            <li>
              <SpotlightCard>
                <div className="landing-fact-body">
                  <span className="landing-symbol" aria-hidden="true">Ⅱ</span>
                  <div>
                    <h3>{pause.title}</h3>
                    <p>{pause.reason} at {pause.time}.</p>
                  </div>
                </div>
              </SpotlightCard>
            </li>
            <li>
              <SpotlightCard>
                <div className="landing-fact-body">
                  <span className="landing-symbol" aria-hidden="true">≡</span>
                  <div>
                    <h3>Private review</h3>
                    <a href="#session-review">Inspect the sample timeline</a>
                  </div>
                </div>
              </SpotlightCard>
            </li>
          </ul>
        </section>

        <SampleEvidence />
        {film && <LandingFilm assets={film} />}

        <section className="landing-shell landing-ending" aria-labelledby="launch-title">
          <h2 id="launch-title">
            <BlurText>Your drive.</BlurText>
            <br />
            {' '}
            <BlurText>Your story.</BlurText>
          </h2>
          <p>Review the moments that mattered, privately.</p>
          <EntryActions open={signupOpen} ending />
        </section>
      </main>

      <footer className="landing-shell landing-footer">
        <p>
          Artwork adapted from{' '}
          <a href="https://sketchfab.com/3d-models/miibot-3d-model-7606b66321934033a5dcfecf0f7925e5">Miibot by itsmejhade</a>
          {' · '}
          <a href="https://creativecommons.org/licenses/by/4.0/">CC BY 4.0</a>
          {' · RAFIQ materials and mark'}
        </p>
        <a href="#top">Back to the lens <span aria-hidden="true">↑</span></a>
      </footer>
    </div>
  );
}
