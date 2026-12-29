// CVE-2026-160211: a connection reset while Engine.IO's checks are still
// running must close that one connection, not end the process.
//
// Runs the app's own initializeSocket() on a real HTTP server, so it also
// fails if the guard stops being installed there.

jest.mock("../src/shared/auth.js", () => ({
  verifyAccessToken: jest.fn(),
  getUserRevocationCutoff: jest.fn(),
}));

jest.mock("../src/infrastructure/cache/userDeptCache.js", () => ({
  getCachedUserDepartments: jest.fn(),
  cacheUserDepartments: jest.fn(),
  loadUserDepartmentIds: jest.fn(),
}));

jest.mock("../src/infrastructure/cache/redis.js", () => ({
  getRedis: () => null,
  getCacheRedis: () => null,
}));

import http from "node:http";
import net from "node:net";
import { once } from "node:events";
import type { Duplex } from "node:stream";
import type { AddressInfo } from "node:net";
import type { Server as SocketIOServer } from "socket.io";
import { closeSocket, initializeSocket } from "../src/infrastructure/websocket/socket.js";

describe("WebSocket upgrade connection errors", () => {
  let server: http.Server;
  let io: SocketIOServer;
  const sockets: Duplex[] = [];

  /** Opens a connection and asks for a WebSocket, as any stranger can. */
  const requestUpgrade = (): net.Socket => {
    const client = net.connect((server.address() as AddressInfo).port, "127.0.0.1");
    client.on("error", () => undefined);
    client.write(
      [
        "GET /socket.io/?EIO=4&transport=websocket HTTP/1.1",
        "Host: localhost",
        "Connection: Upgrade",
        "Upgrade: websocket",
        "Sec-WebSocket-Version: 13",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        "\r\n",
      ].join("\r\n"),
    );
    sockets.push(client);
    return client;
  };

  beforeEach(async () => {
    server = http.createServer();
    server.on("upgrade", (_req, socket) => sockets.push(socket));
    io = initializeSocket(server);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
  });

  afterEach(async () => {
    sockets.splice(0).forEach((socket) => socket.destroy());
    await closeSocket();
  });

  it("closes only the connection that was reset while a check was still running", async () => {
    let finishCheck: () => void = () => undefined;
    let held = false;
    const checking = new Promise<net.Socket>((resolve) => {
      io.engine.use((req: http.IncomingMessage, _res: unknown, next: () => void) => {
        if (held) return next();
        held = true;
        finishCheck = next;
        resolve(req.socket);
      });
    });

    const client = requestUpgrade();
    const serverSide = await checking;
    // Checked before the reset: without the guard this fails here instead of ending the test process.
    expect(serverSide.listenerCount("error")).toBeGreaterThan(0);

    const closed = once(serverSide, "close").catch(() => undefined);
    client.resetAndDestroy();
    await closed;
    expect(serverSide.destroyed).toBe(true);
    finishCheck();

    const [answer] = await once(requestUpgrade(), "data");
    expect(String(answer)).toContain("101 Switching Protocols");
  });

  it("still opens an ordinary WebSocket connection", async () => {
    const [answer] = await once(requestUpgrade(), "data");
    expect(String(answer)).toContain("101 Switching Protocols");
  });
});
