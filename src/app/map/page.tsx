import type { Metadata } from "next";
import JobTracker from "@/components/jobmap/job-tracker";

export const metadata: Metadata = {
  title: "JobMap — Classic map",
};

/** The original Mapbox map view; needs a valid NEXT_PUBLIC_MAPBOX_ACCESS_TOKEN. */
export default function MapPage() {
  return <JobTracker />;
}
