import type { MetadataRoute } from "next";

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "LeadFinder",
    short_name: "LeadFinder",
    description: "New listings, ranked by how badly they need a photographer.",
    start_url: "/inbox",
    display: "standalone",
    background_color: "#111116",
    theme_color: "#111116",
    icons: [
      { src: "/icon-192.png", sizes: "192x192", type: "image/png" },
      { src: "/icon-512.png", sizes: "512x512", type: "image/png" },
    ],
  };
}
