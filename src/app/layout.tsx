import type { Metadata, Viewport } from "next";
import { Barlow_Condensed, Geist } from "next/font/google";
import { REGION_NAME } from "@/lib/region";
import "./globals.css";

const geist = Geist({ subsets: ["latin"], variable: "--font-geist-sans" });
/** Condensed display face for the fly view's HUD and posting boards. */
const display = Barlow_Condensed({ subsets: ["latin"], weight: ["600", "700", "800"], style: ["normal", "italic"], variable: "--font-display" });

export const metadata: Metadata = {
  title: `JobMap — ${REGION_NAME} jobs on a map`,
  description: `On-site and hybrid jobs around ${REGION_NAME}, on the building where the work happens. Filter by pay, job type and date, and save the ones you like.`,
  applicationName: "JobMap",
  robots: { index: false, follow: false },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 1,
  userScalable: false,
  themeColor: "#0f172a",
};

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body className={`${geist.variable} ${display.variable} font-sans`}>{children}</body>
    </html>
  );
}
