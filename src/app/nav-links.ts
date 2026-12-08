import {
  Inbox,
  KanbanSquare,
  CalendarCheck,
  CalendarDays,
  Settings,
  Send,
  Users,
  Wrench,
  ListOrdered,
  HeartHandshake,
  Wallet,
  Wand2,
  Link2,
  Layers,
  Map as MapIcon,
  MessageCircle,
} from "lucide-react";

// The desktop sidebar shows every link. Mobile shows MOBILE_TABS instead.
// Agent-first order: finding agents, keeping in touch, then the rest. Pipeline
// is still here but last-ish — the work moved from properties to people.
export const NAV_LINKS = [
  { href: "/", label: "Leads", icon: Inbox },
  { href: "/follow-up", label: "Follow up", icon: HeartHandshake },
  { href: "/agents", label: "Agents", icon: Users },
  { href: "/inbox", label: "Inbox", icon: MessageCircle },
  { href: "/messaging", label: "Messaging", icon: Send },
  { href: "/markets", label: "Markets", icon: MapIcon },
  { href: "/queue", label: "Queue", icon: ListOrdered },
  { href: "/booked", label: "Booked", icon: CalendarCheck },
  { href: "/schedule", label: "Schedule", icon: CalendarDays },
  { href: "/finances", label: "Finances", icon: Wallet },
  { href: "/pipeline", label: "Pipeline", icon: KanbanSquare },
  { href: "/photo-editor", label: "Photo editor", icon: Wand2 },
  { href: "/portfolio-links", label: "Portfolio links", icon: Link2 },
  // Side niches (roofing…), kept apart from the agent funnel. Desktop only: not in MOBILE_TABS.
  { href: "/verticals", label: "Other verticals", icon: Layers },
  { href: "/settings", label: "Settings", icon: Settings },
] as const;

type NavLink = (typeof NAV_LINKS)[number];
const link = (href: NavLink["href"]) => NAV_LINKS.find((l) => l.href === href)!;

/**
 * Mobile's bottom tabs, each paired with one less-used page that the mobile
 * header links to from that tab (and back again). The tab stays lit on its
 * paired page, so every page belongs to exactly one tab.
 */
export const MOBILE_TABS: { tab: NavLink; companion: NavLink; also?: NavLink[] }[] = [
  // Pipeline is reached from the link at the bottom of Leads (and import
  // notifications), with the same "‹ Leads" back link as a companion page.
  { tab: link("/"), companion: link("/pipeline"), also: [link("/photo-editor")] },
  // A tab of its own since 2026-11-10: following up is as much of the work as
  // new leads. Portfolio links are what most follow-ups send.
  { tab: link("/follow-up"), companion: link("/portfolio-links") },
  // Finances is reached from the link on the Booked page.
  { tab: link("/booked"), companion: link("/schedule"), also: [link("/finances")] },
  // Inbox has no mobile tab slot; it lights Messaging and is linked from the
  // automated Leads tab.
  { tab: link("/messaging"), companion: link("/queue"), also: [link("/inbox")] },
  { tab: link("/agents"), companion: link("/settings") },
];

const matches = (pathname: string, href: string) => (href === "/" ? pathname === "/" : pathname.startsWith(href));

/** The mobile tab a page belongs to, and whether it's the tab's paired page. */
export function mobileTabFor(pathname: string) {
  for (const pair of MOBILE_TABS) {
    if (matches(pathname, pair.companion.href) || pair.also?.some((l) => matches(pathname, l.href)))
      return { ...pair, onCompanion: true };
    if (matches(pathname, pair.tab.href)) return { ...pair, onCompanion: false };
  }
  return null;
}

// Desktop sidebar only (see AppSidebar) — not in NAV_LINKS since that also
// drives the mobile bottom tab bar, and these are dev-only tools with no
// need to take up a mobile tab slot.
export const DEV_LINKS = [{ href: "/develop", label: "Develop", icon: Wrench }] as const;
