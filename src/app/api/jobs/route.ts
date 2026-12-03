import { readFile } from "node:fs/promises";
import path from "node:path";
import { NextResponse } from "next/server";

export const runtime = "nodejs";
// Read the file on every request, so an edited file shows up on the next page load.
export const dynamic = "force-dynamic";

const SAMPLE_FILE = "sample-jobs.json";

/**
 * The local jobs file: data/sample-jobs.json, or the file in data/ named by
 * JOBS_FILE (for example JOBS_FILE=my-jobs.json reads data/my-jobs.json).
 * The file is a JSON array of jobs, or an object with a "jobs" array.
 */
export async function GET() {
  const configured = process.env.JOBS_FILE?.trim();
  // Only the file name is used, so the route never reads outside data/.
  const name = path.basename(configured || SAMPLE_FILE);
  try {
    const parsed: unknown = JSON.parse(await readFile(path.join(process.cwd(), "data", name), "utf8"));
    const jobs = Array.isArray(parsed) ? parsed : (parsed as { jobs?: unknown } | null)?.jobs;
    if (!Array.isArray(jobs)) {
      return NextResponse.json({ error: `data/${name} must be a JSON array of jobs, or an object with a "jobs" array.` }, { status: 500 });
    }
    return NextResponse.json({ jobs, sample: !configured });
  } catch (error) {
    const reason = error instanceof SyntaxError ? "is not valid JSON" : "could not be read";
    return NextResponse.json({ error: `The jobs file data/${name} ${reason}.` }, { status: 500 });
  }
}
