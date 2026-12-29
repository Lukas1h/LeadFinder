// Every /a/ page is client-facing: without this, the nearest loading boundary
// is the admin app's root one (the Leads skeleton), which flashed on a dark
// page while the booking page streamed in. Pages with a real skeleton of their
// own (/a/book, /a/<token>) show theirs instead.
export default function DashboardLoading() {
  return <div className="min-h-dvh bg-background" />;
}
