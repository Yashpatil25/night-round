import type { Report, Spot } from '../../shared/types';

/** The night as /core sees it. Internal to /core; later steps add shelters and vans. */
export type NightState = { reports: Report[]; spots: Spot[] };

export const emptyState = (): NightState => ({ reports: [], spots: [] });
