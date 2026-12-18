import { generateNight } from '../../../core/src/generate';
import { simulate } from '../../../core/src/simulate';
import weather from '../../../data/weather/replay-nights.json';
import type { Simulator } from './contract';

// /core's simulate() behind the Simulator interface: the seeded night (generateNight) with that night's archived
// Open-Meteo temperatures. ENGINE_VERSION is a hash of /core and the weather data (set in backend.ts), and it is part of
// the cache key, so a /core change never serves stale replays.
const temps: Record<string, Record<string, number>> = weather.nights;

export const coreSimulator: Simulator = {
  version: process.env.ENGINE_VERSION ?? 'core-dev',
  async run({ date, seed, strategy, shelters, edits }) {
    const tempByHour = temps[date];
    if (!tempByHour) throw new Error(`no archived temperatures for ${date}`); // FIXED_NIGHTS and the weather file disagree
    const { timeline, metrics } = await simulate({ gen: generateNight(seed, { date }), shelters, strategy, tempByHour, edits });
    return { timeline, metrics };
  },
};
