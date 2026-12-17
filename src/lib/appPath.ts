/** Where the static demo lives (vite.demo.config.ts); empty for the app, served at the root. */
const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

/** The page's path as the router sees it: without the demo's base. The app's is unchanged. */
export function appPath(pathname: string = window.location.pathname): string {
  return BASE && pathname.startsWith(BASE) ? pathname.slice(BASE.length) || "/" : pathname;
}
