'use client';

import Image from 'next/image';
import { useEffect, useRef, useState, type RefObject } from 'react';
import { CompactArcLoader } from '../pen';
import { mountMiibotWebGL, type MiibotWebGLController } from './miibot-robot';

const frameWidth = 384;
const frameHeight = 448;
const framesPerSheet = 12;
const frameCount = 120;
const sheetCount = frameCount / framesPerSheet;
export const AGENT_MOTION_QUERY = '(min-width: 851px) and (min-height: 471px) and (prefers-reduced-motion: no-preference)';
export const AGENT_STATIC_QUERY = '(max-width: 850px), (max-height: 470px), (prefers-reduced-motion: reduce)';

type RendererMode = 'still' | 'webgl' | 'turntable';

function angleToFrame(angle: number) {
  return (((-angle / (2 * Math.PI)) * frameCount) % frameCount + frameCount) % frameCount;
}

export function Miibot({
  poseRef,
  angleRef,
}: {
  poseRef: RefObject<((angle: number) => void) | null>;
  angleRef: RefObject<number>;
}) {
  const stageRef = useRef<HTMLDivElement>(null);
  const webglHostRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [renderer, setRenderer] = useState<RendererMode>('still');
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    const stage = stageRef.current;
    const webglHost = webglHostRef.current;
    const canvas = canvasRef.current;
    if (!stage || !webglHost || !canvas) return;

    const motion = window.matchMedia(AGENT_MOTION_QUERY);
    let visible = false;
    let activeAbort: AbortController | null = null;
    let webglController: MiibotWebGLController | null = null;
    let mode: 'idle' | 'starting' | 'webgl' | 'turntable' | 'failed' = 'idle';
    const sheets = new Map<number, { image: HTMLImageElement; ready: boolean }>();
    let desiredFrame = angleToFrame(angleRef.current);
    let lastDrawn = -1;

    function resetToStill() {
      activeAbort?.abort();
      activeAbort = null;
      webglController?.dispose();
      webglController = null;
      poseRef.current = null;
      lastDrawn = -1;
      stage!.removeAttribute('data-motion');
      setRenderer('still');
      setLoading(false);
    }

    function drawTurntableCell(context: CanvasRenderingContext2D, index: number, alpha: number) {
      const sheet = sheets.get(Math.floor(index / framesPerSheet));
      if (!sheet?.ready) return false;
      const cell = index % framesPerSheet;
      context.globalAlpha = alpha;
      context.drawImage(
        sheet.image,
        (cell % 4) * frameWidth,
        Math.floor(cell / 4) * frameHeight,
        frameWidth,
        frameHeight,
        0,
        0,
        frameWidth,
        frameHeight,
      );
      return true;
    }

    function paintTurntable(context: CanvasRenderingContext2D) {
      if (mode !== 'turntable' || !motion.matches) return;
      if (lastDrawn === desiredFrame) return;
      const first = Math.floor(desiredFrame) % frameCount;
      const next = (first + 1) % frameCount;
      if (!sheets.get(Math.floor(first / framesPerSheet))?.ready) return;
      context.clearRect(0, 0, frameWidth, frameHeight);
      drawTurntableCell(context, first, 1);
      const fraction = desiredFrame - Math.floor(desiredFrame);
      if (fraction > 0.02 && sheets.get(Math.floor(next / framesPerSheet))?.ready) {
        drawTurntableCell(context, next, fraction);
      }
      context.globalAlpha = 1;
      lastDrawn = desiredFrame;
    }

    async function loadSheet(index: number, signal: AbortSignal) {
      const existing = sheets.get(index);
      if (existing?.ready) return existing;
      const image = new window.Image();
      const entry = { image, ready: false };
      sheets.set(index, entry);
      image.src = `/landing/turntable/pose-${index}.webp`;
      await image.decode();
      if (signal.aborted) return entry;
      entry.ready = true;
      return entry;
    }

    async function startTurntable(signal: AbortSignal) {
      const context = canvas!.getContext('2d');
      if (!context || signal.aborted) {
        mode = 'failed';
        resetToStill();
        return;
      }
      mode = 'turntable';
      desiredFrame = angleToFrame(angleRef.current);
      const firstSheetIndex = Math.floor(Math.floor(desiredFrame) / framesPerSheet);

      try {
        await loadSheet(firstSheetIndex, signal);
        if (signal.aborted || !motion.matches) return;
        stage!.dataset.motion = 'ready';
        setRenderer('turntable');
        setLoading(false);
        poseRef.current = (angle: number) => {
          desiredFrame = angleToFrame(angle);
          paintTurntable(context);
        };
        paintTurntable(context);

        for (let i = 0; i < sheetCount; i += 1) {
          if (signal.aborted || !motion.matches) return;
          if (i === firstSheetIndex) continue;
          try {
            await loadSheet(i, signal);
            paintTurntable(context);
          } catch {
            // Keep previously decoded sheets available when an individual sheet fails.
          }
        }
      } catch {
        if (signal.aborted) return;
        mode = 'failed';
        resetToStill();
      }
    }

    async function start() {
      if (!motion.matches || !visible || mode !== 'idle') return;
      mode = 'starting';
      const controller = new AbortController();
      activeAbort = controller;
      stage!.dataset.motion = 'loading';
      setLoading(true);

      try {
        webglController = await mountMiibotWebGL(
          webglHost!,
          angleRef.current,
          controller.signal,
          () => {
            if (controller.signal.aborted || !motion.matches) return;
            webglController?.dispose();
            webglController = null;
            poseRef.current = null;
            stage!.dataset.motion = 'loading';
            setRenderer('still');
            setLoading(true);
            void startTurntable(controller.signal);
          },
        );
        if (controller.signal.aborted || !motion.matches) {
          webglController.dispose();
          webglController = null;
          return;
        }
        mode = 'webgl';
        stage!.dataset.motion = 'ready';
        setRenderer('webgl');
        setLoading(false);
        poseRef.current = angle => webglController?.setAngle(angle);
        webglController.setAngle(angleRef.current);
      } catch {
        if (controller.signal.aborted || !motion.matches) return;
        await startTurntable(controller.signal);
      }
    }

    function handleMotionChange() {
      if (!motion.matches) {
        mode = 'idle';
        resetToStill();
      } else if (visible && mode === 'idle') {
        void start();
      }
    }

    const observer = new IntersectionObserver(([entry]) => {
      visible = Boolean(entry?.isIntersecting);
      if (visible && motion.matches && mode === 'idle') {
        void start();
      }
    });

    observer.observe(stage);
    motion.addEventListener('change', handleMotionChange);

    return () => {
      observer.disconnect();
      motion.removeEventListener('change', handleMotionChange);
      mode = 'idle';
      resetToStill();
    };
  }, [angleRef, poseRef]);

  return (
    <figure className="landing-miibot">
      <div className="landing-miibot-stage" ref={stageRef} data-renderer={renderer}>
        <Image
          className="landing-miibot-still"
          src="/landing/robot-still.png"
          alt="Miibot, the graphite RAFIQ companion with cyan eyes"
          width={528}
          height={625}
          loading="eager"
          unoptimized
        />
        <div className="landing-miibot-webgl-host" ref={webglHostRef} aria-hidden="true" />
        <canvas
          className="landing-miibot-turntable"
          ref={canvasRef}
          width={frameWidth}
          height={frameHeight}
          aria-hidden="true"
        />
        <div className="landing-miibot-loader">
          <CompactArcLoader active={loading} label="Loading Miibot" />
        </div>
      </div>
      <figcaption>Miibot · RAFIQ Agent</figcaption>
    </figure>
  );
}
