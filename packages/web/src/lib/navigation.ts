import {
  BarChart3,
  Bot,
  Boxes,
  CalendarClock,
  Cpu,
  House,
  KanbanSquare,
  type LucideIcon,
  ScrollText,
  Settings,
  ShieldCheck,
  Users,
} from "lucide-react";

/** The pages there are, by address. */
export type PagePath =
  | "/"
  | "/board"
  | "/tasks"
  | "/delivery"
  | "/quality"
  | "/costs"
  | "/projects"
  | "/people"
  | "/agents"
  | "/registries"
  | "/models"
  | "/model-access"
  | "/prices"
  | "/policies"
  | "/settings"
  | "/secrets"
  | "/setup"
  | "/audit"
  | "/account"
  | "/api-reference";

/** A page of a section, as its tab shows it. */
export interface Tab {
  to: PagePath;
  label: string;
}

/** An entry of the sidebar: one page, or a section of pages with tabs. */
export interface NavItem {
  label: string;
  icon: LucideIcon;
  to: PagePath;
  /** What it is for, in a few words: the command palette shows it. */
  hint: string;
  /** The pages of its section, if it has more than one. */
  tabs?: readonly Tab[];
}

export interface NavGroup {
  /** Shown above its entries; none for the first group. */
  label?: string;
  /** Only administrators see it. */
  admin?: boolean;
  items: readonly NavItem[];
}

export const REPORT_TABS: readonly Tab[] = [
  { to: "/delivery", label: "Delivery" },
  { to: "/quality", label: "Quality" },
  { to: "/costs", label: "Costs" },
];

export const AGENT_TABS: readonly Tab[] = [
  { to: "/agents", label: "Agents" },
  { to: "/registries", label: "Registries" },
];

export const MODEL_TABS: readonly Tab[] = [
  { to: "/models", label: "Models" },
  { to: "/model-access", label: "Model access" },
  { to: "/prices", label: "Prices" },
];

export const SETTINGS_TABS: readonly Tab[] = [
  { to: "/settings", label: "General" },
  { to: "/secrets", label: "Secrets" },
  { to: "/setup", label: "Setup checklist" },
];

/**
 * The sidebar: what everyone does every day first, then what administrators
 * set up. Each group is short enough to read at a glance; the command palette
 * reaches everything else.
 */
export const NAVIGATION: readonly NavGroup[] = [
  {
    items: [
      { label: "Home", icon: House, to: "/", hint: "What needs you, and what is going on" },
      { label: "Tickets", icon: KanbanSquare, to: "/board", hint: "All tickets, by state" },
      {
        label: "Scheduled",
        icon: CalendarClock,
        to: "/tasks",
        hint: "Work that runs on a schedule",
      },
      {
        label: "Reports",
        icon: BarChart3,
        to: "/delivery",
        hint: "Delivery, quality and costs",
        tabs: REPORT_TABS,
      },
    ],
  },
  {
    label: "Organization",
    admin: true,
    items: [
      { label: "Projects", icon: Boxes, to: "/projects", hint: "Repositories and how they work" },
      { label: "People", icon: Users, to: "/people", hint: "Accounts, roles and API tokens" },
      {
        label: "Agents",
        icon: Bot,
        to: "/agents",
        hint: "The coding agents projects use, and where their images come from",
        tabs: AGENT_TABS,
      },
      {
        label: "Models",
        icon: Cpu,
        to: "/models",
        hint: "Which models projects may use, their providers and prices",
        tabs: MODEL_TABS,
      },
      {
        label: "Policies",
        icon: ShieldCheck,
        to: "/policies",
        hint: "Principles, skills, tools and the rules for all projects",
      },
      { label: "Audit log", icon: ScrollText, to: "/audit", hint: "Who changed what, and when" },
      {
        label: "Settings",
        icon: Settings,
        to: "/settings",
        hint: "Sign-in, notifications, backups, secrets and setup",
        tabs: SETTINGS_TABS,
      },
    ],
  },
];

/** The entry of the sidebar a page belongs to. */
export function navItemOf(path: string): NavItem | undefined {
  for (const group of NAVIGATION) {
    for (const item of group.items) {
      if (item.to === path || item.tabs?.some((tab) => tab.to === path)) return item;
    }
  }
  return undefined;
}
