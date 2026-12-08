import { trendNames, type Kpis, type TrendMetric } from './overview-contract';

export function exact(value: number) {
  return value.toLocaleString(undefined, { maximumSignificantDigits: 21 });
}

export function quantity(value: number | null, unit: string) {
  return value === null ? 'Unavailable' : exact(value) + ' ' + unit;
}

export function ratio(value: number | null) {
  return value === null ? 'Unavailable' : (value * 100).toLocaleString(undefined, { maximumFractionDigits: 3 }) + '% (' + exact(value) + ' ratio)';
}

export function coverage(metric: Pick<Kpis, 'coverage'>) {
  return ratio(metric.coverage) + (metric.coverage !== null && metric.coverage < 0.9 ? ' · Low coverage' : '');
}

export function availability(metric: Kpis) {
  return !metric.sessions ? 'No eligible completed sessions'
    : !metric.monitoredMs ? 'No monitored exposure' : !metric.observableSessions ? 'No usable observations' : '';
}

export function exposure(metric: Kpis) {
  const hours = (metric.monitoredMs / 3_600_000).toLocaleString(undefined, { maximumFractionDigits: 3 });
  return hours + ' monitored hours · ' + quantity(metric.monitoredMs, 'ms');
}

export function trendValue(metric: TrendMetric, values: Kpis) {
  const value = values[metric];
  if (value === null) return 'Unavailable · ' + availability(values);
  if (metric === 'behaviorShare') return ratio(value);
  return quantity(value, trendNames[metric].toLowerCase());
}
