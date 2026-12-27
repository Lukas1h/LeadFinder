import assert from "node:assert/strict";
import net from "node:net";
import { once } from "node:events";
import test from "node:test";

import { createTcpForward } from "../lib/tcpforward.mjs";

const silent = { info() {}, warn() {}, error() {} };

async function listenServer(host, onConnection) {
  const server = net.createServer(onConnection);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, resolve);
  });
  return {
    server,
    port: server.address().port,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(() => resolve()));
  return port;
}

function readAtLeast(socket, length) {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length >= length) {
        socket.off("data", onData);
        socket.off("error", onError);
        resolve(buffer.toString("utf8"));
      }
    };
    const onError = (err) => {
      socket.off("data", onData);
      reject(err);
    };
    socket.on("data", onData);
    socket.on("error", onError);
  });
}

test("tcpforward pipes to an echo server and stop closes server and sockets", async () => {
  const echo = await listenServer("127.0.0.1", (socket) => socket.pipe(socket));
  const listenPort = await freePort();
  const forward = createTcpForward({
    listenPort,
    targetHost: "127.0.0.1",
    targetPort: echo.port,
    log: silent,
    name: "echo",
  });

  assert.equal(forward.running, false);
  await forward.start();
  assert.equal(forward.running, true);

  const client = net.connect({ host: "127.0.0.1", port: listenPort });
  await once(client, "connect");
  client.write("hello forward");
  const echoed = await readAtLeast(client, "hello forward".length);
  assert.equal(echoed, "hello forward");

  const closed = once(client, "close");
  await forward.stop();
  assert.equal(forward.running, false);
  await closed;
  await echo.close();

  await assert.rejects(
    new Promise((resolve, reject) => {
      const socket = net.connect({ host: "127.0.0.1", port: listenPort });
      socket.once("connect", () => {
        socket.destroy();
        resolve();
      });
      socket.once("error", reject);
    }),
  );
});

test("tcpforward setTarget changes the host for new connections", async () => {
  const serverA = await listenServer("127.0.0.1", (socket) => {
    socket.write("A");
    socket.on("data", (chunk) => socket.write(chunk));
  });
  // The same target port on a second loopback address (IPv4 vs IPv6).
  const serverB = net.createServer((socket) => {
    socket.write("B");
    socket.on("data", (chunk) => socket.write(chunk));
  });
  await new Promise((resolve, reject) => {
    serverB.once("error", reject);
    serverB.listen(serverA.port, "::1", resolve);
  });

  const listenPort = await freePort();
  const forward = createTcpForward({
    listenPort,
    targetHost: "127.0.0.1",
    targetPort: serverA.port,
    log: silent,
    name: "switch",
  });
  let first;
  let second;
  try {
    await forward.start();

    first = net.connect({ host: "127.0.0.1", port: listenPort });
    await once(first, "connect");
    assert.equal(await readAtLeast(first, 1), "A");

    forward.setTarget("::1");
    second = net.connect({ host: "127.0.0.1", port: listenPort });
    await once(second, "connect");
    assert.equal(await readAtLeast(second, 1), "B");
  } finally {
    first?.destroy();
    second?.destroy();
    await forward.stop();
    serverB.closeAllConnections?.();
    await new Promise((resolve) => serverB.close(() => resolve()));
    await serverA.close();
  }
});

test("tcpforward start fails cleanly when the listen port is in use", async () => {
  const blocker = await listenServer("127.0.0.1", () => {});
  const forward = createTcpForward({
    listenPort: blocker.port,
    targetHost: "127.0.0.1",
    targetPort: 9,
    log: silent,
    name: "busy",
  });
  await assert.rejects(() => forward.start(), /EADDRINUSE/);
  assert.equal(forward.running, false);
  await blocker.close();
  await forward.stop();
});
