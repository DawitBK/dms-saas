/** True for loopback, private-range and single-label (LAN) host names. Anything that resolves on the public internet is refused. */
export function isPrivateUrl(value: string): boolean {
  let host: string;
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  } catch {
    return false;
  }
  if (host === 'localhost' || host === '::1') return true;
  const ip = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ip) {
    const [a, b] = [Number(ip[1]), Number(ip[2])];
    return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
  }
  if (host.includes(':')) return /^f[cd][0-9a-f]{2}:/.test(host);
  return !host.includes('.') || host.endsWith('.local') || host.endsWith('.internal');
}
