'use client';

import gsap from 'gsap';
import { ScrollTrigger } from 'gsap/ScrollTrigger';
import Image from 'next/image';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AnimatedDialog } from '../pen';
import { AGENT_MOTION_QUERY, AGENT_STATIC_QUERY, Miibot } from './miibot';
import { sampleEvents, sampleTrends } from './sample-data';

const [warning, pause] = sampleEvents;
const [first, second, current] = sampleTrends;
const agentChapters = [
  { id: 'session-review', label: 'Session', stop: 0.17 },
  { id: 'sample-trends', label: 'Trends', stop: 0.55 },
  { id: 'sample-report', label: 'Report', stop: 0.92 },
] as const;

function ease(value: number) {
  const clamped = Math.max(0, Math.min(1, value));
  return clamped * clamped * (3 - 2 * clamped);
}

function eventDescription(event: (typeof sampleEvents)[number]) {
  return event.name === 'Warning' ? `Eyes closed for ${event.durationSeconds} seconds.` : event.reason + '.';
}

function ReportFindings() {
  return (
    <>
      <p>Select a finding to inspect its source.</p>
      <details>
        <summary>One warning and one monitoring pause</summary>
        <p>Parked session, {warning.time} — sustained eye closure for {warning.durationSeconds} s.
          At {pause.time} an obstructed camera view paused monitoring.</p>
      </details>
      <details>
        <summary>Two of three sessions included a warning</summary>
        <p>Eye-closure warning counts were {first.count} in session 1, {second.count} in session 2, and {current.count} in the parked session.</p>
      </details>
      <p>These illustrative counts describe the sample sessions. They do not establish driving risk.</p>
    </>
  );
}

export function SampleEvidence() {
  const [event, setEvent] = useState<(typeof sampleEvents)[number]>(warning);
  const [trend, setTrend] = useState<(typeof sampleTrends)[number]>(current);
  const [activeChapter, setActiveChapter] = useState(0);
  const storyRef = useRef<HTMLElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const progressRef = useRef<HTMLDivElement>(null);
  const panelRefs = useRef<(HTMLElement | null)[]>([null, null, null]);
  const poseRef = useRef<((angle: number) => void) | null>(null);
  const angleRef = useRef<number>(-0.22);
  const paintRef = useRef<((progress: number, staticView: boolean) => void) | null>(null);

  useEffect(() => {
    const story = storyRef.current;
    const progressBar = progressRef.current;
    if (!story || !progressBar) return;

    gsap.registerPlugin(ScrollTrigger);
    let lastActive = -1;

    function paint(progress: number, staticView: boolean) {
      const active = progress < 0.38 ? 0 : progress < 0.71 ? 1 : 2;
      const angle = 1.05 * ease(progress / 0.22)
        + 2.7 * ease((progress - 0.25) / 0.30)
        + (2 * Math.PI - 3.75) * ease((progress - 0.58) / 0.32);
      const nextAngle = staticView ? -0.22 : -angle;
      angleRef.current = nextAngle;
      poseRef.current?.(nextAngle);

      story!.dataset.agentMode = staticView ? 'static' : 'motion';
      story!.dataset.agentProgress = progress.toFixed(3);
      story!.dataset.agentChapter = String(active);
      progressBar!.style.transform = `scaleX(${progress.toFixed(4)})`;

      const distance = Math.min(Math.abs(progress - 0.38), Math.abs(progress - 0.71));
      const reveal = ease(Math.min(distance / 0.054, (progress + 0.018) / 0.085));

      panelRefs.current.forEach((panel, index) => {
        if (!panel) return;
        if (staticView) {
          panel.removeAttribute('style');
          panel.dataset.chapterState = 'active';
          return;
        }
        const isCurrent = index === active;
        panel.dataset.chapterState = isCurrent ? 'active' : 'inactive';
        panel.style.opacity = isCurrent ? String(reveal) : '0';
        panel.style.transform = isCurrent ? `translateY(${((1 - reveal) * 14).toFixed(2)}px)` : 'translateY(14px)';
      });

      if (active !== lastActive) {
        lastActive = active;
        setActiveChapter(active);
      }
    }
    paintRef.current = paint;

    const media = gsap.matchMedia();
    media.add(AGENT_MOTION_QUERY, () => {
      const playhead = { progress: 0 };
      paint(0, false);
      gsap.to(playhead, {
        progress: 1,
        ease: 'none',
        onUpdate: () => paint(playhead.progress, false),
        scrollTrigger: {
          trigger: story,
          start: 'top top',
          end: 'bottom bottom',
          scrub: 0.25,
          invalidateOnRefresh: true,
        },
      });
    });

    media.add(AGENT_STATIC_QUERY, () => {
      paint(0, true);
    });

    return () => {
      paintRef.current = null;
      media.revert();
    };
  }, []);

  const scrollToChapter = useCallback((index: number, behavior: ScrollBehavior) => {
    const story = storyRef.current;
    const stage = stageRef.current;
    const chapter = agentChapters[index];
    if (!story || !stage || !chapter) return;
    if (window.matchMedia(AGENT_MOTION_QUERY).matches) {
      const top = window.scrollY + story.getBoundingClientRect().top;
      const travel = Math.max(1, story.offsetHeight - stage.offsetHeight);
      window.scrollTo({ top: top + chapter.stop * travel, behavior });
      return;
    }
    document.getElementById(chapter.id)?.scrollIntoView({ behavior: 'instant' });
  }, []);

  function focusChapter(index: number) {
    if (!window.matchMedia(AGENT_MOTION_QUERY).matches) return;
    if (storyRef.current?.dataset.agentChapter === String(index)) return;
    const chapter = agentChapters[index];
    if (chapter) paintRef.current?.(chapter.stop, false);
    scrollToChapter(index, 'instant');
  }

  return (
    <section
      className="landing-agent"
      id="agent"
      aria-labelledby="agent-title"
      ref={storyRef}
      data-agent-mode="static"
      data-agent-chapter={activeChapter}
    >
      <noscript><style>{'.landing-interactive { display: none !important; }'}</style></noscript>

      <div className="landing-agent-stage" ref={stageRef}>
        <div className="landing-shell landing-agent-rail">
          <div>
            <h2 id="agent-title">RAFIQ Agent</h2>
            <p className="landing-label">Parked vehicle · Sample data</p>
          </div>
        </div>

        <div className="landing-agent-art-slot">
          <Miibot poseRef={poseRef} angleRef={angleRef} />
        </div>

        <article
          className="landing-chapter"
          id="session-review"
          tabIndex={-1}
          aria-labelledby="session-review-title"
          ref={node => { panelRefs.current[0] = node; }}
          data-chapter-state={activeChapter === 0 ? 'active' : 'inactive'}
          onFocusCapture={() => focusChapter(0)}
        >
          <div className="landing-chapter-heading">
            <p className="landing-label">Session review</p>
            <h3 id="session-review-title">What happened in my session?</h3>
          </div>
          <div className="landing-evidence">
            <p className="landing-kicker">Parked session / Event timeline</p>
            <div className="landing-timeline landing-interactive" role="group" aria-label="Sample session timeline">
              <span>Start</span>
              {sampleEvents.map((item) => (
                <button key={item.name} type="button" aria-pressed={event === item} onClick={() => setEvent(item)}>
                  {item.name}
                </button>
              ))}
              <span>End</span>
            </div>
            <div className="landing-interactive" role="status" aria-atomic="true">
              <p className="landing-kicker">{event.time} · {event.name}</p>
              <h4>{event.title}</h4>
              <p>{eventDescription(event)}</p>
            </div>
            {event.name === 'Pause' && (
              <Image
                className="landing-pause-view"
                src="/landing/camera-obstructed.webp"
                alt="The staged camera view is obscured"
                width={1000}
                height={424}
                unoptimized
              />
            )}
            <noscript>
              <ul className="landing-static-events">
                {sampleEvents.map((item) => (
                  <li key={item.name}><strong>{item.time} · {item.title}</strong><br />{eventDescription(item)}</li>
                ))}
              </ul>
            </noscript>
          </div>
        </article>

        <article
          className="landing-chapter"
          id="sample-trends"
          tabIndex={-1}
          aria-labelledby="sample-trends-title"
          ref={node => { panelRefs.current[1] = node; }}
          data-chapter-state={activeChapter === 1 ? 'active' : 'inactive'}
          onFocusCapture={() => focusChapter(1)}
        >
          <div className="landing-chapter-heading">
            <p className="landing-label">Personal trends</p>
            <h3 id="sample-trends-title">Has this happened before?</h3>
          </div>
          <div className="landing-evidence">
            <p className="landing-kicker" id="landing-trend-label">Eye-closure warnings by session</p>
            <div className="landing-trend landing-interactive" role="group" aria-labelledby="landing-trend-label">
              {sampleTrends.map((item) => (
                <button key={item.name} type="button" aria-pressed={trend === item} onClick={() => setTrend(item)}>
                  <span>{item.name}</span>
                  <span className="landing-bar" aria-hidden="true"><span style={{ width: `${item.count * 50}%` }} /></span>
                  <b>{item.count}</b>
                </button>
              ))}
            </div>
            <noscript>
              <ul className="landing-static-events">
                {sampleTrends.map((item) => <li key={item.name}>{item.name} · {item.count}</li>)}
              </ul>
            </noscript>
            <h4>Two of three sessions.</h4>
            <p className="landing-interactive" role="status">
              {trend.name} recorded {trend.count} eye-closure {trend.count === 1 ? 'warning' : 'warnings'}
              {trend === current && ` at ${warning.time}`}.
            </p>
          </div>
        </article>

        <article
          className="landing-chapter"
          id="sample-report"
          tabIndex={-1}
          aria-labelledby="sample-report-title"
          ref={node => { panelRefs.current[2] = node; }}
          data-chapter-state={activeChapter === 2 ? 'active' : 'inactive'}
          onFocusCapture={() => focusChapter(2)}
        >
          <div className="landing-chapter-heading">
            <p className="landing-label">Evidence-backed report</p>
            <h3 id="sample-report-title">Can you put that in a report?</h3>
          </div>
          <div className="landing-evidence">
            <p className="landing-kicker">Private report / Sample excerpt</p>
            <h4>One warning. One pause.</h4>
            <p>Eye closure lasted {warning.durationSeconds} seconds. Later, an obstructed view paused monitoring.</p>
            <AnimatedDialog
              label="Parked session review"
              eyebrow="RAFIQ Agent · Sample report"
              trigger="Open sample report"
              triggerSuffix={<span aria-hidden="true">↗</span>}
              triggerClassName="landing-button landing-report-open landing-interactive"
              dialogClassName="landing-report"
              closeLabel="Close report"
              closeClassName="landing-button"
              closeFirst
            >
              <ReportFindings />
            </AnimatedDialog>
            <noscript>
              <details className="landing-report-inline">
                <summary>Open sample report</summary>
                <h4>Parked session review</h4>
                <ReportFindings />
              </details>
            </noscript>
          </div>
        </article>

        <div className="landing-shell landing-agent-pagination landing-interactive">
          <span>Explore the agent</span>
          <nav aria-label="Sample evidence">
            {agentChapters.map((chapter, index) => (
              <button
                key={chapter.id}
                type="button"
                data-chapter={index}
                aria-current={activeChapter === index ? 'step' : undefined}
                onClick={() => scrollToChapter(index, 'smooth')}
              >
                {chapter.label}
              </button>
            ))}
          </nav>
        </div>

        <div className="landing-agent-progress" ref={progressRef} aria-hidden="true" />
      </div>
    </section>
  );
}
