import { isActiveJob, mapSupabaseJob } from "@/lib/jobs";
import { supabase } from "@/lib/supabase";
import type { Job } from "@/types";

/** Box around the 50-mile St. Louis launch radius; the RPC enforces the exact circle. */
const REGION = { min_lng: -91.14, min_lat: 37.904, max_lng: -89.26, max_lat: 39.35 };
const PAGE_SIZE = 1000;
// Descriptions are left out on purpose: they are ~1.8 MB in total and every job links out to its listing.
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

/** Every active, non-remote job inside the launch region. */
export async function loadRegionJobs(signal?: AbortSignal): Promise<Job[]> {
  const [rows, firstSeen] = await Promise.all([loadRows(signal), loadFirstSeen(signal)]);
  return rows
    .map((row, index) => {
      const job = mapSupabaseJob(row, index);
      if (!job) return null;
      const low = Number(row.salary_min);
      const high = Number(row.salary_max);
      if (low > 0) job.payMin = low;
      if (high > 0) job.payMax = high;
      // The harvester stores pay as yearly bounds; the free-text salary column is usually empty.
      if (!job.salary) job.salary = payLabel(job.payMin, job.payMax);
      job.postedAt = firstSeen.get(job.id);
      return job;
    })
    .filter((job): job is Job => job !== null && isActiveJob(job));
}

async function loadRows(signal?: AbortSignal): Promise<Record<string, unknown>[]> {
  const rows: Record<string, unknown>[] = [];
  for (let offset = 0; ; offset += PAGE_SIZE) {
    let query = supabase
      .rpc("get_jobs_in_viewport", REGION)
      .select(COLUMNS)
      .order("id", { ascending: true })
      .range(offset, offset + PAGE_SIZE - 1);
    if (signal) query = query.abortSignal(signal);
    const { data, error } = await query;
    if (error) throw new Error(error.message);
    const page = (data ?? []) as unknown as Record<string, unknown>[];
    rows.push(...page);
    if (page.length < PAGE_SIZE) break;
  }
  return rows;
}

/** The viewport RPC does not return created_at, so read it straight from the (publicly readable) table. */
async function loadFirstSeen(signal?: AbortSignal): Promise<Map<string, string>> {
  const firstSeen = new Map<string, string>();
  for (let offset = 0; ; offset += PAGE_SIZE) {
    let query = supabase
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
