import type { Metadata } from "next";
import Link from "next/link";
import JobTracker from "@/components/jobmap/job-tracker";

export const metadata: Metadata = {
  title: "JobMap — Classic map",
};

/** The earlier Mapbox map view. Mapbox GL cannot start without an access token, so without one this page only says so. */
export default function MapPage() {
  if (!process.env.NEXT_PUBLIC_MAPBOX_ACCESS_TOKEN) {
    return (
      <main className="min-h-screen bg-slate-950 px-5 py-10 text-white">
        <section className="mx-auto max-w-2xl">
          <p className="text-xs font-semibold uppercase tracking-[0.25em] text-blue-300">JobMap</p>
          <h1 className="mt-2 text-3xl font-semibold">Classic map</h1>
          <p className="mt-6 rounded-2xl border border-white/10 bg-white/5 p-5 text-sm leading-6 text-slate-200">
            This older view needs your own Mapbox access token: set <code>NEXT_PUBLIC_MAPBOX_ACCESS_TOKEN</code> and
            rebuild. The{" "}
            <Link href="/" className="underline">
              main jobs map
            </Link>{" "}
            needs no key.
          </p>
        </section>
      </main>
    );
  }
  return <JobTracker />;
}
