/**
 * The host a browser addressed, for the same-origin check (api/boot.ts): the Host header, or,
 * behind a proxy that rewrites it (GitHub Codespaces' forwarded ports), its X-Forwarded-Host when
 * the server is told to trust that (TRUST_FORWARDED_HOST, off by default: anyone can send the
 * header to a server reached directly). The first value when a chain of proxies lists several.
 */
export function requestHost(header: (name: string) => string | undefined, trustForwarded: boolean): string | undefined {
  const forwarded = trustForwarded ? header("x-forwarded-host")?.split(",")[0]?.trim() : undefined;
  return forwarded || header("host");
}
