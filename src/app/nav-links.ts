import {
  Inbox,
  CalendarCheck,
  CalendarDays,
  Settings,
  Send,
  Users,
  HeartHandshake,
  Wallet,
  Link2,
  Map as MapIcon,
  MessageCircle,
  Bot,
} from "lucide-react";

// The desktop sidebar shows every link. Mobile shows MOBILE_TABS instead.
// Agent-first order: finding agents, keeping in touch, then the rest.
export const NAV_LINKS = [
  { href: "/", label: "Leads", icon: Inbox },
  { href: "/follow-up", label: "Follow up", icon: HeartHandshake },
  { href: "/agents", label: "Agents", icon: Users },
  { href: "/inbox", label: "Inbox", icon: MessageCircle },
  { href: "/messaging", label: "Messaging", icon: Send },
  { href: "/auto-replies", label: "Auto replies", icon: Bot },
  { href: "/markets", label: "Markets", icon: MapIcon },
  { href: "/booked", label: "Booked", icon: CalendarCheck },
  { href: "/schedule", label: "Schedule", icon: CalendarDays },
  { href: "/finances", label: "Finances", icon: Wallet },
  { href: "/portfolio-links", label: "Portfolio links", icon: Link2 },
  { href: "/settings", label: "Settings", icon: Settings },
] as const;

type NavLink = (typeof NAV_LINKS)[number];
const link = (href: NavLink["href"]) => NAV_LINKS.find((l) => l.href === href)!;

/**
 * Mobile's bottom tabs, each optionally paired with one less-used page that
 * the mobile header links to from that tab (and back again). The tab stays lit
 * on its paired page, so every page belongs to exactly one tab.
 */
export const MOBILE_TABS: { tab: NavLink; companion?: NavLink; also?: NavLink[] }[] = [
  // Leads has no paired page since the Pipeline page went (2026-12-08).
  { tab: link("/") },
  // A tab of its own since 2026-11-10: following up is as much of the work as
  // new leads. Portfolio links are what most follow-ups send.
  { tab: link("/follow-up"), companion: link("/portfolio-links") },
  // Finances is reached from the link on the Booked page.
  { tab: link("/booked"), companion: link("/schedule"), also: [link("/finances")] },
  // Inbox has no mobile tab slot; it is Messaging's companion page.
  { tab: link("/messaging"), companion: link("/inbox") },
  { tab: link("/agents"), companion: link("/settings") },
];

const matches = (pathname: string, href: string) => (href === "/" ? pathname === "/" : pathname.startsWith(href));

/** The mobile tab a page belongs to, and whether it's the tab's paired page. */
export function mobileTabFor(pathname: string) {
  for (const pair of MOBILE_TABS) {
    if ((pair.companion && matches(pathname, pair.companion.href)) || pair.also?.some((l) => matches(pathname, l.href)))
      return { ...pair, onCompanion: true };
    if (matches(pathname, pair.tab.href)) return { ...pair, onCompanion: false };
  }
  return null;
}
