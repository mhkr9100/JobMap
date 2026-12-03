import type { Job } from "@/types";
import { companyLogoUrl } from "@/lib/jobs";
import { toLocal } from "@/lib/flight/geo";
import { REGION_NAME } from "@/lib/region";

/**
 * Jobs grouped by where the work happens: one workplace (an exact building or
 * employer site) or one city-level area for listings that only name a city.
 * Shared by the jobs map and the flight mode; no three.js or DOM in here.
 */

export interface JobCompany {
  name: string;
  logo: string | null;
  jobs: Job[];
}

export interface JobPlace {
  id: string;
  kind: "building" | "area";
  lngLat: [number, number];
  /** Flight-world metres (east / south of the region centre). */
  x: number;
  z: number;
  label: string;
  companies: JobCompany[];
  jobs: Job[];
}

function areaLabel(label: string): string {
  return label.replace(/,\s*(USA|United States)$/i, "").trim() || `${REGION_NAME} area`;
}

/** Group jobs into workplaces (~10 m) and city-level areas (~100 m). */
export function groupJobPlaces(jobs: Job[]): JobPlace[] {
  const byKey = new Map<string, JobPlace>();
  for (const job of jobs) {
    const area = !job.locationPrecision || job.locationPrecision === "approximate";
    const [lng, lat] = job.coords;
    const key = area ? `a:${lng.toFixed(3)},${lat.toFixed(3)}` : `b:${lng.toFixed(4)},${lat.toFixed(4)}`;
    let place = byKey.get(key);
    if (!place) {
      const { x, z } = toLocal(lat, lng);
      place = {
        id: key,
        kind: area ? "area" : "building",
        lngLat: [lng, lat],
        x,
        z,
        label: area ? areaLabel(job.location_label) : job.location_label,
        companies: [],
        jobs: [],
      };
      byKey.set(key, place);
    }
    place.jobs.push(job);
    const name = job.company.toLowerCase();
    let company = place.companies.find((c) => c.name.toLowerCase() === name);
    if (!company) {
      company = { name: job.company, logo: job.logoUrl ?? companyLogoUrl(job.company, job.application_url), jobs: [] };
      place.companies.push(company);
    }
    company.jobs.push(job);
  }
  for (const place of byKey.values()) {
    place.companies.sort((a, b) => b.jobs.length - a.jobs.length || a.name.localeCompare(b.name));
  }
  return [...byKey.values()];
}

/** Every whitespace-separated term must appear in the title, company, function, or industry. */
export function matchesQuery(job: Job, terms: string[]): boolean {
  if (terms.length === 0) return true;
  const haystack = `${job.title} ${job.company} ${job.jobFunction ?? ""} ${job.industry ?? ""}`.toLowerCase();
  return terms.every((term) => haystack.includes(term));
}

export function placeName(place: JobPlace): string {
  if (place.kind === "area") return `Around ${place.label}`;
  const [first, ...rest] = place.companies;
  return rest.length ? `${first.name} +${rest.length}` : first.name;
}

export function placeSubtitle(place: JobPlace, matches: Job[]): string {
  if (place.kind === "area") return `${matches.length} job${matches.length === 1 ? "" : "s"} · building not listed`;
  const first = matches[0]?.title ?? "";
  return matches.length > 1 ? `${first} +${matches.length - 1} more` : first;
}
