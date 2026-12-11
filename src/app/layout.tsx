import type { Metadata } from "next";
import "./globals.css";
import { SiteHeader, SiteFooter } from "./ui";

export const metadata: Metadata = {
  title: "SCANTY MARKET | Ghana's digital marketplace",
  description: "Discover trusted digital products, tools and learning resources from creators in Ghana and beyond.",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="en"><body><SiteHeader />{children}<SiteFooter /></body></html>;
}
