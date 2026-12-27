// In-process TCP forwarder for Wi-Fi phones.
//
// Listens on 127.0.0.1:<listenPort> and pipes every accepted connection to
// <targetHost>:<targetPort>. `setTarget(host)` swaps the host for future
// connections (used by the WDA supervisor's IP-drift rediscovery), while
// existing connections keep their original target.

import net from "node:net";

const CONNECT_TIMEOUT_MS = 5_000;

function safeLog(log, level, message) {
  try {
    log?.[level]?.(message);
  } catch {
    // logging must never break a forward
  }
}

/**
 * @param {object} options
 * @param {string} [options.listenHost]
 * @param {number} options.listenPort
 * @param {string} options.targetHost
 * @param {number} options.targetPort
 * @param {{info?: Function, warn?: Function, error?: Function}} [options.log]
 * @param {string} [options.name]
 */
export function createTcpForward({
  listenHost = "127.0.0.1",
  listenPort,
  targetHost,
  targetPort,
  log,
  name = "tcp-forward",
}) {
  let currentTargetHost = String(targetHost ?? "").trim();
  const targetPortNumber = Number(targetPort);
  let server = null;
  let listening = false;
  const sockets = new Set();

  const label = `${name} 127.0.0.1:${listenPort} -> ${currentTargetHost}:${targetPortNumber}`;
  const logPrefix = `[tcpforward:${name}]`;

  function track(socket) {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    return socket;
  }

  function destroyPair(client, upstream) {
    try {
      if (client && !client.destroyed) client.destroy();
    } catch {
      // already gone
    }
    try {
      if (upstream && !upstream.destroyed) upstream.destroy();
    } catch {
      // already gone
    }
  }

  function handleClient(client) {
    track(client);

    const upstream = track(
      net.connect({
        host: currentTargetHost,
        port: targetPortNumber,
      }),
    );

    let connected = false;
    let cleanedUp = false;
    const connectTimer = setTimeout(() => {
      if (cleanedUp || connected) return;
      safeLog(log, "warn", `${logPrefix} connect timeout to ${currentTargetHost}:${targetPortNumber}`);
      cleanup();
    }, CONNECT_TIMEOUT_MS);

    function cleanup() {
      if (cleanedUp) return;
      cleanedUp = true;
      clearTimeout(connectTimer);
      destroyPair(client, upstream);
    }

    // Errors on the client while connecting (e.g. client closed early) must
    // tear down the upstream side too.
    client.on("error", (err) => {
      safeLog(log, "warn", `${logPrefix} client error: ${err?.message ?? err}`);
      cleanup();
    });
    client.on("close", () => {
      if (connected) cleanup();
      else {
        clearTimeout(connectTimer);
        cleanedUp = true;
        destroyPair(null, upstream);
      }
    });

    upstream.on("connect", () => {
      if (cleanedUp) {
        destroyPair(client, upstream);
        return;
      }
      connected = true;
      clearTimeout(connectTimer);
      client.pipe(upstream);
      upstream.pipe(client);
    });
    upstream.on("error", (err) => {
      safeLog(
        log,
        "warn",
        `${logPrefix} upstream error ${currentTargetHost}:${targetPortNumber}: ${err?.message ?? err}`,
      );
      cleanup();
    });
    upstream.on("close", () => {
      cleanup();
    });
  }

  async function start() {
    if (listening && server) return;
    const newServer = net.createServer({ allowHalfOpen: false }, handleClient);
    server = newServer;
    newServer.on("error", (err) => {
      listening = false;
      safeLog(log, "warn", `${logPrefix} server error: ${err?.message ?? err}`);
    });
    newServer.on("close", () => {
      if (server === newServer) listening = false;
    });

    await new Promise((resolve, reject) => {
      const onError = (err) => {
        newServer.removeListener("listening", onListening);
        if (server === newServer) {
          server = null;
          listening = false;
        }
        try {
          newServer.close();
        } catch {
          // not listening
        }
        reject(err);
      };
      const onListening = () => {
        newServer.removeListener("error", onError);
        if (server !== newServer) {
          try {
            newServer.close();
          } catch {
            // already closing
          }
          reject(new Error("forward stopped while starting"));
          return;
        }
        listening = true;
        safeLog(log, "info", `${logPrefix} listening (${label})`);
        resolve();
      };
      newServer.once("error", onError);
      newServer.once("listening", onListening);
      try {
        newServer.listen(listenPort, listenHost);
      } catch (err) {
        onError(err);
      }
    });
  }

  async function stop() {
    const closing = server;
    server = null;
    listening = false;
    for (const socket of sockets) {
      try {
        socket.destroy();
      } catch {
        // already gone
      }
    }
    sockets.clear();
    if (!closing) return;
    await new Promise((resolve) => {
      try {
        closing.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }

  function setTarget(host) {
    const next = String(host ?? "").trim();
    if (!next) throw new Error("target host is required");
    currentTargetHost = next;
  }

  return {
    start,
    stop,
    get running() {
      return listening;
    },
    setTarget,
    get port() {
      const address = server?.address?.();
      return address && typeof address === "object" ? address.port : null;
    },
    get targetHost() {
      return currentTargetHost;
    },
  };
}
