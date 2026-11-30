import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';

const digest = value => createHash('sha256').update(value).digest();

export const sameSecret = (left, right) => timingSafeEqual(digest(left), digest(right));

export function verifyWebhook(res, url, verifyToken) {
  const query = url.searchParams;
  if (query.get('hub.mode') !== 'subscribe' || !sameSecret(query.get('hub.verify_token') || '', verifyToken)) {
    res.writeHead(403).end('Verificação inválida.');
    return;
  }
  const challenge = query.get('hub.challenge');
  if (!challenge) {
    res.writeHead(400).end('Desafio ausente.');
    return;
  }
  res.writeHead(200, {
    'Content-Type': 'text/plain; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  }).end(challenge);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const token = process.env.META_VERIFY_TOKEN;
  if (!token) throw new Error('Defina a variável META_VERIFY_TOKEN.');
  const port = Number(process.env.PORT || process.env.NATUS_PORT || 8787);
  const host = process.env.NATUS_BIND_HOST || '127.0.0.1';
  createServer((req, res) => {
    const url = URL.parse(req.url, 'http://127.0.0.1');
    if (!url) return res.writeHead(400).end();
    if (url.pathname === '/healthz' && req.method === 'GET') return res.writeHead(200).end('OK');
    if (url.pathname !== '/webhook') return res.writeHead(404).end();
    if (req.method === 'GET') return verifyWebhook(res, url, token);
    if (req.method === 'POST') return res.writeHead(503).end('Aguardando a ativação do WhatsApp.');
    res.writeHead(405, { Allow: 'GET, POST' }).end();
  }).listen(port, host, () => console.log(`Verificação do webhook ativa na porta ${port}`));
}
