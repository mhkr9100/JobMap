import type { SupabaseClient } from "@supabase/supabase-js";
import { isActiveJob, mapSupabaseJob } from "@/lib/jobs";
import { REGION_BBOX } from "@/lib/region";
import { supabase } from "@/lib/supabase";
import type { Job } from "@/types";

type Row = Record<string, unknown>;

const DAY_MS = 86_400_000;
const PAGE_SIZE = 1000;
// Descriptions are left out on purpose: they are large and every job links out to its listing.
const COLUMNS = [
  "id",
  "company",
  "title",
  "location_label",
  "coords",
  "status",
  "salary",
  "salary_min",
  "salary_max",
  "workType",
  "job_function",
  "industry",
  "job_type",
  "experience_level",
  "application_url",
  "location_precision",
  "organization_id",
  "site_id",
  "logo_url",
].join(",");

/** Where the jobs on screen came from; set by the last successful `loadRegionJobs`. */
export type JobSource = "sample" | "file" | "supabase" | "mixed";
let lastSource: JobSource | null = null;
export const lastJobSource = (): JobSource | null => lastSource;

/**
 * Every active, non-remote job to show.
 *
 * Default: the local JSON file served by /api/jobs (data/sample-jobs.json unless
 * JOBS_FILE points elsewhere), with no account and no database. When your own Supabase
 * project is configured its jobs are shown too: together with a jobs file of your own
 * (e.g. the live job-board file from `npm run jobs:collect`), or alone when only the
 * bundled sample would be left. The same job in both (same company and title) is shown once.
 */
export async function loadRegionJobs(signal?: AbortSignal): Promise<Job[]> {
  const now = Date.now();
  let rows: Row[];
  let source: JobSource;
  if (supabase) {
    const [db, local] = await Promise.allSettled([loadSupabaseRows(supabase, signal), loadLocalRows(signal)]);
    const fileRows = local.status === "fulfilled" && !local.value.sample ? local.value.rows.map((row) => normalizeLocalRow(row, now)) : [];
    if (db.status === "rejected" && !fileRows.length) throw db.reason;
    const dbRows = db.status === "fulfilled" ? db.value : [];
    rows = dedupe([...fileRows, ...dbRows]);
    source = dbRows.length && fileRows.length ? "mixed" : dbRows.length ? "supabase" : "file";
  } else {
    const local = await loadLocalRows(signal);
    rows = local.rows.map((row) => normalizeLocalRow(row, now));
    source = local.sample ? "sample" : "file";
  }
  const jobs = rows
    .map((row, index) => {
      const job = mapSupabaseJob(row, index);
      if (!job) return null;
      const low = Number(row.salary_min);
      const high = Number(row.salary_max);
      if (low > 0) job.payMin = low;
      if (high > 0) job.payMax = high;
      // Pay is stored as yearly bounds; the free-text salary field is usually empty.
      if (!job.salary) job.salary = payLabel(job.payMin, job.payMax);
      if (typeof row.created_at === "string" && row.created_at) job.postedAt = row.created_at;
      return job;
    })
    .filter((job): job is Job => job !== null && isActiveJob(job));
  lastSource = source;
  return jobs;
}

/** First row wins for the same company + title (the file comes first: it is the fresher source). */
function dedupe(rows: Row[]): Row[] {
  const seen = new Set<string>();
  return rows.filter((row) => {
    const key = `${String(row.company ?? "").trim().toLowerCase()}|${String(row.title ?? "").trim().toLowerCase()}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// ---- Local file (default) ----

async function loadLocalRows(signal?: AbortSignal): Promise<{ rows: Row[]; sample: boolean }> {
  const response = await fetch("/api/jobs", { signal, cache: "no-store" });
  const body = (await response.json().catch(() => null)) as { jobs?: unknown; sample?: unknown; error?: unknown } | null;
  if (!response.ok || !body || !Array.isArray(body.jobs)) {
    throw new Error(typeof body?.error === "string" ? body.error : `the jobs file could not be read (HTTP ${response.status})`);
  }
  const rows = body.jobs.filter((row): row is Row => !!row && typeof row === "object" && !Array.isArray(row));
  return { rows, sample: body.sample === true };
}

/**
 * Bring a row of the local file to the shape of a database row (see README, "Jobs file").
 * Accepts `lat` + `lng` in place of `coords`, and `posted_at` (ISO date) or
 * `posted_days_ago` (number) for the posting date.
 */
function normalizeLocalRow(row: Row, now: number): Row {
  const next: Row = { ...row };
  if (!Array.isArray(row.coords) && row.lat != null && row.lng != null) {
    const lng = Number(row.lng);
    const lat = Number(row.lat);
    if (Number.isFinite(lng) && Number.isFinite(lat)) next.coords = [lng, lat];
  }
  // A file with exact coordinates describes buildings unless it says otherwise.
  if (row.location_precision == null) next.location_precision = "building";
  const daysAgo = Number(row.posted_days_ago);
  if (typeof row.posted_at === "string" && row.posted_at) next.created_at = row.posted_at;
  else if (row.posted_days_ago != null && Number.isFinite(daysAgo)) next.created_at = new Date(now - daysAgo * DAY_MS).toISOString();
  return next;
}

// ---- Your own Supabase project (optional) ----

async function loadSupabaseRows(client: SupabaseClient, signal?: AbortSignal): Promise<Row[]> {
  const [rows, firstSeen] = await Promise.all([loadViewportRows(client, signal), loadFirstSeen(client, signal)]);
  return rows.map((row) => ({ ...row, created_at: firstSeen.get(String(row.id)) }));
}

/** The RPC takes a box; the SQL function itself decides which jobs inside it are returned. */
async function loadViewportRows(client: SupabaseClient, signal?: AbortSignal): Promise<Row[]> {
  const box = {
    min_lng: REGION_BBOX.minLng,
    min_lat: REGION_BBOX.minLat,
    max_lng: REGION_BBOX.maxLng,
    max_lat: REGION_BBOX.maxLat,
  };
  const rows: Row[] = [];
  for (let offset = 0; ; offset += PAGE_SIZE) {
    let query = client
      .rpc("get_jobs_in_viewport", box)
      .select(COLUMNS)
      .order("id", { ascending: true })
      .range(offset, offset + PAGE_SIZE - 1);
    if (signal) query = query.abortSignal(signal);
    const { data, error } = await query;
    if (error) throw new Error(error.message);
    const page = (data ?? []) as unknown as Row[];
    rows.push(...page);
    if (page.length < PAGE_SIZE) break;
  }
  return rows;
}

/** The viewport RPC does not return created_at, so read it straight from the (publicly readable) table. */
async function loadFirstSeen(client: SupabaseClient, signal?: AbortSignal): Promise<Map<string, string>> {
  const firstSeen = new Map<string, string>();
  for (let offset = 0; ; offset += PAGE_SIZE) {
    let query = client
      .from("jobs")
      .select("id,created_at")
      .order("id", { ascending: true })
      .range(offset, offset + PAGE_SIZE - 1);
    if (signal) query = query.abortSignal(signal);
    const { data, error } = await query;
    // Dates are a nice-to-have: without them the jobs still load, just without "posted" info.
    if (error) return firstSeen;
    for (const row of data ?? []) firstSeen.set(String(row.id), String(row.created_at));
    if ((data ?? []).length < PAGE_SIZE) break;
  }
  return firstSeen;
}

/** "$52k–$68k/yr" from yearly bounds, or "" when the listing gave no pay. */
function payLabel(low = 0, high = 0): string {
  const thousands = (amount: number) => `$${Math.round(amount / 1000)}k`;
  if (!(low > 0) && !(high > 0)) return "";
  if (low > 0 && high > 0 && thousands(low) !== thousands(high)) return `${thousands(low)}–${thousands(high)}/yr`;
  return `${thousands(low > 0 ? low : high)}/yr`;
}
