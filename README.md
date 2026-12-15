# JobMap

On-site and hybrid jobs shown on a map, on the building where the work happens.

It runs on your own machine with no accounts and no keys: the jobs come from a JSON file in this
repository, and the base map uses keyless public tile servers. St. Louis, Missouri is the example
region; the bundled jobs are made up.

- **`/` — jobs map.** Search by title or company, filter by category, job type, pay and posted date,
  and browse the jobs in the part of the map you are looking at. Click a dot for every job at that
  building, with a link to the listing, directions, and Save / Mark applied. The search and the open
  place are kept in the URL, so they can be bookmarked or shared.
- **`/fly` — the 3D city.** An illustrated 3D St. Louis built from free map data, which you can fly
  over, drive, cycle or walk through. Every hiring building has a glowing beam. Get close and its sign
  opens into a board of its real postings (title, pay, hybrid, new), each linking to the listing. Light
  presets (golden hour, dusk, night with lit windows, day), trees in the parks, a round corner map,
  compass and speed / altitude readouts.
- **`/map` — classic map.** An older Mapbox view. It needs a Mapbox token and is fixed to St. Louis.
- **`/admin` — admin page.** Only works with your own Supabase project (see below).

Saved and applied jobs are kept in your browser (`localStorage`); they are not sent to a server.

## Quick start

Tested with Node.js 22.

```bash
git clone https://github.com/mhkr9100/JobMap.git && cd JobMap
npx pnpm@10.28.2 install
npx pnpm@10.28.2 dev
```

Open http://localhost:3000 (the terminal prints another port if 3000 is taken). You should see the
sample jobs, 70 in total, in a list next to the map; the list shows the ones in the current map view.

For a production build: `npx pnpm@10.28.2 build`, then `npx pnpm@10.28.2 start`.

The dev and start scripts listen on all network interfaces (`--hostname 0.0.0.0`), so other devices
on your network can open the page. Change the scripts in `package.json` if you do not want that.

## Use your own jobs

Put a JSON file in `data/` and name it in `.env.local`:

```bash
cp .env.example .env.local
# in .env.local:
JOBS_FILE=my-jobs.json
```

Restart the server. The file is read on every page load, so later edits show up on refresh.
`data/sample-jobs.json` is a complete example.

### Jobs file

A JSON array of jobs, or an object with a `"jobs"` array. One job:

```json
{
  "id": "job-001",
  "title": "Registered Nurse",
  "company": "Example Clinic",
  "location_label": "Forest Park Ave, St. Louis, MO",
  "coords": [-90.26243, 38.6394],
  "location_precision": "building",
  "workType": "On-site",
  "job_type": "Full-time",
  "job_function": "Nursing",
  "industry": "Healthcare",
  "salary_min": 72000,
  "salary_max": 94000,
  "posted_at": "2026-11-28",
  "application_url": "https://example.com/jobs/job-001"
}
```

| Field | Meaning |
| --- | --- |
| `coords` | **Required.** `[longitude, latitude]`, in that order. `"lat"` and `"lng"` as two separate numbers also work. Jobs without coordinates are skipped. |
| `id` | A unique text. Saved and applied jobs are remembered by it, so keep it stable. |
| `title`, `company` | Shown on the card; both are searched by the keyword box. |
| `location_label` | The address or place text shown next to the company. |
| `location_precision` | `"building"` (the default), `"address"` or `"site"` put the job on a building: jobs whose coordinates agree to 4 decimals share one dot. `"approximate"` means the listing only names a city; those jobs are grouped into a wider "city only" dot. |
| `workType` | `"On-site"` or `"Hybrid"`. Jobs marked `"Remote"`, or with "remote" in the location label, are left out. |
| `job_type` | `"Full-time"`, `"Part-time"` or `"Contract"`: the filter buttons match these exact words. |
| `job_function` | The category in the "All categories" menu. Any text; each distinct value becomes a menu entry. |
| `industry` | Searched by the keyword box. |
| `salary_min`, `salary_max` | Yearly pay in dollars. Used by the pay filter and shown as "$72k–$94k/yr". Leave both out when pay is not stated. |
| `salary` | Free text shown in place of the computed pay label. |
| `posted_at` or `posted_days_ago` | An ISO date, or a number of days before today. Used by the "posted" filter, the "New" badge and the default sort. The sample file uses `posted_days_ago` so that it never goes stale. |
| `application_url` | Where the job's link goes. Without it the link runs a web search for the job. |
| `logo_url` | An image for the company. Without it JobMap guesses the company's web domain and asks a public icon service for its favicon; links to `example.com` and other reserved test domains are never looked up. |
| `status` | Jobs with `"Inactive"`, `"Expired"`, `"Closed"` or `"Rejected"` are hidden. |

### Real jobs from company job boards

`data/live-jobs.json` holds real on-site and hybrid postings in the St. Louis metro, collected from
the public job-board APIs of employers that post there: Greenhouse, Lever, Ashby, SmartRecruiters
and Workday. No key or account is needed. To show them, set `JOBS_FILE=live-jobs.json`. To refresh
the file:

```bash
npx pnpm@10.28.2 jobs:collect
```

That runs `scripts/collect-live-jobs.mjs` (plain Node 22, about two minutes). It reads the employer
list in `scripts/stl-employers.json`: each employer's board, its known St. Louis buildings, and a
per-building cap. It keeps postings that name a place in the metro, drops remote ones, and places
each job on the building named in the posting or in the list. Jobs that name only a city get
`"approximate"`. Addresses are geocoded with the keyless ArcGIS geocoder and cached in
`data/geocode-cache.json`, so a rerun makes few lookups. `fetch_report` in the output says what each
board returned.

To add an employer, add its board token to `scripts/stl-employers.json`. Some offices in the list
come from public records rather than the postings; check them before relying on them. The Workday
boards (WashU, SLU) can refuse automated requests from some networks; the run then records the
refusal and goes on without them.

## Use your own city

The region is defined in one file, `src/lib/region.ts`: a name, a centre and a radius. Set these in
`.env.local` (or change the defaults in that file) and rebuild:

```bash
NEXT_PUBLIC_REGION_NAME=Chicago
NEXT_PUBLIC_REGION_LAT=41.8781
NEXT_PUBLIC_REGION_LON=-87.6298
NEXT_PUBLIC_REGION_RADIUS_KM=60
```

Then supply a jobs file with coordinates in that area.

What follows the region: the centre and pan limits of the jobs map, the area searched by the
"Near:" box, the origin and outer boundary of the fly view, and the name in the header and titles.

What stays tied to St. Louis:

- `/map`, the classic Mapbox view (its centre, its 50-mile limit and its start dialog).
- The list of well-known employers used for logo guesses (`KNOWN_COMPANY_DOMAINS` in `src/lib/jobs.ts`).
- With Google 3D Tiles in the fly view, the ground height constant in `src/lib/flight/world.ts`.
- The optional database and harvester (next section): the SQL function `get_jobs_in_viewport` and the
  Python scripts have the St. Louis centre and radius written into them.

## Optional: your own Supabase database and harvester

Not needed to run JobMap. This is the path for a live, self-updating job list: jobs are stored in a
Supabase (Postgres + PostGIS) project that you create, and Python scripts fill it from public job
boards. Nothing here contacts Supabase until you set both variables in step 3.

1. Create a Supabase project. Run `python src/scripts/setup_db.py` and execute the SQL it prints in
   your project's SQL editor. It creates the base `jobs` table; the script itself connects to nothing.
2. Apply the files in `supabase/migrations/` in file-name order.
3. Put `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_ANON_KEY` in `.env.local` and rebuild.
   The app now reads jobs from your database. A jobs file of your own (`JOBS_FILE`, for example the
   live job-board file below) is shown alongside them; the same company + title is shown once.
4. To fill the database, install the harvester (`pip install -r src/scripts/requirements.txt`), add
   `SUPABASE_SECRET_KEY` to `.env.local`, and run `python src/scripts/harvest_jobs.py`. It collects
   listings from Indeed, LinkedIn and Glassdoor through the `python-jobspy` package. Those sites have
   their own terms of use; check them before you harvest. `prune_inactive_jobs.py` marks old and dead
   listings inactive, and the other scripts in `src/scripts/` match employers to buildings.
5. `/admin` shows user and usage counts. It needs `SUPABASE_SECRET_KEY` in the server's environment
   and an account that has the `admin` role in the `user_roles` table.

To use this path for another city, change the centre and radius in the latest
`get_jobs_in_viewport` function (write a new migration), the `LAUNCH_*` constants in
`src/scripts/harvest_jobs.py`, the `ST_LOUIS_*` constants in `src/scripts/geocode_util.py` and
`resolve_employer_buildings.py`, and replace `src/scripts/stl_gazetteer.py`.

### Scheduled harvesting with GitHub Actions

`.github/workflows/harvest-jobs.yml` and `discover-company-sites.yml` run the scripts on GitHub.
They are manual-only (the "Run workflow" button on the Actions tab), so a fork does not fail on a
timer. They need the repository secrets `SUPABASE_URL` and `SUPABASE_SECRET_KEY`;
`MAPBOX_ACCESS_TOKEN` is optional.

To turn a schedule back on, add a `schedule` block under `on:` in the workflow file, next to
`workflow_dispatch`. The original timings are in a comment at the top of each file:

```yaml
on:
  schedule:
    - cron: "17 * * * *" # every hour, at minute 17
  workflow_dispatch:
```

## Optional map keys

| Variable | Effect |
| --- | --- |
| `NEXT_PUBLIC_MAPBOX_ACCESS_TOKEN` | Mapbox satellite imagery in the fly view and Mapbox place search. Required for `/map`. Without it the fly view uses Esri imagery and the place search uses the ArcGIS geocoder. |
| `NEXT_PUBLIC_GOOGLE_MAPS_API_KEY` | Google Photorealistic 3D Tiles in the fly view, in place of satellite ground with extruded buildings. |

## Services the browser contacts

No account is needed for any of these, but they are other people's servers, each with its own terms
and limits. Check them before putting a copy of JobMap on the public internet.

- `tiles.openfreemap.org`: base map, building shapes, and the illustrated ground and trees of the 3D view.
- `server.arcgisonline.com`: ground imagery and street map in the fly view.
- `geocode.arcgis.com`: the "Near:" and "Fly to" place search.
- `icons.duckduckgo.com`: company logos, for jobs without a `logo_url`.
- Google Fonts: two fonts, downloaded while building, not by the browser.

`npm run jobs:collect` (not the browser) contacts the job-board APIs of the employers in
`scripts/stl-employers.json` (Greenhouse, Lever, Ashby, SmartRecruiters, Workday) and
`geocode.arcgis.com`.

## 3D view controls

| Key | Action |
| --- | --- |
| 1 / 2 / 3 / 4 | Fly / drive / bike / walk |
| ↑ ↓ / ← → | Pitch / roll (flying); go, brake and turn (on the ground) |
| A D / W S | Rudder / throttle (flying); turn / go and brake (on the ground) |
| T | Light: golden hour, dusk, night, day |
| G | Ground: illustrated map, satellite photos, street map |
| Click a pin, or E | Open the jobs at the nearest hiring building |
| M, or click the corner map | Full-screen map of all jobs with a list; "Fly here" moves the plane to a place |
| Space | Hold / resume the flight |
| C / R | Change camera / start again above the current spot |

The on-screen − / + buttons change speed too. The plane is kept between about 200 ft and 2,500 ft
above the ground.

## Layout

- `data/sample-jobs.json`: the bundled sample jobs.
- `src/lib/region.ts`: the region (name, centre, radius).
- `src/lib/regionJobs.ts`: loads the jobs, from the jobs file or from Supabase.
  `src/app/api/jobs/route.ts` serves the jobs file.
- `src/lib/supabase.ts`: the optional Supabase client; `null` unless both variables are set.
- `src/components/explore/`: the jobs map page (`JobExplorer.tsx`) and its MapLibre map (`ExploreMap.tsx`).
- `src/components/jobs/PlaceCard.tsx`: the job card shared by the map and the fly view.
- `src/lib/places.ts` (jobs grouped by building), `jobFilters.ts`, `tracker.ts` (saved / applied).
- `src/lib/flight/`: the three.js 3D view: `engine.ts` (flying, driving, cycling, walking, light presets),
  `world.ts` (ground and buildings), `illustratedGround.ts` (the drawn map ground),
  `buildingStreamer.ts` (buildings with windows, and trees from `trees.ts`), `vehicles.ts` (car, bike and
  walker), `jobs.ts` (beams, pins and posting boards). `src/components/flight/` holds its HUD and corner map.
- `src/app/map`, `src/components/jobmap/`, `src/components/MapView.tsx`: the classic Mapbox view.
- `src/app/admin`, `src/app/api/admin/`: the admin page and its API.
- `src/scripts/`: Python harvester and helpers. `supabase/migrations/`: database schema.

This project uses Next.js 16; `AGENTS.md` points to the framework's bundled documentation.

## What works, what does not, what was not tested

Checked on Linux with Node 22, from a fresh clone, with no environment variables set:

- Install, `typecheck` and `build` finish without errors.
- `/` loads and lists the 70 sample jobs; the job-type filter narrows the list and is written to the URL.
- Clicking a job opens the card for its building; the listing links point at the job's
  `application_url`, and Save and Mark applied update the counters and `localStorage`.
- `/fly` starts and reports "70 jobs in 17 places".
- `/admin` and `/map` show a note that says what they need. `/api/admin/users` answers 503 with the same explanation.
- No request goes to Supabase from any of the four pages.
- The four pages also open in `dev` mode.
- With a jobs file of its own and the region set to Chicago, the titles, header, job list and the fly
  view's job count followed; remote jobs and jobs without coordinates were left out.

Known gaps:

- The test machine could not reach the map tile servers. With a blank stand-in map style the job
  dots were drawn and the list followed the map view, but the real base map, the fly view's ground
  and buildings, place search and company logos were not seen working there. Flying itself (steering,
  opening a pin) was not exercised either.
- The Supabase path was not run: the SQL has not been applied to a fresh project, and the harvester,
  the workflows and the signed-in admin page were not exercised.
- `/map` was not run with a Mapbox token, and the Google 3D Tiles option was not run with a key.
- A region other than St. Louis was tried only as far as described above, without a base map.
- There is no automated test for the web app. `python -m unittest discover -s src/scripts -p "test_*.py"`
  runs the tests for the harvester's geocoding fallback.
- The fly view needs WebGL and is steered from the keyboard.
