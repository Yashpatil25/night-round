'use client';

import 'leaflet/dist/leaflet.css';
import L from 'leaflet';
import iconRetinaUrl from 'leaflet/dist/images/marker-icon-2x.png';
import iconUrl from 'leaflet/dist/images/marker-icon.png';
import shadowUrl from 'leaflet/dist/images/marker-shadow.png';
import { CircleMarker, MapContainer, Marker, Polyline, TileLayer, Tooltip } from 'react-leaflet';
import type { MapPoint } from './Map';

// Leaflet finds its default marker images from its CSS path, which breaks under bundlers (broken-image pins):
// point it at the images the bundler emitted instead.
delete (L.Icon.Default.prototype as unknown as { _getIconUrl?: unknown })._getIconUrl;
L.Icon.Default.mergeOptions({ iconRetinaUrl: iconRetinaUrl.src, iconUrl: iconUrl.src, shadowUrl: shadowUrl.src });

// shortcut: OSM's public tile server (fine for a demo's light traffic, per its usage policy); use a tile provider for real use.
const TILES = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const ATTRIBUTION = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>';

export default function LeafletMap({ points, line, lineAttribution, center, zoom, className }:
  { points: MapPoint[]; line?: [number, number][]; lineAttribution?: string; center: [number, number]; zoom: number; className: string }) {
  return (
    <MapContainer center={center} zoom={zoom} className={className} scrollWheelZoom={false}>
      <TileLayer url={TILES} attribution={ATTRIBUTION} maxZoom={19} />
      {/* The line's attribution shows in the map's attribution control while it is drawn. Leaflet reads it only when the
          layer is created, so the key re-creates the line when the credit changes. */}
      {line && line.length > 1 && (
        <Polyline key={lineAttribution ?? 'line'} positions={line} attribution={lineAttribution} pathOptions={{ color: '#7c3aed', weight: 5, opacity: 0.8 }} />
      )}
      {points.map((p) =>
        p.pin ? (
          <Marker key={p.id} position={[p.lat, p.lng]} title={p.label}>
            <Tooltip>{p.label}</Tooltip>
          </Marker>
        ) : (
          <CircleMarker key={p.id} center={[p.lat, p.lng]} radius={p.radius ?? 8}
            pathOptions={{ color: p.color ?? '#1e40af', fillColor: p.color ?? '#1e40af', fillOpacity: 0.7, weight: 2 }}>
            <Tooltip>{p.label}</Tooltip>
          </CircleMarker>
        ),
      )}
    </MapContainer>
  );
}
