# Phase 9 Browser CV Verification (`#185`)

**Baseline:** `web/public/vision/cpu-v1` · **Primary object detector:** `yolox_nano.onnx` (`Megvii-BaseDetection/YOLOX` `0.1.1rc0`, Apache-2.0) · **Fallback object detector:** `nanodet.onnx` (`opencv/opencv_zoo` `48b10fa505aeb51fbd127fc60a5c660040e823b7`, Apache-2.0)

## Automated Verification Scope

The automated suite verifies without requiring a physical webcam:

1. **Bundle integrity (`web/scripts/verify-vision-bundle.mjs` & `web/tests/vision-bundle.spec.ts`):**
   - Verifies exact file byte length and SHA-256 digests of all 12 assets in `web/public/vision/cpu-v1/manifest.json` against `web/app/account/vision-bundle-pin.json`.
   - Verifies tampered or missing `yolox_nano.onnx`, `face_landmarker.task`, and `hand_landmarker.task` are rejected before worker initialization.
2. **YOLOX ONNX decoding & NanoDet fallback (`web/tests/vision-upgrade.spec.ts` & `web/tests/nanodet.spec.ts`):**
   - Runs `yolox_nano.onnx` and `nanodet.onnx` in ONNX Runtime Web WASM against synthetic phone fixtures.
   - Verifies `createResilientObjectDetector` falls back cleanly to `nanodet.onnx` on primary initialization failure and on runtime inference failure.
3. **EAR, blink frequency, `Head_Pose`, and object/action fusion (`web/tests/vision-upgrade.spec.ts`):**
   - Verifies 6-point aspect-ratio-corrected EAR computation, blink counting, and elevated blink-rate drowsiness detection (`>= 28` blinks/min over >= 20 s).
   - Verifies canonical `Head_Pose` classification (`Forward`, `Left`, `Right`, `Down/Side`) and off-task gaze distraction.
   - Verifies active `Using Phone`, `Eating`, and `Drinking` separation from mere object presence or empty hands, plus `Normal` emission when usable and quiet.
4. **D02/D03 `local-live` default & telemetry HUD (`web/tests/vision-upgrade.spec.ts`):**
   - Verifies `RAFIQ_MODE=local-live` forces `monitoringFixtureEnabled === false` even if `RAFIQ_MONITORING_FIXTURE=1`, verifying `cpu-v1` in D02 without synthetic fixtures.
   - Verifies D03 displays live driver state, EAR, blink rate, Head Pose, confidence, object detector backend, audio alert toggle, observation-loss pause, and manual resume.
   - Verifies local records accept the 64-character `cpu-v1` bundle SHA-256 as `versions.model`, matching the session contract and server limit.
5. **`local-live` D02 → D03 browser E2E (`web/scripts/local-live-e2e.mjs` + `web/tests/vision-upgrade.spec.ts`):**
   - Starts the built app with `RAFIQ_MODE=local-live` and `RAFIQ_MONITORING_FIXTURE=1`, then runs Chromium against a synthetic textured `getUserMedia` canvas stream. No physical webcam is used.
   - The real `vision.worker.ts` initializes the verified `cpu-v1` bundle, runs the D02 framing check, and analyzes sampled D03 frames, where it reports `yolox` and completed object inference. Because CI has no real face, D02 framing replies and per-frame D03 cues are scripted. Camera-cover frames pass through the real worker, so its dark-frame rejection drives observation loss.
   - Verifies the admitted session pins `versions.model` to the `vision-bundle-pin.json` SHA-256 and that D03 takes over the handed-off `{ client, stream }`. D03 then shows on-device camera analysis with no synthetic cue controls.
   - Verifies the `.live-telemetry` HUD fields, `Enable audio alerts` / `Mute audio alerts` with `Warning audio` updates, and a `Drowsiness` warning. Covering the camera produces `Observation Lost` / `Observation-loss pause`. `Resume monitoring` stays disabled until the view is restored and then resumes manually. `End session` finalizes with committed required records.
   - Verifies passive supervised motion (`rafiq-fixture-motion` = `true`) removes `.live-telemetry` and interactive controls while `.live-status` keeps showing the warning.
   - Verifies `prefers-reduced-motion: reduce` leaves `.live-status` and `.live-telemetry` with no transitions or animations while the warning and telemetry stay steady.
6. **Browser worker NanoDet fallback (`web/tests/vision-upgrade.spec.ts`, `/vision/verification`):**
   - In Chromium, the shipped worker first reports `detector: "yolox"`. When the worker receives an incompatible `yoloModel` buffer alongside the verified `nanodet.onnx`, it reports `detector: "nanodet"` with `completed.objects === true` on the `nanodet-phone.png` fixture.

## Manual Laptop Webcam Verification Checklist (Pending Hardware Run)

Run locally with `RAFIQ_MODE=local-live` on Windows 11 + Chrome Stable with a built-in 720p front-facing camera:

1. Open D02 (`/account/readiness`), verify **Monitoring files verified** and **Monitoring initialized on this device**, enable camera, and verify face/upper-body framing readiness without any synthetic cue banner.
2. Start monitoring (D03) and sit upright facing forward: confirm HUD shows **Driver state: `Normal`**, numeric **EAR** (approx. `0.25–0.38`), **Head Pose: `Forward`**, and steady confidence.
3. **Drowsy:** Close eyes for >= 2 s (and optionally blink rapidly): confirm EAR drops below `0.21`, state updates to **`Drowsy`**, on-screen warning appears, and optional audio tone plays when enabled.
4. **Distracted:** Look left (`Left`), right (`Right`), and down/side (`Down/Side`) for >= 3 s each: confirm **Head Pose** reports each canonical label and **`Distracted`** warning triggers.
5. **Using Phone:** Hold a smartphone near face/ear for >= 2 s: confirm **`Using Phone`** triggers; place the phone resting untouched in view and confirm it stays **`Normal`**.
6. **Drinking & Eating:** Bring a bottle or cup to mouth with hand for >= 2 s (`Drinking`), then bring food or a utensil to mouth (`Eating`); confirm an empty hand near mouth remains **`Normal`**.
7. **Observation-loss pause & manual resume:** Cover the camera lens: confirm immediate **Observation-loss pause** (`Observation Lost`) clears active warnings; uncover the lens and confirm monitoring stays paused until clicking **Resume monitoring**.
