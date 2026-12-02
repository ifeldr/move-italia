// Avvia il proxy con Node 18+ (senza Cloudflare), per esempio su un server Debian o in Docker.
//   node proxy/server.mjs            (porta 8787)
//   PORT=9000 ALLOWED_ORIGINS=https://ifeldr.github.io node proxy/server.mjs
import http from 'node:http';
import { safeHandle as handle } from './worker.js';

const port = Number(process.env.PORT || 8787);
const env = {
  ALLOWED_ORIGINS: process.env.ALLOWED_ORIGINS,
  DISABLED_FEEDS: process.env.DISABLED_FEEDS,
};

http.createServer(async (req, res) => {
  try {
    const request = new Request(`http://localhost${req.url}`, {
      method: req.method,
      headers: Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(', ') : v])),
    });
    const response = await handle(request, env);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'text/plain' });
    res.end(String(e));
  }
}).listen(port, () => console.log(`move-italia proxy su http://localhost:${port}`));
