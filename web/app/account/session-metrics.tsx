import type { ValidatedAnalytics } from './evaluation';

function ratioLabel(value: number) {
  return `${(100 * value).toLocaleString(undefined, { maximumFractionDigits: 3 })}% (${value} ratio)`;
}

export function SessionMetricCards({ analytics, heading: Heading = 'h3' }: {
  analytics: ValidatedAnalytics;
  heading?: 'h2' | 'h3';
}) {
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
    { title: 'Monitored time', value: exact(monitored, 'ms'), detail: monitored === 0 ? 'No monitored exposure' : '' },
    { title: 'Incidents', value: exact(incidents, 'count', unavailableObservation),
      detail: rate === undefined ? `Rate unavailable · ${unavailableObservation}` : exact(rate, 'incidents/hour') },
    { title: 'Time with detected behavior', value: exact(behaviorTime, 'ms', unavailableObservation),
      detail: behaviorShare === undefined ? `Share unavailable · ${unavailableObservation}` : ratioLabel(behaviorShare) },
    { title: 'Observation coverage', value: coverage === undefined ? unavailableObservation : ratioLabel(coverage),
      detail: [`${exact(usable, 'usable ms')} / ${exact(monitored, 'monitored ms')}`,
        coverage === 0 ? 'No usable observations' : '', coverage !== undefined && coverage < 0.9 ? 'Low coverage' : '']
        .filter(Boolean).join(' · ') },
    { title: 'Warnings', value: exact(warnings, 'count') },
  ];

  return <>
    {cards.map((card) => <article key={card.title}>
      <Heading>{card.title}</Heading>
      <strong>{card.value}</strong>
      {card.detail && <small>{card.detail}</small>}
    </article>)}
  </>;
}
