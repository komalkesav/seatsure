// Dev only: the manual test-mode payment of stage 4.
// - 127.0.0.1:4001 serves pay-test.html and passes /api to the API, so the page
//   and the API share one origin and the API needs no CORS.
// - 127.0.0.1:4002 passes only POST /api/payments/webhook to the API. The
//   cloudflared tunnel points here, so the internet reaches the signed webhook
//   and nothing else (not register, not bookings).
import { readFileSync } from 'node:fs';
import { createServer, request, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';

const apiPort = Number(process.env.PORT ?? 4000);
const pagePort = Number(process.env.PAY_PAGE_PORT ?? 4001);
const hookPort = Number(process.env.PAY_HOOK_PORT ?? 4002);

function forward(req: IncomingMessage, res: ServerResponse): void {
  const upstream = request(
    { host: '127.0.0.1', port: apiPort, path: req.url, method: req.method, headers: req.headers },
    (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers);
      up.pipe(res);
    },
  );
  upstream.on('error', () => {
    if (res.headersSent) res.destroy();
    else res.writeHead(502, { 'content-type': 'application/json' }).end('{"error":"api_unreachable"}');
  });
  req.pipe(upstream);
}

createServer((req, res) => {
  if (req.url?.startsWith('/api/')) return forward(req, res);
  if (req.method === 'GET' && req.url === '/') {
    // Read on every request so edits to the page show without a restart.
    const page = readFileSync(join(__dirname, 'pay-test.html'));
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(page);
    return;
  }
  res.writeHead(404).end();
}).listen(pagePort, '127.0.0.1', () => console.log(`pay page: http://127.0.0.1:${pagePort} (API on ${apiPort})`));

createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/api/payments/webhook') return forward(req, res);
  res.writeHead(404).end();
}).listen(hookPort, '127.0.0.1', () => console.log(`webhook only: http://127.0.0.1:${hookPort} (point the tunnel here)`));
