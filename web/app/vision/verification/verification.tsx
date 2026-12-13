'use client';

import { useEffect, useRef, useState } from 'react';
import { verifyVisionAssets } from '../../account/vision-assets';
import { createVisionClient, type VisionClient } from '../../account/vision-client';

export function VisionVerification() {
  const [status, setStatus] = useState('Idle');
  const [telemetry, setTelemetry] = useState('');
  const [completed, setCompleted] = useState('');
  const [ready, setReady] = useState(false);
  const client = useRef<VisionClient | null>(null);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => {
    request.current?.abort();
    client.current?.close();
  }, []);

  async function initialize() {
    request.current?.abort();
    client.current?.close();
    setReady(false);
    setStatus('Verifying');
    const controller = new AbortController();
    request.current = controller;
    try {
      const result = await verifyVisionAssets(false, controller.signal);
      if (result.state !== 'verified') {
        setStatus('Verification failed');
        return;
      }
      client.current = await createVisionClient(result.assets, controller.signal);
      setReady(true);
      setStatus('Initialized ' + result.versions.model);
    } catch (error) {
      if (!controller.signal.aborted) setStatus('Initialization failed. ' + (error instanceof Error ? error.message : 'Worker unavailable'));
    }
  }

  async function inspect(file: File) {
    const instance = client.current;
    if (!instance) return;
    try {
      const bitmap = await createImageBitmap(file);
      const output = await instance.observe(bitmap, { capturedAtMs: performance.now(), generation: 0 });
      setTelemetry(output.telemetry ? JSON.stringify(output.telemetry) : '');
      setCompleted(JSON.stringify(output.completed));
      setStatus(output.completed.hands && output.completed.objects
        ? 'Face, hand and object analysis completed' : 'Observation incomplete');
    } catch {
      setStatus('Observation failed');
    }
  }

  return <main>
    <h1>Browser vision verification fixture</h1>
    <button type="button" onClick={() => void initialize()}>Initialize shipped bundle</button>
    <label>Reference image<input type="file" accept="image/png" disabled={!ready}
      onChange={(event) => { const file = event.target.files?.[0]; if (file) void inspect(file); }} /></label>
    <p role="status">{status}</p>
    {telemetry && <p data-testid="vision-telemetry">{telemetry}</p>}
    {completed && <p data-testid="vision-completed">{completed}</p>}
  </main>;
}
