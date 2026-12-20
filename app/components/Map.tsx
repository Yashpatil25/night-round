'use client';

import dynamic from 'next/dynamic';

/** One point on the map: a spot, a van or a shelter. A coloured dot, or a standard pin with `pin`. */
export type MapPoint = { id: string; lat: number; lng: number; label: string; color?: string; radius?: number; pin?: boolean };

// Leaflet needs `window`, so it loads in the browser only.
const LeafletMap = dynamic(() => import('./LeafletMap'), {
  ssr: false,
  loading: () => <div className="grid h-full place-items-center bg-slate-100 text-sm text-slate-500">Loading map…</div>,
});

const OLD_DELHI: [number, number] = [28.652, 77.231];

/** The shared map (Leaflet + OpenStreetMap tiles, attribution on the map). Shared by /desk, /van and /replay. */
export default function Map({ points, line, lineAttribution, center = OLD_DELHI, zoom = 14, className = 'h-96 w-full rounded-2xl border border-slate-200' }:
  { points: MapPoint[]; line?: [number, number][]; lineAttribution?: string; center?: [number, number]; zoom?: number; className?: string }) {
  return (
    <div className={`relative isolate overflow-hidden shadow-sm ${className}`} role="region" aria-label="Map">
      <LeafletMap points={points} line={line} lineAttribution={lineAttribution} center={center} zoom={zoom} className="h-full w-full" />
    </div>
  );
}
