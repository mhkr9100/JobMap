import type { Job } from "@/types";
import { matchesQuery } from "@/lib/places";

/** What a job seeker can narrow the map down to. Every field is also a URL parameter, so a search can be shared. */
export interface JobFilters {
  query: string;
  /** Job function, e.g. "Nursing"; "" = all. */
  category: string;
  /** "Full-time" | "Part-time" | "Contract"; empty = any. */
  types: string[];
  /** Yearly minimum in dollars; 0 = any, 1 = "only jobs that state pay". */
  minPay: number;
  /** Days since JobMap first saw the listing; 0 = any time. */
  postedWithin: number;
  /** Only jobs in the shortlist. */
  list: "all" | "saved" | "applied";
}

export const DEFAULT_FILTERS: JobFilters = {
  query: "",
  category: "",
  types: [],
  minPay: 0,
  postedWithin: 0,
  list: "all",
};

export const JOB_TYPES = ["Full-time", "Part-time", "Contract"];
export const PAY_OPTIONS: [number, string][] = [
  [0, "Any pay"],
  [1, "Shows pay"],
  [40_000, "$40k+"],
  [60_000, "$60k+"],
  [80_000, "$80k+"],
  [100_000, "$100k+"],
];
export const POSTED_OPTIONS: [number, string][] = [
  [0, "Any time"],
  [1, "Past 24 hours"],
  [3, "Past 3 days"],
  [7, "Past week"],
  [14, "Past 2 weeks"],
];

const DAY_MS = 86_400_000;

export function countActiveFilters(filters: JobFilters): number {
  return (
    (filters.category ? 1 : 0) +
    (filters.types.length ? 1 : 0) +
    (filters.minPay ? 1 : 0) +
    (filters.postedWithin ? 1 : 0) +
    (filters.list !== "all" ? 1 : 0)
  );
}

/** Top-paying end of a job's range, or 0 when no pay is stated. */
export function jobPay(job: Job): number {
  return job.payMax ?? job.payMin ?? 0;
}

export function filterJobs(
  jobs: Job[],
  filters: JobFilters,
  tracked: Readonly<Record<string, { status: string }>>,
  now = Date.now(),
): Job[] {
  const terms = filters.query.toLowerCase().split(/\s+/).filter(Boolean);
  const types = new Set(filters.types);
  const since = filters.postedWithin ? now - filters.postedWithin * DAY_MS : 0;
  return jobs.filter((job) => {
    if (filters.list !== "all" && tracked[job.id]?.status !== filters.list) return false;
    if (filters.category && job.jobFunction !== filters.category) return false;
    if (types.size && !types.has(job.jobType ?? "")) return false;
    if (filters.minPay && jobPay(job) < filters.minPay) return false;
    if (since && (!job.postedAt || Date.parse(job.postedAt) < since)) return false;
    return matchesQuery(job, terms);
  });
}

export function filtersFromParams(params: URLSearchParams): JobFilters {
  const number = (key: string) => Math.max(0, Number(params.get(key)) || 0);
  const list = params.get("list");
  return {
    query: params.get("q") ?? "",
    category: params.get("category") ?? "",
    types: (params.get("type") ?? "").split(",").filter((type) => JOB_TYPES.includes(type)),
    minPay: number("pay"),
    postedWithin: number("posted"),
    list: list === "saved" || list === "applied" ? list : "all",
  };
}

export function filtersToParams(filters: JobFilters, params: URLSearchParams) {
  const set = (key: string, value: string) => (value ? params.set(key, value) : params.delete(key));
  set("q", filters.query.trim());
  set("category", filters.category);
  set("type", filters.types.join(","));
  set("pay", filters.minPay ? String(filters.minPay) : "");
  set("posted", filters.postedWithin ? String(filters.postedWithin) : "");
  set("list", filters.list === "all" ? "" : filters.list);
}

/** "today", "3 days ago", "2 weeks ago". */
export function postedLabel(iso: string | undefined, now = Date.now()): string {
  if (!iso) return "";
  const days = Math.floor((now - Date.parse(iso)) / DAY_MS);
  if (!Number.isFinite(days)) return "";
  if (days <= 0) return "today";
  if (days === 1) return "yesterday";
  if (days < 14) return `${days} days ago`;
  return `${Math.floor(days / 7)} weeks ago`;
}

export function isNewJob(job: Job, now = Date.now()): boolean {
  return !!job.postedAt && now - Date.parse(job.postedAt) < 3 * DAY_MS;
}
