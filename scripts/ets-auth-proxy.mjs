// ETS authenticating proxy (thesis 5.5): the OGC ETS has no auth parameter, so against the deployed API every
// execution/job test would stop at the gateway's JWT authorizer. This proxy forwards each request to the deployed
// API with a bearer token and rewrites the API origin in response headers and bodies to the proxy origin, so the
// ETS's follow-up requests (Location, links, Link headers) also pass through it. The deployed stack (API Gateway,
// JWT authorizer, facade Lambda, backing services) is exercised unchanged.
// Env: UPSTREAM (https://...amazonaws.com), PUBLIC (http://host.docker.internal:8090), TOKEN, PORT (8090).
// Binds to 127.0.0.1 only; the token never leaves this machine except toward the API.
import http from 'node:http';

const { UPSTREAM, PUBLIC: PUBLIC_ORIGIN, TOKEN, PORT = '8090' } = process.env;
if (!UPSTREAM || !PUBLIC_ORIGIN || !TOKEN) {
  console.error('UPSTREAM, PUBLIC and TOKEN are required');
  process.exit(1);
}
const upstream = UPSTREAM.replace(/\/+$/, '');
const publicOrigin = PUBLIC_ORIGIN.replace(/\/+$/, '');
const rewrite = (s) => s.split(upstream).join(publicOrigin);
const HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'content-encoding', 'content-length', 'host']);
const TEXTUAL = /json|text|xml|multipart|javascript|yaml/i;

http
  .createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const headers = {};
      for (const [k, v] of Object.entries(req.headers)) if (!HOP.has(k) && k !== 'authorization') headers[k] = v;
      headers.authorization = `Bearer ${TOKEN}`;
      const r = await fetch(upstream + req.url, {
        method: req.method,
        headers,
        body: ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(chunks),
        redirect: 'manual',
      });
      const out = {};
      r.headers.forEach((v, k) => {
        if (!HOP.has(k)) out[k] = /^(location|link|content-location)$/i.test(k) ? rewrite(v) : v;
      });
      const buf = Buffer.from(await r.arrayBuffer());
      const body = TEXTUAL.test(r.headers.get('content-type') ?? '') ? Buffer.from(rewrite(buf.toString('utf8'))) : buf;
      res.writeHead(r.status, { ...out, 'content-length': body.length });
      res.end(req.method === 'HEAD' ? undefined : body);
      console.log(`${req.method} ${req.url} -> ${r.status}`);
    } catch (e) {
      console.error(`${req.method} ${req.url} proxy error: ${e}`);
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'urn:geoproc:exception:proxy', detail: String(e) }));
    }
  })
  .listen(Number(PORT), '127.0.0.1', () => console.log(`ets-auth-proxy on 127.0.0.1:${PORT} -> ${upstream}`));
