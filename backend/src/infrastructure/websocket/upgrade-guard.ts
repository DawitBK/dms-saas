import type { Server as HttpServer } from "node:http";
import type { Duplex } from "node:stream";

function destroyOnError(this: Duplex): void {
  this.destroy();
}

/**
 * Handles connection errors on WebSocket upgrades from the first moment.
 *
 * Node hands an upgrade request over with no 'error' listener on its socket,
 * and Engine.IO up to 6.6.13 adds one only after its own checks have finished
 * (CVE-2026-160211, GHSA-49qx-p8q2-9qr3). If one of those checks waits for
 * something (an `allowRequest` or an `io.engine.use()` that is asynchronous),
 * anyone can reset the connection during the wait, without signing in, and the
 * unhandled 'error' ends the whole process.
 *
 * Nothing in this app makes those checks wait today. This keeps it safe when
 * something does. Engine.IO has the same fix on its main branch
 * (socketio/socket.io 6bc7358); once a release later than 6.6.13 contains it
 * and is installed, this file can go.
 */
export function guardUpgradeSockets(server: HttpServer): void {
  // Prepended, so it runs before Engine.IO's own listener whichever was added first.
  server.prependListener("upgrade", (_req, socket: Duplex) => {
    socket.on("error", destroyOnError);
  });
}
