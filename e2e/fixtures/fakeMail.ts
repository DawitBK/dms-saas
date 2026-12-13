import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';

/**
 * Two small real servers for the "sign in by access token" browser test, because no public provider can be used in a test:
 *   - a token server (what login.microsoftonline.com / oauth2.googleapis.com are to the real thing) that answers a client-credentials or
 *     refresh-token request with an access token, or refuses it, and records what it was asked;
 *   - an IMAP server that speaks just enough for a sign-in and an empty INBOX, and accepts only the XOAUTH2 string for (user, token).
 * Both listen on loopback only and are closed by the test.
 */

export type TokenServer = { port: number; requests: Array<Record<string, string>>; refuse: boolean; token: string; close: () => Promise<void> };

export async function startTokenServer(port: number, token: string): Promise<TokenServer> {
  const state = { requests: [] as Array<Record<string, string>>, refuse: false, token };
  const server = http.createServer((req, res) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => {
      state.requests.push(Object.fromEntries(new URLSearchParams(data)));
      res.writeHead(state.refuse ? 400 : 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(state.refuse ? { error: 'invalid_client', error_description: 'Invalid client secret provided.' } : { access_token: state.token, token_type: 'Bearer', expires_in: 3600 }));
    });
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
  return Object.assign(state, { port, close: () => new Promise<void>((r) => server.close(() => r())) });
}

export type FakeImap = { port: number; auth: string[]; close: () => Promise<void> };

export async function startFakeImap(port: number, user: string, token: string): Promise<FakeImap> {
  const auth: string[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    sock.on('error', () => undefined);
    sock.write('* OK [CAPABILITY IMAP4rev1 AUTH=XOAUTH2 SASL-IR] ready\r\n');
    let buf = '';
    const handle = (line: string) => {
      const [tag, cmd = '', ...rest] = line.split(' ');
      switch (cmd.toUpperCase()) {
        case 'CAPABILITY': sock.write(`* CAPABILITY IMAP4rev1 AUTH=XOAUTH2 SASL-IR\r\n${tag} OK done\r\n`); break;
        case 'AUTHENTICATE': {
          const payload = Buffer.from(rest[1] ?? '', 'base64').toString();
          auth.push(payload);
          sock.write(payload === `user=${user}\x01auth=Bearer ${token}\x01\x01` ? `${tag} OK [CAPABILITY IMAP4rev1] authenticated\r\n` : `${tag} NO [AUTHENTICATIONFAILED] Invalid credentials\r\n`);
          break;
        }
        case 'SELECT': case 'EXAMINE':
          sock.write(`* 0 EXISTS\r\n* 0 RECENT\r\n* OK [UIDVALIDITY 42] ok\r\n* OK [UIDNEXT 1] ok\r\n* FLAGS (\\Seen)\r\n${tag} OK [READ-WRITE] selected\r\n`); break;
        case 'UID': case 'SEARCH': sock.write(`* SEARCH\r\n${tag} OK done\r\n`); break;
        case 'LOGOUT': sock.write(`* BYE\r\n${tag} OK bye\r\n`); sock.end(); break;
        default: sock.write(`${tag} OK done\r\n`);
      }
    };
    sock.on('data', (d) => {
      buf += d.toString();
      for (let i = buf.indexOf('\r\n'); i >= 0; i = buf.indexOf('\r\n')) {
        handle(buf.slice(0, i));
        buf = buf.slice(i + 2);
      }
    });
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
  return { port: (server.address() as AddressInfo).port, auth, close: () => new Promise<void>((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); }) };
}
