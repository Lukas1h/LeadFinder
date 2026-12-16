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
  Briefcase,
  Ellipsis,
  Server,
  Workflow,
} from "lucide-react";

/**
 * Outreach-first navigation (Lukas, 2026-12-09): five sections, each a mobile
 * tab — Inbox (the landing page), Outreach, Agents, Jobs, More. The desktop
 * sidebar shows every link grouped under its section.
 */
export const NAV_LINKS = [
  { href: "/inbox", label: "Inbox", icon: MessageCircle, group: "Inbox" },
  { href: "/follow-up", label: "Follow up", icon: HeartHandshake, group: "Inbox" },
  { href: "/messaging", label: "Messaging", icon: Send, group: "Outreach" },
  { href: "/automations", label: "Automations", icon: Workflow, group: "Outreach" },
  { href: "/auto-replies", label: "Auto replies", icon: Bot, group: "Outreach" },
  { href: "/agents", label: "Agents", icon: Users, group: "Agents" },
  { href: "/portfolio-links", label: "Portfolio links", icon: Link2, group: "Agents" },
  { href: "/booked", label: "Booked", icon: CalendarCheck, group: "Jobs" },
  { href: "/schedule", label: "Schedule", icon: CalendarDays, group: "Jobs" },
  { href: "/markets", label: "Markets", icon: MapIcon, group: "More" },
  { href: "/finances", label: "Finances", icon: Wallet, group: "More" },
  { href: "/", label: "Leads", icon: Inbox, group: "More" },
  { href: "/server", label: "Server", icon: Server, group: "More" },
  { href: "/settings", label: "Settings", icon: Settings, group: "More" },
] as const;

export const NAV_GROUPS = ["Inbox", "Outreach", "Agents", "Jobs", "More"] as const;
export type NavGroup = (typeof NAV_GROUPS)[number];

/** The mobile "More" page: a plain list of the More section's links. */
export const MORE_PAGE = { href: "/more", label: "More", icon: Ellipsis };

type NavItem = { href: string; label: string; icon: typeof Inbox };
const link = (href: string): NavItem => NAV_LINKS.find((l) => l.href === href)!;

/**
 * Mobile's five bottom tabs. `tab` is what the tab opens (labelled with the
 * section name); `companion` is a paired page the mobile header links to from
 * the tab and back again; `also` are further pages that keep the tab lit.
 */
export const MOBILE_TABS: { group: NavGroup; tab: NavItem; companion?: NavItem; also?: NavItem[]; segmented?: boolean }[] = [
  // Follow up is a section of the inbox's work, a header link away.
  { group: "Inbox", tab: link("/inbox"), companion: link("/follow-up") },
  { group: "Outreach", tab: { ...link("/messaging"), label: "Outreach" }, companion: link("/auto-replies"), also: [link("/automations")] },
  { group: "Agents", tab: link("/agents"), companion: link("/portfolio-links") },
  // Jobs: Booked and Schedule, switched by the segment control on both pages.
  { group: "Jobs", tab: { ...link("/booked"), label: "Jobs", icon: Briefcase }, also: [link("/schedule")], segmented: true },
  {
    group: "More",
    tab: MORE_PAGE,
    also: [link("/markets"), link("/finances"), link("/server"), link("/"), link("/settings")],
  },
];

const matches = (pathname: string, href: string) => (href === "/" ? pathname === "/" : pathname.startsWith(href));

/** The mobile tab a page belongs to, and whether it's not the tab's own page. */
export function mobileTabFor(pathname: string) {
  for (const pair of MOBILE_TABS) {
    if (matches(pathname, pair.tab.href)) return { ...pair, onCompanion: false };
    if ((pair.companion && matches(pathname, pair.companion.href)) || pair.also?.some((l) => matches(pathname, l.href)))
      return { ...pair, onCompanion: true };
  }
  return null;
}
