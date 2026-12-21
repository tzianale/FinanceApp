/**
 * The sidecar's HTTP face: 127.0.0.1 only, every request carries the per-launch
 * token, and the Host header must name this server (against DNS rebinding).
 *   POST /call   {method, args} -> {ok: true, value} | {ok: false, error}
 *   GET  /events NDJSON stream of {channel, payload}; one listener at a time
 */
import { createServer as createHttpServer } from "node:http";
import { timingSafeEqual } from "node:crypto";

const MAX_BODY = 1024 * 1024;

export function tokenMatches(header, token) {
  const given = Buffer.from(String(header ?? ""));
  const expected = Buffer.from(`Bearer ${token}`);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * @param {{ token: string, call: (method: string, args: any[]) => Promise<any> }} options
 * @returns {{ listen: () => Promise<number>, emit: (channel: string, payload: any) => void, close: () => void }}
 */
export function createServer({ token, call }) {
  let port = 0;
  let events = null; // the open /events response

  const server = createHttpServer(async (req, res) => {
    if (req.headers.host !== `127.0.0.1:${port}`) return end(res, 403);
    if (!tokenMatches(req.headers.authorization, token)) return end(res, 401);

    if (req.method === "GET" && req.url === "/events") {
      events?.end();
      res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store" });
      res.flushHeaders();
      events = res;
      res.on("close", () => { if (events === res) events = null; });
      return;
    }
    if (req.method !== "POST" || req.url !== "/call") return end(res, 404);

    let body = "";
    for await (const chunk of req) {
      body += chunk;
      if (body.length > MAX_BODY) return end(res, 413);
    }
    let result;
    try {
      const { method, args } = JSON.parse(body);
      const value = await call(String(method), Array.isArray(args) ? args : []);
      result = { ok: true, value: value === undefined ? null : value };
    } catch (error) {
      result = { ok: false, error: error?.message ?? String(error) };
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(result));
  });

  return {
    listen: () =>
      new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
          port = server.address().port;
          resolve(port);
        });
      }),
    emit(channel, payload) {
      events?.write(JSON.stringify({ channel, payload: payload === undefined ? null : payload }) + "\n");
    },
    close() {
      events?.end();
      server.close();
    },
  };
}

function end(res, status) {
  res.writeHead(status);
  res.end();
}
