import { notFound } from "next/navigation";
import { after } from "next/server";
import type { Metadata } from "next";
import { CalendarDays, CheckCircle2, Clock, Download, ExternalLink, FileText, Image as ImageIcon, Sparkles } from "lucide-react";
import { loadDashboardBooking, touchDashboardView } from "@/lib/agentDashboard";
import type { DashboardBookingDetail } from "@/lib/agentDashboardTypes";
import { refreshTitusCheckout } from "@/lib/titus/service";
import { Badge } from "../Badge";
import { PhotoGrid } from "../PhotoGrid";
import { KitGrid } from "../KitGrid";
import { AddOns } from "../AddOns";
import { DeliveryCountdown } from "../DeliveryCountdown";
import { MlsLink } from "../MlsLink";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { DashTabs, ViewAll } from "../DashTabs";
import { formatDate } from "../ui";
import { PayAtCloseButton, PayAtCloseLink } from "../PayAtCloseButton";
import { TitusPrompt } from "@/components/titus/TitusPrompt";
import type { PaymentNotice } from "@/lib/titus/types";

type Params = { params: Promise<{ token: string; bookingId: string }> };

export async function generateMetadata({ params }: Params): Promise<Metadata> {
  const { token, bookingId } = await params;
  const b = await loadDashboardBooking(token, bookingId);
  return { title: b ? `${b.address} · Hahn Media` : "Hahn Media", robots: { index: false, follow: false } };
}

export default async function BookingPage({
  params,
  searchParams,
}: Params & { searchParams: Promise<{ titus?: string | string[] }> }) {
  const { token, bookingId } = await params;
  const titusReturned = (await searchParams).titus === "done";
  if (titusReturned) await refreshTitusCheckout(bookingId);
  const b = await loadDashboardBooking(token, bookingId, { titusReturned });
  if (!b) notFound();
  after(() => touchDashboardView(token));

  const notShot = b.stage === "tentative" || b.stage === "scheduled";
  const hasPhotos = !!b.galleryToken && b.photoNames.length > 0;
  const hasVideo = !!b.galleryToken && b.videoNames.length > 0;
  const hasKit = !!b.kit && b.kit.posts.length > 0;
  const hasAnyVideo = hasVideo || b.reels.length > 0;
  // The Overview's Video card offers the first ready YouTube link.
  const firstReadyLink = hasVideo ? b.videoNames.map((n) => b.videoLinks[n]).find((l) => l?.state === "ready") : undefined;
  const zip = (what: string) => `/api/a/${token}/${b.id}/download?what=${what}`;
  const sections = [
    { id: "overview", label: "Overview", show: true },
    { id: "photos", label: "Photos", show: true },
    { id: "video", label: "Video", show: hasAnyVideo },
    { id: "flyers", label: "Flyers", show: b.flyers.length > 0 },
    { id: "social", label: "Social", show: true },
    { id: "invoice", label: "Invoice", show: !!b.invoice },
    { id: "addons", label: "Add-ons", show: b.addOns.length > 0 },
  ].filter((s) => s.show);

  return (
    <div className="mx-auto w-full max-w-6xl px-4 pt-5 pb-24 md:px-8 md:pt-8">
      <header className="flex flex-col gap-1.5">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <h1 className="text-xl font-semibold tracking-tight md:text-2xl">{b.address}</h1>
          <Badge badge={b.badge} />
        </div>
        <p className="text-sm text-muted-foreground">
          {[b.cityLine, b.jobDate ? formatDate(b.jobDate) : null].filter(Boolean).join(" · ")}
        </p>
      </header>

      {notShot ? (
        <div className="mt-6 space-y-6">
          <DeliveryCountdown
            jobDate={b.jobDate}
            dateTentative={b.dateTentative}
            preferredDates={b.preferredDates}
            shot={false}
            delivered={hasPhotos}
            galleryHref={null}
          />
          {!b.jobDate && (
            <Card>
              <CardContent className="flex flex-col items-center gap-3 py-8 text-center">
                <div className="flex size-10 items-center justify-center rounded-lg border bg-muted/50">
                  <CalendarDays className="size-5 text-muted-foreground" />
                </div>
                <p className="max-w-sm text-sm text-muted-foreground">
                  Your shoot is booked. Photos will show up here the day after the shoot.
                </p>
              </CardContent>
            </Card>
          )}
          {b.included.length > 0 && (
            <ul className="space-y-1.5">
              {b.included.map((i) => (
                <li key={i.name} className="flex items-start gap-2 text-sm">
                  <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-emerald-600" />
                  <span>
                    <span className="font-medium">{i.name}</span>
                    <span className="text-muted-foreground"> · {i.note}</span>
                    <span className="font-medium text-emerald-700"> · Free</span>
                  </span>
                </li>
              ))}
            </ul>
          )}
          {b.addOns.length > 0 && (
            <section className="space-y-3">
              <div>
                <h2 className="text-sm font-medium">Add-ons</h2>
                <p className="text-sm text-muted-foreground">Add these to this listing.</p>
              </div>
              <AddOns token={token} bookingId={b.id} addOns={b.addOns} />
            </section>
          )}
        </div>
      ) : (
        <DashTabs defaultValue="overview" className="mt-6 gap-4">
          <div className="-mx-4 overflow-x-auto px-4 [scrollbar-width:none] md:mx-0 md:px-0">
            <TabsList className="w-max">
              {sections.map((s) => (
                <TabsTrigger key={s.id} value={s.id} className="px-3">
                  {s.label}
                </TabsTrigger>
              ))}
            </TabsList>
          </div>

          <TabsContent value="overview" className="space-y-4">
            <DeliveryCountdown
              jobDate={b.jobDate}
              dateTentative={b.dateTentative}
              shot
              delivered={hasPhotos}
              galleryHref={null}
              action={<ViewAll tab="photos" label="See photos" />}
            />
            {(hasPhotos || hasAnyVideo || hasKit) && (
              <Card>
                <CardContent className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                  <div>
                    <div className="text-sm font-medium">Everything for this listing</div>
                    <div className="text-sm text-muted-foreground">Photos, video and social posts in one zip.</div>
                  </div>
                  <Button size="lg" asChild>
                    <a href={zip("all")}>
                      <Download /> Download everything
                    </a>
                  </Button>
                </CardContent>
              </Card>
            )}
            <div className="grid gap-4 lg:grid-cols-2">
              <Card className="lg:col-span-2">
                <CardHeader>
                  <CardTitle>Photos</CardTitle>
                  <CardDescription>{hasPhotos ? `${b.photoNames.length} photos · MLS ready` : "Not ready yet"}</CardDescription>
                  {hasPhotos && (
                    <CardAction>
                      <ViewAll tab="photos" />
                    </CardAction>
                  )}
                </CardHeader>
                <CardContent>
                  {hasPhotos ? (
                    <div className="grid grid-cols-3 gap-2 sm:grid-cols-4 lg:grid-cols-6">
                      {b.photoNames.slice(0, 6).map((name, i) => (
                        <div key={name} className={`aspect-[3/2] overflow-hidden rounded-md bg-muted ring-1 ring-foreground/5 ${i >= 3 ? "hidden sm:block" : ""} ${i >= 4 ? "sm:hidden lg:block" : ""}`}>
                          {/* eslint-disable-next-line @next/next/no-img-element -- proxied Dropbox photo */}
                          <img
                            src={`/api/gallery/${b.galleryToken}/thumbnail?name=${encodeURIComponent(name)}&size=w640h480`}
                            alt=""
                            loading="lazy"
                            className="size-full object-cover"
                          />
                        </div>
                      ))}
                    </div>
                  ) : (
                    <Empty icon={<ImageIcon />} text={b.stage === "editing" ? "We’re editing your photos. They’ll be here by tomorrow." : "No photos yet."} />
                  )}
                </CardContent>
              </Card>

              <Card>
                <CardHeader>
                  <CardTitle>Social posts</CardTitle>
                  <CardDescription>{hasKit ? `${b.kit!.posts.length} posts and stories` : "Being made"}</CardDescription>
                  {hasKit && (
                    <CardAction>
                      <ViewAll tab="social" />
                    </CardAction>
                  )}
                </CardHeader>
                <CardContent>
                  {hasKit ? (
                    <div className="grid grid-cols-4 gap-2">
                      {b.kit!.posts
                        .filter((p) => p.format !== "story")
                        .slice(0, 4)
                        .map((p) => (
                          <div key={p.key} className="aspect-[4/5] overflow-hidden rounded-md bg-muted ring-1 ring-foreground/5">
                            {/* eslint-disable-next-line @next/next/no-img-element -- Blob image */}
                            <img src={p.imageUrl} alt="" loading="lazy" className="size-full object-cover" />
                          </div>
                        ))}
                    </div>
                  ) : (
                    <p className="text-sm text-muted-foreground">Your social posts are being made. We&rsquo;ll add them here.</p>
                  )}
                </CardContent>
              </Card>

              {hasAnyVideo && (
                <Card>
                  <CardHeader>
                    <CardTitle>Video</CardTitle>
                    <CardDescription>
                      {b.videoNames.length + b.reels.length} {b.videoNames.length + b.reels.length === 1 ? "video" : "videos"}
                    </CardDescription>
                    <CardAction>
                      <ViewAll tab="video" />
                    </CardAction>
                  </CardHeader>
                  <CardContent>
                    {/* eslint-disable-next-line @next/next/no-img-element -- poster frame */}
                    <img
                      src={
                        hasVideo
                          ? `/api/gallery/${b.galleryToken}/thumbnail?name=${encodeURIComponent(b.videoNames[0])}&size=w1024h768`
                          : (b.reels[0].poster ?? "")
                      }
                      alt=""
                      loading="lazy"
                      className="aspect-video w-full rounded-md bg-muted object-cover ring-1 ring-foreground/5"
                    />
                    {firstReadyLink && (
                      <div className="mt-3">
                        <MlsLink link={firstReadyLink} />
                      </div>
                    )}
                  </CardContent>
                </Card>
              )}

              {b.invoice && (
                <Card size="sm" className={hasAnyVideo ? "lg:col-span-2" : "self-start"}>
                  <CardContent className="flex items-center gap-3">
                    {b.invoice.paid ? (
                      <CheckCircle2 className="size-4 shrink-0 text-emerald-600" />
                    ) : (
                      <Clock className="size-4 shrink-0 text-amber-600" />
                    )}
                    <span className="min-w-0 flex-1 text-sm">
                      Invoice ${b.invoice.total.toLocaleString("en-US")} · {b.invoice.paid ? "Paid" : "Not paid yet"}
                    </span>
                    <ViewAll
                      tab="invoice"
                      label={!b.invoice.paid && (b.invoice.actions.payNow || b.invoice.actions.payAtClose) ? "Pay" : "View"}
                    />
                  </CardContent>
                </Card>
              )}
            </div>
          </TabsContent>

          <TabsContent value="photos">
            <Card>
              <CardHeader>
                <CardTitle>Photos</CardTitle>
              </CardHeader>
              <CardContent>
                {hasPhotos ? (
                  <PhotoGrid galleryToken={b.galleryToken!} names={b.photoNames} downloadHref={zip("photos")} />
                ) : (
                  <Empty icon={<ImageIcon />} text={b.stage === "editing" ? "We’re editing your photos. They’ll be here by tomorrow." : "No photos yet."} />
                )}
              </CardContent>
            </Card>
          </TabsContent>

          {hasAnyVideo && (
            <TabsContent value="video">
              <Card>
                <CardHeader>
                  <CardTitle>Video</CardTitle>
                </CardHeader>
                <CardContent>
                  <div className="grid gap-4 sm:grid-cols-2">
                    {hasVideo &&
                      b.videoNames.map((name) => {
                        const src = `/api/gallery/${b.galleryToken}/video?name=${encodeURIComponent(name)}`;
                        return (
                          <div key={name} className="space-y-2">
                            <video
                              controls
                              preload="metadata"
                              playsInline
                              src={`${src}#t=0.1`}
                              poster={`/api/gallery/${b.galleryToken}/thumbnail?name=${encodeURIComponent(name)}&size=w1024h768`}
                              className="aspect-video w-full rounded-md bg-black"
                            />
                            <div className="flex items-center justify-between gap-3">
                              <span className="min-w-0 truncate text-sm text-muted-foreground">{name.replace(/\.[^.]+$/, "")}</span>
                              <Button variant="outline" size="sm" asChild>
                                <a href={`${src}&download=1`}>
                                  <Download /> Download
                                </a>
                              </Button>
                            </div>
                            {b.videoLinks[name] && <MlsLink link={b.videoLinks[name]} />}
                          </div>
                        );
                      })}
                    {b.reels.map((r) => (
                      <div key={r.url} className="space-y-2">
                        <video
                          controls
                          preload="metadata"
                          playsInline
                          src={r.url}
                          poster={r.poster ?? undefined}
                          className="mx-auto aspect-[9/16] max-h-[70vh] rounded-md bg-black"
                        />
                        <Button variant="outline" size="sm" asChild>
                          <a href={r.url} download>
                            <Download /> Download reel
                          </a>
                        </Button>
                      </div>
                    ))}
                  </div>
                </CardContent>
              </Card>
            </TabsContent>
          )}

          {b.flyers.length > 0 && (
            <TabsContent value="flyers">
              <Card>
                <CardHeader>
                  <CardTitle>Flyers</CardTitle>
                </CardHeader>
                <CardContent>
                  <ul className="divide-y rounded-lg border">
                    {b.flyers.map((f) => (
                      <li key={f.url} className="flex items-center gap-3 px-3 py-2.5">
                        <FileText className="size-4 shrink-0 text-muted-foreground" />
                        <span className="min-w-0 flex-1 truncate text-sm">{f.name}</span>
                        <Button variant="outline" size="sm" asChild>
                          <a href={f.url} target="_blank" rel="noopener noreferrer" download>
                            <Download /> Download
                          </a>
                        </Button>
                      </li>
                    ))}
                  </ul>
                </CardContent>
              </Card>
            </TabsContent>
          )}

          <TabsContent value="social">
            <Card>
              <CardHeader>
                <CardTitle>Social posts</CardTitle>
                <CardDescription>Free with your shoot</CardDescription>
                {hasKit && (
                  <CardAction>
                    <Button variant="outline" size="sm" asChild>
                      <a href={zip("social")}>
                        <Download /> Download all
                      </a>
                    </Button>
                  </CardAction>
                )}
              </CardHeader>
              <CardContent>
                {hasKit ? (
                  <KitGrid token={token} mediaId={b.kit!.mediaId} posts={b.kit!.posts} address={b.address} />
                ) : (
                  <Empty icon={<Sparkles />} text="Your social posts are being made. We’ll add them here." />
                )}
              </CardContent>
            </Card>
          </TabsContent>

          {b.invoice && (
            <TabsContent value="invoice">
              <Invoice invoice={b.invoice} token={token} bookingId={b.id} address={b.address} badge={<Badge badge={b.badge} />} />
            </TabsContent>
          )}

          {b.addOns.length > 0 && (
            <TabsContent value="addons">
              <Card>
                <CardHeader>
                  <CardTitle>Add-ons</CardTitle>
                  <CardDescription>For this listing</CardDescription>
                </CardHeader>
                <CardContent>
                  <AddOns token={token} bookingId={b.id} addOns={b.addOns} />
                </CardContent>
              </Card>
            </TabsContent>
          )}
        </DashTabs>
      )}
    </div>
  );
}

function Empty({ icon, text }: { icon: React.ReactNode; text: string }) {
  return (
    <div className="flex flex-col items-center gap-3 rounded-lg border border-dashed px-6 py-12 text-center">
      <div className="flex size-10 items-center justify-center rounded-lg border bg-muted/50 text-muted-foreground [&_svg]:size-5">
        {icon}
      </div>
      <p className="max-w-xs text-sm text-muted-foreground">{text}</p>
    </div>
  );
}

const NOTICES: Record<PaymentNotice, string> = {
  processing: "Your pay-at-close payment is processing. This page updates when it's done.",
  under_review: "Your pay-at-close application is being reviewed. We'll update this page when it's done.",
  denied: "Pay at close isn't available for this invoice. You can still pay online.",
  returned: "Thanks! Your payment is being confirmed. This can take a minute; refresh to check.",
};

function Invoice({
  invoice,
  token,
  bookingId,
  address,
  badge,
}: {
  invoice: NonNullable<DashboardBookingDetail["invoice"]>;
  token: string;
  bookingId: string;
  address: string;
  badge: React.ReactNode;
}) {
  const total = `$${invoice.total.toLocaleString("en-US")}`;
  const { actions } = invoice;
  const paid = invoice.paid || actions.paid;
  const payAtClose = paid ? null : actions.payAtClose;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Invoice</CardTitle>
        <CardDescription>{address}</CardDescription>
        <CardAction>{badge}</CardAction>
      </CardHeader>
      <CardContent className="space-y-4">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b text-left text-xs text-muted-foreground">
              <th className="pb-2 font-medium">Item</th>
              <th className="pb-2 text-right font-medium">Amount</th>
            </tr>
          </thead>
          <tbody>
            {invoice.items.map((item, i) => (
              <tr key={i} className="border-b">
                <td className="py-2.5">{item.description}</td>
                <td className="py-2.5 text-right tabular-nums">${item.amount.toLocaleString("en-US")}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <td className="pt-3 font-medium">Total</td>
              <td className="pt-3 text-right text-lg font-semibold tabular-nums">{total}</td>
            </tr>
            {!paid && actions.estimate && (
              <tr>
                <td colSpan={2} className="h-7 pt-1 text-right align-top">
                  <TitusPrompt asset="prompt" shortCode={actions.estimate.shortCode} amount={actions.estimate.amount} />
                </td>
              </tr>
            )}
          </tfoot>
        </table>
        {!paid && actions.notice && <p className="text-sm text-muted-foreground">{NOTICES[actions.notice]}</p>}
        <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-start">
          {paid ? (
            <span className="inline-flex h-9 items-center gap-1.5 text-sm text-muted-foreground">
              <CheckCircle2 className="size-4 text-emerald-600" /> Paid. Thank you.
            </span>
          ) : (
            <>
              {actions.payNow && (
                <Button size="lg" className="w-full sm:w-auto" asChild>
                  <a href={actions.payNow.href} target="_blank" rel="noopener noreferrer">
                    Pay now online
                  </a>
                </Button>
              )}
              {payAtClose?.kind === "link" && <PayAtCloseLink href={payAtClose.href} />}
              {payAtClose?.kind === "api" && <PayAtCloseButton token={token} bookingId={bookingId} />}
            </>
          )}
          {actions.viewInvoice && (
            <Button variant="outline" size="lg" className="w-full sm:w-auto" asChild>
              <a href={actions.viewInvoice} target="_blank" rel="noopener noreferrer">
                <ExternalLink /> View invoice
              </a>
            </Button>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
