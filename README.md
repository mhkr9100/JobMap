# JobMap

Every on-site and hybrid job around St. Louis, shown on the building where the work happens.

- **`/` — jobs map.** Search by title or company, filter by category, job type, pay and posted date,
  and browse the jobs in whatever part of the map you are looking at. Click a dot for every job at that
  building, with links that open the listing (Indeed, LinkedIn, Glassdoor) in a new tab, directions,
  and Save / Mark applied. Searches and the open place are in the URL, so they can be shared.
- **`/fly` — fly over.** An optional toy-plane view of the same jobs: pins pop up over hiring
  buildings as you fly past.

Saved and applied jobs are kept in the browser (no account needed) and shared by both views.

## Run it

```bash
npx pnpm@10.28.2 install
npx next dev
```

Open http://localhost:3000. `.env.local` needs `NEXT_PUBLIC_SUPABASE_URL` and
`NEXT_PUBLIC_SUPABASE_ANON_KEY`. Map keys are optional:

| Variable | Effect |
| --- | --- |
| `NEXT_PUBLIC_MAPBOX_ACCESS_TOKEN` | Mapbox satellite imagery and geocoding. Without a valid token the game uses Esri imagery and the ArcGIS geocoder. Required for the classic map at `/map`. |
| `NEXT_PUBLIC_GOOGLE_MAPS_API_KEY` | Google Photorealistic 3D Tiles instead of satellite ground + extruded buildings. |

## Fly mode controls

| Key | Action |
| --- | --- |
| ↑ ↓ / ← → | Pitch / roll |
| A D / W S | Rudder / throttle |
| Click a pin, or E | Open the jobs at the nearest hiring building |
| M, or click the corner map | Full-screen map of all jobs with a list; "Fly here" jumps the plane to a place |
| Space | Hold / resume the flight |
| C / R | Camera / reset above the current spot |

The on-screen − / + buttons change speed too. The plane is kept between about 200 ft and 2,500 ft.

## Layout

- `src/components/explore/` — the jobs map page (`JobExplorer.tsx`) and its MapLibre map (`ExploreMap.tsx`).
- `src/components/jobs/PlaceCard.tsx` — the job card shared by both views.
- `src/lib/regionJobs.ts` (Supabase query), `places.ts` (jobs grouped by building), `jobFilters.ts`, `tracker.ts` (saved/applied).
- `src/lib/flight/` — the three.js game: `engine.ts` (flight loop), `world.ts` (ground + buildings),
  `jobs.ts` (beams and pins).
- `src/components/flight/FlightGame.tsx` — HUD, search, job card.
- `src/components/flight/JobMiniMap.tsx` — corner minimap / full-screen jobs map (MapLibre + OpenFreeMap, no key).
- `src/app/map` — the earlier Mapbox map view (needs a valid Mapbox token; superseded by `/`).
- `src/scripts/` — Python harvesters run hourly by `.github/workflows/harvest-jobs.yml`.
- `supabase/migrations/` — schema and the `get_jobs_in_viewport` RPC.
