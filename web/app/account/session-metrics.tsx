import { useState } from 'react';
import type { ValidatedAnalytics } from './evaluation';
import { NumberTicker, SafetyMotionGuard, SpotlightCard } from '../pen';

function ratioLabel(value: number) {
  return `${(100 * value).toLocaleString(undefined, { maximumFractionDigits: 3 })}% (${value} ratio)`;
}

function duration(ms?: number) {
  if (ms === undefined) return;
  if (ms > 0 && ms % 60_000 === 0) return { value: ms / 60_000, unit: ' min' };
  return { value: ms / 1000, unit: ' s' };
}

export function SessionMetricCards({ analytics, heading: Heading = 'h3', dashboard = false }: {
  analytics: ValidatedAnalytics;
  heading?: 'h2' | 'h3';
  dashboard?: boolean;
}) {
  const [initialAnalytics] = useState(analytics);
  function value(unit: string, ...codes: string[]) {
    return analytics.metrics.find((metric) => metric.unit === unit && codes.includes(metric.code))?.value;
  }
  const monitored = value('ms', 'monitoredMs', 'monitoredTime');
  const usable = value('ms', 'usableMs');
  const coverage = value('ratio', 'coverage', 'observationCoverage');
  const incidents = value('count', 'incidents', 'incidentCount');
  const rate = value('incidents/hour', 'incidentsPerHour', 'incidentsPerMonitoredHour');
  const behaviorTime = value('ms', 'behaviorDurationMs', 'detectedBehaviorTime');
  const behaviorShare = value('ratio', 'behaviorTimeShare', 'behaviorDurationRatio', 'detectedBehaviorRatio');
  const warnings = value('count', 'warnings', 'warningCount');
  const noCues = coverage === 0 || (analytics.behaviors.length > 0 && analytics.behaviors.every((behavior) =>
    value('ratio', 'coverage.' + behavior) === 0));
  const missing = 'Missing data';
  const unavailableObservation = monitored === 0 ? 'No monitored exposure' : noCues ? 'No usable observations' : missing;
  const exact = (amount: number | undefined, unit: string, unavailable = missing) =>
    amount === undefined ? unavailable : `${amount.toLocaleString(undefined, { maximumSignificantDigits: 21 })} ${unit}`;
  const cards = [
    { title: 'Monitored time', metric: duration(monitored), value: exact(monitored, 'ms'), detail: monitored === 0 ? 'No monitored exposure' : '' },
    { title: 'Incidents', metric: { value: incidents, unit: '' }, value: exact(incidents, 'count', unavailableObservation),
      detail: rate === undefined ? `Rate unavailable · ${unavailableObservation}` : exact(rate, 'incidents/hour') },
    { title: 'Time with detected behavior', metric: duration(behaviorTime), value: exact(behaviorTime, 'ms', unavailableObservation),
      detail: behaviorShare === undefined ? `Share unavailable · ${unavailableObservation}` : ratioLabel(behaviorShare) },
    { title: 'Observation coverage', low: coverage !== undefined && coverage < 0.9, metric: { value: coverage === undefined ? undefined : coverage * 100, unit: '%' },
      value: coverage === undefined ? unavailableObservation : ratioLabel(coverage),
      detail: [`${exact(usable, 'usable ms')} / ${exact(monitored, 'monitored ms')}`,
        coverage === 0 ? 'No usable observations' : '', coverage !== undefined && coverage < 0.9 ? 'Low coverage' : '']
        .filter(Boolean).join(' · ') },
    { title: 'Warnings', metric: { value: warnings, unit: '' }, value: exact(warnings, 'count') },
  ];

  return cards.map((card) => {
    const ticker = card.metric?.value !== undefined && <strong><NumberTicker value={card.metric.value}
      decimals={Number.isInteger(card.metric.value) ? 0 : card.metric.unit === '%' ? 1 : 3} />{card.metric.unit}</strong>;
    const metric = <article key={card.title} data-low-coverage={card.low || undefined}>
      <Heading>{card.title}</Heading>
      {ticker ? <>
        {/* Review values must remain exact even during immediate timeline interaction. */}
        {dashboard || analytics !== initialAnalytics ? ticker : <SafetyMotionGuard>{ticker}</SafetyMotionGuard>}
        <small>{card.value}</small>
      </> : <strong>{card.value}</strong>}
      {card.detail && <small>{card.detail}</small>}
    </article>;
    return dashboard ? metric : <SpotlightCard className="session-metric" key={card.title}>{metric}</SpotlightCard>;
  });
}
