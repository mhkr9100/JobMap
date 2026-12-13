import type { Metadata } from "next";
import FlightGame from "@/components/flight/FlightGame";
import { REGION_NAME } from "@/lib/region";

export const metadata: Metadata = {
  title: `JobMap — ${REGION_NAME} in 3D`,
};

export default function FlyPage() {
  return <FlightGame />;
}
