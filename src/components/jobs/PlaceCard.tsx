"use client";

import { useState } from "react";
import { Bookmark, CheckCircle2, ExternalLink, MapPin, Navigation, Plane, X } from "lucide-react";
import type { JobPlace } from "@/lib/places";
import { isNewJob, postedLabel } from "@/lib/jobFilters";
import { getJobApplicationLink } from "@/lib/jobs";
import { trackSignedInEvent } from "@/lib/analytics";
import { setJobStatus, useTracker } from "@/lib/tracker";
import { cn } from "@/lib/utils";
import type { Job } from "@/types";

/** "indeed.com" → "Indeed": says where the link goes before the click. */
function listingSource(job: Job): string {
  if (!job.application_url) return "Search";
  try {
    const host = new URL(job.application_url).hostname.replace(/^www\./, "");
    const name = host.split(".").slice(-2, -1)[0] ?? host;
    return name.charAt(0).toUpperCase() + name.slice(1);
  } catch {
    return "Listing";
  }
}

function JobRow({ job, showCompany }: { job: Job; showCompany: boolean }) {
  const tracked = useTracker()[job.id];
  const [askApplied, setAskApplied] = useState(false);
  const saved = tracked?.status === "saved";
  const applied = tracked?.status === "applied";
  const meta = [showCompany ? job.company : "", job.salary, job.jobType, job.jobFunction].filter(Boolean).join(" · ");
  const posted = postedLabel(job.postedAt);

  return (
    <li className={cn("rounded-2xl border p-3 transition", applied ? "border-emerald-300 bg-emerald-50/60" : "border-slate-200")}>
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold leading-snug text-slate-900">{job.title}</p>
          {meta && <p className="mt-0.5 text-xs text-slate-600">{meta}</p>}
          <p className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-500">
            {isNewJob(job) && <span className="rounded-full bg-blue-100 px-1.5 py-px font-bold text-blue-700">New</span>}
            {posted && <span>Added {posted}</span>}
            {job.workType === "Hybrid" && <span className="rounded-full bg-slate-100 px-1.5 py-px font-semibold">Hybrid</span>}
          </p>
        </div>
        <button
          type="button"
          onClick={() => setJobStatus(job.id, saved ? null : "saved")}
          disabled={applied}
          aria-pressed={saved}
          aria-label={saved ? "Remove from saved" : "Save job"}
          title={applied ? "Already marked applied" : saved ? "Remove from saved" : "Save job"}
          className={cn(
            "rounded-lg p-1.5 transition disabled:opacity-30",
            saved ? "bg-amber-100 text-amber-600" : "text-slate-400 hover:bg-slate-100 hover:text-slate-700",
          )}
        >
          <Bookmark className="size-4" fill={saved ? "currentColor" : "none"} />
        </button>
      </div>

      <div className="mt-2.5 flex items-center gap-2">
        <a
          href={getJobApplicationLink(job)}
          target="_blank"
          rel="noopener noreferrer"
          onClick={() => {
            void trackSignedInEvent("job_apply_click");
            if (!applied) setAskApplied(true);
          }}
          className="flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-blue-600 px-3 py-2 text-xs font-bold text-white transition hover:bg-blue-700"
        >
          View on {listingSource(job)} <ExternalLink className="size-3.5" />
        </a>
        <button
          type="button"
          onClick={() => {
            setJobStatus(job.id, applied ? null : "applied");
            setAskApplied(false);
          }}
          aria-pressed={applied}
          className={cn(
            "flex items-center gap-1 rounded-xl border px-3 py-2 text-xs font-bold transition",
            applied
              ? "border-emerald-500 bg-emerald-500 text-white hover:bg-emerald-600"
              : "border-slate-200 text-slate-700 hover:border-emerald-400 hover:text-emerald-700",
          )}
        >
          <CheckCircle2 className="size-3.5" /> {applied ? "Applied" : "Mark applied"}
        </button>
      </div>
      {askApplied && !applied && (
        <p className="mt-2 flex items-center justify-between gap-2 rounded-xl bg-blue-50 px-3 py-2 text-xs text-blue-900">
          Did you apply?
          <button
            type="button"
            onClick={() => {
              setJobStatus(job.id, "applied");
              setAskApplied(false);
            }}
            className="font-bold underline"
          >
            Yes, mark applied
          </button>
        </p>
      )}
    </li>
  );
}

export interface PlaceCardProps {
  place: JobPlace;
  /** The jobs to list (already filtered); the rest are offered behind "Show all". */
  jobs: Job[];
  onClose: () => void;
  onFlyHere?: () => void;
  className?: string;
}

/** Everything hiring at one workplace (or one city-level area), with links out to each listing. */
export default function PlaceCard({ place, jobs, onClose, onFlyHere, className }: PlaceCardProps) {
  const [showAll, setShowAll] = useState(false);
  const shown = showAll ? place.jobs : jobs;
  const hidden = place.jobs.length - jobs.length;
  const companies = place.companies
    .map((company) => ({ ...company, jobs: company.jobs.filter((job) => shown.includes(job)) }))
    .filter((company) => company.jobs.length > 0);
  const title = place.kind === "area" ? `Around ${place.label}` : place.companies.length === 1 ? place.companies[0].name : place.label;
  const precision = place.jobs[0]?.locationPrecision;
  const [lng, lat] = place.lngLat;

  return (
    <section
      aria-label={`Jobs at ${title}`}
      className={cn("flex flex-col rounded-3xl border border-slate-200 bg-white font-sans text-slate-900 shadow-2xl", className)}
    >
      <header className="flex items-start justify-between gap-2 border-b border-slate-200 p-4 pb-3">
        <div className="min-w-0">
          <h2 className="text-base font-bold leading-snug">{title}</h2>
          <p className="mt-0.5 flex items-start gap-1 text-xs text-slate-500">
            <MapPin className="mt-px size-3 shrink-0" />
            <span>{place.kind === "area" ? "Exact building not listed" : place.label}</span>
          </p>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {place.kind === "building" && (
              <a
                href={`https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}`}
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-center gap-1 rounded-lg border border-slate-200 px-2 py-1 text-[11px] font-bold text-slate-700 hover:bg-slate-50"
              >
                <Navigation className="size-3" /> Directions
              </a>
            )}
            {onFlyHere && (
              <button
                type="button"
                onClick={onFlyHere}
                className="flex items-center gap-1 rounded-lg border border-slate-200 px-2 py-1 text-[11px] font-bold text-slate-700 hover:bg-slate-50"
              >
                <Plane className="size-3" /> Fly here
              </button>
            )}
            {place.kind === "building" && precision && precision !== "approximate" && (
              <span className="rounded-lg bg-slate-100 px-2 py-1 text-[11px] font-semibold text-slate-600">
                {precision === "building" ? "Verified building" : "Employer site"}
              </span>
            )}
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close (Esc)"
          title="Close (Esc)"
          className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
        >
          <X className="size-4" />
        </button>
      </header>

      <div className="job-scrollbar flex-1 overflow-y-auto p-4 pt-3">
        <p className="mb-2 text-[11px] font-bold uppercase tracking-wider text-slate-500">
          {shown.length} job{shown.length === 1 ? "" : "s"} here
        </p>
        {place.kind === "area" && (
          <p className="mb-3 rounded-xl bg-purple-50 px-3 py-2 text-[11px] leading-4 text-purple-900">
            These listings only name the city, so they are shown for the area instead of a building.
          </p>
        )}
        {companies.map((company) => (
          <div key={company.name} className="mb-4 last:mb-0">
            {companies.length > 1 && (
              <p className="mb-1.5 text-xs font-bold text-slate-700">
                {company.name} <span className="font-medium text-slate-400">· {company.jobs.length}</span>
              </p>
            )}
            <ul className="flex flex-col gap-2">
              {company.jobs.map((job) => (
                <JobRow key={job.id} job={job} showCompany={place.kind === "area"} />
              ))}
            </ul>
          </div>
        ))}
        {hidden > 0 && (
          <button
            type="button"
            onClick={() => setShowAll((all) => !all)}
            className="mt-3 w-full rounded-xl border border-dashed border-slate-300 py-2 text-xs font-semibold text-slate-600 hover:bg-slate-50"
          >
            {showAll ? "Only show jobs that match your filters" : `Show ${hidden} more job${hidden === 1 ? "" : "s"} here that don't match your filters`}
          </button>
        )}
      </div>
    </section>
  );
}
