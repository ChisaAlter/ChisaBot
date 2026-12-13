export type ShellScope = "app" | "settings" | "admin";

const ROSTER_IDS: Record<ShellScope, string> = {
  app: "chisabot-roster-app",
  settings: "chisabot-roster-settings",
  admin: "chisabot-roster-admin",
};

/** The roster element the toggle points its `aria-controls` at, scoped so parked sidebars never collide. */
export function rosterIdForScope(scope: ShellScope): string {
  return ROSTER_IDS[scope];
}
