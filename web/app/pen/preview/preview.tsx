'use client';

import { useState } from 'react';
import {
  AnimatedDialog, AnimatedDisclosure, AnimatedTabs, Badge, Banner, BlurText, BorderBeamCard,
  CodeInput, CompactArcLoader, DataTable, FaceScannerLoader, Field, MagneticButton, NumberTicker,
  RafiqLogo, RouteTransition, SafetyMotionGuard, ShimmerButton, Skeleton, SpotlightCard, StaggerList,
} from '..';
import styles from './preview.module.css';

export function PenPreview() {
  const [busy, setBusy] = useState(true);
  return (
    <main className={`rafiq-theme ${styles.preview}`}>
      <header><RafiqLogo /><Badge>Design study</Badge></header>
      <h1><BlurText>Session overview</BlurText></h1>
      <div className={styles.grid}>
        <SpotlightCard>
          <AnimatedTabs label="Period" tabs={[
            { label: 'Today', content: <RouteTransition routeKey="today">
              <h2><NumberTicker value={3} /> sessions</h2>
            </RouteTransition> },
            { label: 'Week', content: <RouteTransition routeKey="week">
              <h2><NumberTicker value={14} /> sessions</h2>
            </RouteTransition> },
          ]} />
          <DataTable caption="Observation" columns={['State', 'Time']}>
            <tr><td>Usable</td><td>24 min</td></tr>
            <tr><td>Paused</td><td>1 min</td></tr>
          </DataTable>
          <StaggerList><span>Camera ready</span><span>Audio enabled</span></StaggerList>
          <AnimatedDisclosure label="Details">
            <AnimatedDialog label="Session review" trigger="Review">Synthetic session</AnimatedDialog>
          </AnimatedDisclosure>
        </SpotlightCard>
        <BorderBeamCard>
          <header>
            <ShimmerButton onClick={() => setBusy(!busy)}>{busy ? 'Finish' : 'Restart'}</ShimmerButton>
            <CompactArcLoader active={busy} label="Syncing" />
          </header>
          <FaceScannerLoader active={busy} label="Scanning" />
          {busy ? <Skeleton /> : <Banner>Ready</Banner>}
        </BorderBeamCard>
        <SpotlightCard>
          <RafiqLogo variant="wheel" />
          <Field label="Display name" />
          <CodeInput label="Code" />
          <MagneticButton onClick={() => setBusy(true)}>Start scan</MagneticButton>
        </SpotlightCard>
      </div>
      <SafetyMotionGuard>
        <Banner warning>Observation paused</Banner>
        <div role="timer"><NumberTicker value={12} /></div>
      </SafetyMotionGuard>
      <RafiqLogo variant="static" />
    </main>
  );
}
