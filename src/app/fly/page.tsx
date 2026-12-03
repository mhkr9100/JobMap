import type { Metadata } from "next";
import FlightGame from "@/components/flight/FlightGame";
import { REGION_NAME } from "@/lib/region";

export const metadata: Metadata = {
  title: `JobMap — Fly over ${REGION_NAME} jobs`,
};

export default function FlyPage() {
  return <FlightGame />;
}
