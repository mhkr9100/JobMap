import type { Metadata } from "next";
import FlightGame from "@/components/flight/FlightGame";

export const metadata: Metadata = {
  title: "JobMap — Fly over St. Louis jobs",
};

export default function FlyPage() {
  return <FlightGame />;
}
