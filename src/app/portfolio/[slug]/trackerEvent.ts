/** Browser event a page component fires to hand the tracker an interaction it measured itself. */
export const PORTFOLIO_TRACK_EVENT = "portfolio-track";

export function trackPortfolioEvent(event: string, detail?: string) {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(PORTFOLIO_TRACK_EVENT, { detail: { event, detail } }));
}
