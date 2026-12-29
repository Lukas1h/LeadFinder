import { Download } from "lucide-react";
import { Button } from "@/components/ui/button";

export function PhotoGrid({ galleryToken, names, downloadHref }: { galleryToken: string; names: string[]; downloadHref: string }) {
  const url = (name: string, size: string) =>
    `/api/gallery/${galleryToken}/thumbnail?name=${encodeURIComponent(name)}&size=${size}`;
  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <span className="text-sm text-muted-foreground">{names.length} photos · MLS ready</span>
        <Button variant="outline" asChild>
          <a href={downloadHref}>
            <Download /> Download all
          </a>
        </Button>
      </div>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
        {names.map((name) => (
          <a
            key={name}
            href={url(name, "w2048h1536")}
            target="_blank"
            rel="noopener noreferrer"
            className="block aspect-[3/2] overflow-hidden rounded-md bg-muted ring-1 ring-foreground/5"
          >
            {/* eslint-disable-next-line @next/next/no-img-element -- proxied Dropbox photo */}
            <img src={url(name, "w640h480")} alt={name} loading="lazy" className="size-full object-cover transition-opacity hover:opacity-90" />
          </a>
        ))}
      </div>
    </div>
  );
}
