// Local, read-only staff preview for visual checks. Start a test-mode Next server
// on port 3111, then run: node --env-file=.env.test scripts/evidence/staff-preview.mjs
// No writes or external providers are proxied; only a temporary TEST identity is added.
import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import pg from "pg";

const url = new URL(process.env.MIGRATION_DATABASE_URL ?? "");
if (process.env.APP_ENV !== "test" || process.env.STAFF_AUTH_PROVIDER !== "test" ||
    !["127.0.0.1", "localhost"].includes(url.hostname) || url.pathname !== "/beautybox_test") {
  throw new Error("Staff preview requires the local beautybox_test database and test authentication.");
}
const db = new pg.Client({ connectionString: process.env.MIGRATION_DATABASE_URL });
await db.connect();
const marker = ".local/staff-preview-identity.json";
fs.mkdirSync(".local", { recursive: true });
if (process.argv.includes("--cleanup")) {
  const active = await new Promise((resolve) => {
    const socket = net.connect(3112, "127.0.0.1");
    socket.once("connect", () => { socket.destroy(); resolve(true); });
    socket.once("error", () => resolve(false));
  });
  if (active) throw new Error("Stop the preview on port 3112 before cleaning up its identity.");
  if (fs.existsSync(marker)) {
    const saved = JSON.parse(fs.readFileSync(marker, "utf8"));
    if (!/^[0-9a-f-]{36}$/i.test(saved.id ?? "")) throw new Error("Invalid preview identity marker.");
    await db.query("DELETE FROM commerce.staff_members WHERE auth_user_id = $1 AND email = $2 AND display_name = 'Preview Admin'", [saved.id, `${saved.id}@example.test`]);
    fs.unlinkSync(marker);
  }
  await db.end();
  console.log("Staff preview identity cleaned up.");
  process.exit(0);
}
if (fs.existsSync(marker)) throw new Error("Stop the old preview and run this command with --cleanup before starting another.");
const id = randomUUID();
fs.writeFileSync(marker, JSON.stringify({ id }), { flag: "wx" });
await db.query("INSERT INTO commerce.staff_members (auth_user_id, email, display_name, role) VALUES ($1, $2, $3, 'ADMIN')", [
  id, `${id}@example.test`, "Preview Admin",
]);

const server = http.createServer((request, response) => {
  if (!["GET", "HEAD"].includes(request.method ?? "")) {
    response.writeHead(405).end();
    return;
  }
  const upstream = http.request({
    hostname: "127.0.0.1", port: 3111, path: request.url, method: request.method,
    headers: { ...request.headers, host: "localhost:3111", "x-test-staff": `${id}:aal2` },
  }, (result) => {
    response.writeHead(result.statusCode ?? 502, result.headers);
    result.pipe(response);
  });
  upstream.on("error", () => { response.writeHead(502).end(); });
  request.pipe(upstream);
});

// Next dev waits for this connection before hydrating the page.
server.on("upgrade", (request, socket, head) => {
  if (!request.url?.startsWith("/_next/hmr")) return socket.destroy();
  const upstream = net.connect(3111, "127.0.0.1", () => {
    upstream.write(`${request.method} ${request.url} HTTP/${request.httpVersion}\r\n`);
    for (let i = 0; i < request.rawHeaders.length; i += 2) {
      upstream.write(`${request.rawHeaders[i]}: ${request.rawHeaders[i + 1]}\r\n`);
    }
    upstream.write("\r\n");
    if (head.length) upstream.write(head);
    socket.pipe(upstream).pipe(socket);
  });
  upstream.on("error", () => socket.destroy());
  socket.on("error", () => upstream.destroy());
});

async function shutdown() {
  server.close();
  try {
    await db.query("DELETE FROM commerce.staff_members WHERE auth_user_id = $1", [id]);
    if (fs.existsSync(marker)) fs.unlinkSync(marker);
  } finally {
    await db.end();
  }
}
server.on("error", async (error) => {
  console.error(`Staff preview failed: ${error.message}`);
  await shutdown();
  process.exitCode = 1;
});
server.listen(3112, "127.0.0.1", () => console.log("Staff test preview: http://127.0.0.1:3112/staff"));
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => { void shutdown().then(() => process.exit(0)); });
}
