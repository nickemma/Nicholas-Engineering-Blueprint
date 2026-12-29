// The icons the app uses, from Lucide (ISC licence), as plain data so Astro
// components and React islands draw them the same way. Brand marks (GitHub,
// Google) aren't in Lucide and are drawn by src/components/BrandMark.
import {
  Accessibility, Activity, ArrowLeft, ArrowRight, Award, Bell, BookMarked, BookOpen, Bookmark, Box, Briefcase,
  Calendar, ChartNoAxesColumn, Check, ChevronDown, ChevronRight, Circle, CircleCheck, CircleHelp, CircleUser,
  Clock, Cloud, CodeXml, Compass, Contrast, Cpu, Database, Download, ExternalLink, Eye, EyeOff, FileText, Flag,
  FlaskConical, Flame, Heart, House, Info, KeyRound, Layers, ListChecks, Lock, LogOut, Mail, Map, Menu,
  MessagesSquare, Monitor, Moon, Network, PanelLeft, Play, RefreshCw, Rocket, Route, Search, Send, Server,
  Settings, Shield, Sigma, Sparkles, Star, Sun, Target, Terminal, Trash2, TriangleAlert, Type, User, WifiOff,
  Workflow, Wrench, X,
  type IconNode,
} from "lucide";

export const ICONS = {
  accessibility: Accessibility, activity: Activity, "arrow-left": ArrowLeft, "arrow-right": ArrowRight, award: Award,
  bell: Bell, "book-marked": BookMarked, book: BookOpen, bookmark: Bookmark, box: Box, briefcase: Briefcase,
  calendar: Calendar, chart: ChartNoAxesColumn, check: Check, "chevron-down": ChevronDown, "chevron-right": ChevronRight,
  circle: Circle, "circle-check": CircleCheck, help: CircleHelp, "circle-user": CircleUser, clock: Clock, cloud: Cloud,
  code: CodeXml, compass: Compass, contrast: Contrast, cpu: Cpu, database: Database, download: Download,
  external: ExternalLink, eye: Eye, "eye-off": EyeOff, file: FileText, flag: Flag, flask: FlaskConical, flame: Flame,
  heart: Heart, home: House, info: Info, key: KeyRound, layers: Layers, "list-checks": ListChecks, lock: Lock,
  logout: LogOut, mail: Mail, map: Map, menu: Menu, messages: MessagesSquare, monitor: Monitor, moon: Moon,
  network: Network, panel: PanelLeft, play: Play, refresh: RefreshCw, rocket: Rocket, route: Route, search: Search,
  send: Send, server: Server, settings: Settings, shield: Shield, sigma: Sigma, sparkles: Sparkles, star: Star,
  sun: Sun, target: Target, terminal: Terminal, trash: Trash2, alert: TriangleAlert, type: Type, user: User,
  "wifi-off": WifiOff, workflow: Workflow, wrench: Wrench, x: X,
} satisfies Record<string, IconNode>;

export type IconName = keyof typeof ICONS;

// An icon for each area of the curriculum.
export const AREA_ICONS: Record<string, IconName> = {
  foundations: "terminal",
  core: "workflow",
  "shared-units": "layers",
  "ai-infrastructure": "cpu",
  "ml-systems": "activity",
  "data-infrastructure": "chart",
  "storage-engines": "database",
  "cloud-and-network": "cloud",
  security: "shield",
  "deep-dives": "wrench",
  dsa: "code",
  "system-design": "network",
  math: "sigma",
  ownership: "shield",
};

const escape = (value: string) => value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

export function iconSvg(name: IconName, size = 20, extra = ""): string {
  const body = ICONS[name]
    .map(([tag, attrs]) => `<${tag} ${Object.entries(attrs).map(([k, v]) => `${k}="${escape(String(v))}"`).join(" ")}/>`)
    .join("");
  return `<svg class="icon ${extra}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${body}</svg>`;
}
