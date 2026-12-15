import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const CERT_DIR = path.join(__dirname, '.certs');

const HTTP_PORT = Number(process.env.HTTP_PORT || 3000);
const HTTPS_PORT = Number(process.env.HTTPS_PORT || 3443);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function getLanIPs() {
  const nets = os.networkInterfaces();
  const ips = [];
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) {
        ips.push(net.address);
      }
    }
  }
  return ips;
}

function handleRequest(req, res) {
  const urlPath = (req.url || '/').split('?')[0];
  const relPath = urlPath === '/' ? '/index.html' : urlPath;
  const safePath = path.normalize(relPath).replace(/^(\.\.[/\\])+/, '');
  const fullPath = path.join(PUBLIC_DIR, safePath);

  if (!fullPath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  fs.readFile(fullPath, (err, content) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    const ext = path.extname(fullPath);
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(content);
  });
}

function ensureSelfSignedCert(lanIps) {
  const keyPath = path.join(CERT_DIR, 'key.pem');
  const certPath = path.join(CERT_DIR, 'cert.pem');
  if (fs.existsSync(keyPath) && fs.existsSync(certPath)) {
    return { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) };
  }

  fs.mkdirSync(CERT_DIR, { recursive: true });
  const sanEntries = ['DNS:localhost', 'IP:127.0.0.1', ...lanIps.map((ip) => `IP:${ip}`)];
  const extCfg = path.join(CERT_DIR, 'openssl.cnf');
  fs.writeFileSync(
    extCfg,
    `[req]
distinguished_name = req_distinguished_name
x509_extensions = v3_req
prompt = no

[req_distinguished_name]
CN = PulseSense PPG Local

[v3_req]
subjectAltName = ${sanEntries.join(',')}
`
  );

  execSync(
    `openssl req -x509 -newkey rsa:2048 -nodes -days 365 -keyout "${keyPath}" -out "${certPath}" -config "${extCfg}"`,
    { stdio: 'ignore' }
  );

  return { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) };
}

const lanIps = getLanIPs();

const httpServer = http.createServer(handleRequest);
httpServer.listen(HTTP_PORT, '0.0.0.0', () => {
  console.log(`\nPulseSense PPG Server running:`);
  console.log(`  Local HTTP : http://localhost:${HTTP_PORT}`);
});

try {
  const creds = ensureSelfSignedCert(lanIps);
  const httpsServer = https.createServer(creds, handleRequest);
  httpsServer.listen(HTTPS_PORT, '0.0.0.0', () => {
    console.log(`  Local HTTPS: https://localhost:${HTTPS_PORT}`);
    for (const ip of lanIps) {
      console.log(`  Mobile LAN : https://${ip}:${HTTPS_PORT}  (open on phone for Camera+Flash)`);
    }
    console.log('');
  });
} catch (err) {
  console.warn(`HTTPS disabled (${err.message}). Mobile camera requires HTTPS on non-localhost origins.`);
}
