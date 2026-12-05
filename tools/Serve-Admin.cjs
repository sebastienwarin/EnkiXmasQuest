const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

async function main() {
  const root = path.resolve(__dirname, "..", "web", "admin");
  const port = Number(process.argv[2] || 8080);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Port invalide");
  const types = { ".html": "text/html; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8" };
  const { baseUrl } = await import("../web/admin/api.mjs");
  const configured = baseUrl(process.env.POCKETBASE_URL ||
    JSON.parse(fs.readFileSync(path.join(root, "runtime-config.json"), "utf8")).POCKETBASE_URL);
  const csp = `default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self' ${new URL(configured).origin}; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`;
  http.createServer((request, response) => {
    const fail = (status) => { response.writeHead(status); response.end(); };
    if (!["GET", "HEAD"].includes(request.method)) { fail(405); return; }
    let file;
    try {
      const pathname = decodeURIComponent(new URL(request.url, "http://localhost").pathname);
      const relative = pathname.startsWith("/admin/") ? pathname.slice(6) : pathname;
      file = path.resolve(root, `.${relative === "/" ? "/index.html" : relative}`);
    } catch { fail(400); return; }
    const relative = path.relative(root, file);
    if (relative.startsWith("..") || path.isAbsolute(relative) || !types[path.extname(file)]) {
      fail(404); return;
    }
    const send = (error, content) => {
      if (error) { fail(error.code === "ENOENT" || error.code === "EISDIR" ? 404 : 500); return; }
      response.writeHead(200, { "Content-Type": types[path.extname(file)], "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "X-Frame-Options": "DENY",
        "Content-Security-Policy": csp, "Permissions-Policy": "serial=(self), bluetooth=(self)" });
      response.end(request.method === "HEAD" ? undefined : content);
    };
    if (file === path.join(root, "runtime-config.json")) send(null, JSON.stringify({ POCKETBASE_URL: configured }));
    else fs.readFile(file, send);
  }).listen(port, "127.0.0.1", () => console.log(`Regie locale : http://localhost:${port}/admin/ ; PocketBase : ${configured}`));
}
main().catch(() => {
  console.error("Configuration locale invalide : verifier POCKETBASE_URL (HTTPS ou HTTP loopback, sans identifiants/query/fragment) et runtime-config.json");
  process.exitCode = 1;
});
