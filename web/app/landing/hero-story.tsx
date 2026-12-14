'use client';

import Image from 'next/image';
import { useEffect, useRef, type MouseEvent } from 'react';
import { BlurText, MagneticButton } from '../pen';
import { EntryActions } from './entry-actions';
import { sampleEvents } from './sample-data';

const [warningEvent, pauseEvent] = sampleEvents;
const staticQuery = '(max-width: 700px), (max-height: 470px), (prefers-reduced-motion: reduce)';

function clamp(value: number) {
  return Math.min(1, Math.max(0, value));
}

export function HeroStory({ signupOpen }: { signupOpen: boolean }) {
  const storyRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const introRef = useRef<HTMLDivElement>(null);
  const lensRef = useRef<HTMLDivElement>(null);
  const photoRef = useRef<HTMLDivElement>(null);
  const sceneImageRef = useRef<HTMLDivElement>(null);
  const obstructedRef = useRef<HTMLDivElement>(null);
  const shadeRef = useRef<HTMLDivElement>(null);
  const captionRef = useRef<HTMLDivElement>(null);
  const warningRef = useRef<HTMLDivElement>(null);
  const pauseRef = useRef<HTMLDivElement>(null);
  const hintRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const story = storyRef.current;
    const stage = stageRef.current;
    const intro = introRef.current;
    const lens = lensRef.current;
    const photo = photoRef.current;
    const sceneImage = sceneImageRef.current;
    const obstructed = obstructedRef.current;
    const shade = shadeRef.current;
    const caption = captionRef.current;
    const warning = warningRef.current;
    const pause = pauseRef.current;
    const hint = hintRef.current;
    if (
      !story || !stage || !intro || !lens || !photo || !sceneImage
      || !obstructed || !shade || !caption || !warning || !pause || !hint
    ) return;

    const animatedNodes = [intro, lens, photo, sceneImage, obstructed, shade, caption, warning, pause, hint];
    const staticMode = window.matchMedia(staticQuery);
    let top = 0;
    let travel = 1;
    let shown = 0;
    let previousTime = 0;
    let frame = 0;
    let lastRadius: number | undefined;

    function draw(progress: number, staticView: boolean) {
      if (staticView) {
        for (const node of animatedNodes) node.removeAttribute('style');
        lastRadius = undefined;
        intro!.inert = false;
        story!.dataset.storyMode = 'static';
        story!.dataset.storyProgress = '0';
        return;
      }

      story!.dataset.storyMode = 'motion';
      story!.dataset.storyProgress = progress.toFixed(3);
      const reveal = clamp((progress - 0.10) / 0.47);
      const fade = clamp(progress / 0.27);
      intro!.style.opacity = String(1 - fade);
      intro!.style.transform = `translateY(${(-fade * 90).toFixed(2)}px)`;
      intro!.inert = fade === 1;
      hint!.style.opacity = String(1 - clamp(progress / 0.10));
      lens!.style.transform = `scale(${(1 + 0.19 * reveal).toFixed(4)})`;

      const radius = Math.max(0.006, reveal * reveal);
      if (radius !== lastRadius) {
        photo!.style.visibility = reveal > 0 ? 'visible' : 'hidden';
        photo!.style.transform = `translate(-50%, -50%) scale(${radius.toFixed(5)})`;
        sceneImage!.style.transform = `translate(-74%, -44%) scale(${(1 / radius).toFixed(5)})`;
        lastRadius = radius;
      }

      shade!.style.opacity = String(clamp((progress - 0.24) / 0.30));
      caption!.style.opacity = String(clamp((progress - 0.32) / 0.18));
      warning!.style.opacity = String(clamp((progress - 0.48) / 0.10) * (1 - clamp((progress - 0.73) / 0.05)));
      pause!.style.opacity = String(clamp((progress - 0.78) / 0.06));
      obstructed!.style.opacity = String(clamp((progress - 0.71) / 0.14));
    }

    function target() {
      return clamp((window.scrollY - top) / travel);
    }

    function measure() {
      top = story!.getBoundingClientRect().top + window.scrollY;
      travel = Math.max(1, story!.offsetHeight - stage!.offsetHeight);
      shown = target();
      draw(shown, staticMode.matches);
    }

    function tick(time: number) {
      frame = 0;
      const goal = target();
      const elapsed = Math.min(64, Math.max(0, time - previousTime));
      previousTime = time;
      shown += (goal - shown) * (1 - Math.exp(-elapsed / 78));
      if (Math.abs(goal - shown) < 0.00015) shown = goal;
      draw(shown, false);
      if (shown !== goal) frame = window.requestAnimationFrame(tick);
    }

    function schedule() {
      if (frame || staticMode.matches || shown === target()) return;
      previousTime = performance.now();
      frame = window.requestAnimationFrame(tick);
    }

    function reset() {
      window.cancelAnimationFrame(frame);
      frame = 0;
      measure();
    }

    const observer = new ResizeObserver(reset);
    observer.observe(story);
    window.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', reset);
    staticMode.addEventListener('change', reset);
    measure();

    return () => {
      observer.disconnect();
      window.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', reset);
      staticMode.removeEventListener('change', reset);
      window.cancelAnimationFrame(frame);
      intro.inert = false;
    };
  }, []);

  function scrollToLensReveal(event: MouseEvent<HTMLAnchorElement>) {
    const story = storyRef.current;
    const stage = stageRef.current;
    if (!story || !stage) return;
    const staticMode = window.matchMedia(staticQuery);
    if (staticMode.matches) return;
    event.preventDefault();
    const top = story.getBoundingClientRect().top + window.scrollY;
    const destination = top + 0.61 * Math.max(1, story.offsetHeight - stage.offsetHeight);
    window.scrollTo({ top: destination, behavior: 'smooth' });
  }

  return (
    <div className="landing-story" ref={storyRef} data-story-mode="static">
      <div className="landing-stage" ref={stageRef}>
        <div className="landing-lens-layer" ref={lensRef} data-story-lens="">
          <Image src="/landing/hero-lens.webp" alt="" width={595} height={530} preload unoptimized />
        </div>

        <div className="landing-intro" ref={introRef} data-story-intro="">
          <h1>
            <BlurText>See what</BlurText>
            <br />
            {' '}
            <BlurText>RAFIQ sees.</BlurText>
          </h1>
          <p className="landing-lede">
            On-device driver monitoring.<br />A private record of what happened.
          </p>
          <p id="landing-eligibility">
            For adults 18 and older using a supported desktop browser with a built-in camera.
            Set up and operate driver controls while stationary. Vehicle motion requires an approved supervised procedure.
          </p>
          <EntryActions open={signupOpen} />
          <MagneticButton href="#sample" className="landing-cta-secondary landing-see-works" onClick={scrollToLensReveal}>
            See how RAFIQ works <span aria-hidden="true">↓</span>
          </MagneticButton>
        </div>

        <div className="landing-scrollhint" ref={hintRef} aria-hidden="true">
          ↓ &nbsp; Scroll into the session
        </div>

        <div className="landing-iris-layer" aria-hidden="true">
          <div className="landing-photo" ref={photoRef} data-story-iris="">
            <div className="landing-scene-image" ref={sceneImageRef} />
          </div>
          <div className="landing-obstructed-overlay" ref={obstructedRef} data-story-obstructed="" />
          <div className="landing-shade" ref={shadeRef} />
          <div className="landing-scene-caption" ref={captionRef} data-story-caption="">
            <p className="landing-eyebrow">Sample session</p>
            <p className="landing-scene-caption-title">Parked vehicle</p>
          </div>
          <div className="landing-status landing-status-warning" ref={warningRef} data-story-warning="">
            <strong>{warningEvent.title}</strong>
            <span>Sustained eye closure · {warningEvent.durationSeconds} s</span>
          </div>
          <div className="landing-status landing-status-pause" ref={pauseRef} data-story-pause="">
            <strong>Ⅱ &nbsp; {pauseEvent.title}</strong>
            <span>{pauseEvent.reason}.</span>
          </div>
        </div>
      </div>
    </div>
  );
}
