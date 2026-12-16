import express from 'express';
import QRCode from 'qrcode';
import pino from 'pino';
import fs from 'fs';
import {
  makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason,
  Browsers
} from '@whiskeysockets/baileys';

const PORT = process.env.PORT || 3000;
const AUTH_DIR = './auth';
const logger = pino({ level: 'silent' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(express.static('public'));

let sock = null;
let connected = false;
let qrDataUrl = null;
let running = false;
let stats = { sent: 0, failed: 0, total: 0 };
const sse = new Set();

function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sse) res.write(payload);
}

function log(level, text) {
  const entry = { level, text, t: Date.now() };
  console.log(`[${level}] ${text}`);
  broadcast('log', entry);
}

function pushState() {
  broadcast('state', { connected, running, stats, qr: qrDataUrl });
}

function normalize(raw) {
  if (!raw) return null;
  let d = String(raw).replace(/\D/g, '');
  if (d.startsWith('0')) d = '62' + d.slice(1);
  if (d.startsWith('620')) d = '62' + d.slice(3);
  if (d.length < 8 || d.length > 15) return null;
  return d;
}

function render(tpl, i, total) {
  return String(tpl)
    .replaceAll('{i}', String(i))
    .replaceAll('{total}', String(total))
    .replaceAll('{time}', new Date().toLocaleTimeString('id-ID'));
}

async function connect() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

  let version;
  try {
    ({ version } = await fetchLatestBaileysVersion());
  } catch {
    version = undefined;
  }

  sock = makeWASocket({
    version,
    auth: state,
    logger,
    browser: Browsers.macOS('Desktop'),
    syncFullHistory: false,
    markOnlineOnConnect: false,
    getMessage: async () => undefined
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (u) => {
    const { connection, lastDisconnect, qr } = u;

    if (qr) {
      qrDataUrl = await QRCode.toDataURL(qr, { margin: 1, width: 320 });
      broadcast('qr', { qr: qrDataUrl });
      log('info', 'QR baru dibuat — scan via WhatsApp > Perangkat Tertaut');
    }

    if (connection === 'open') {
      connected = true;
      qrDataUrl = null;
      pushState();
      log('ok', `Terhubung sebagai ${sock.user?.id ?? 'unknown'}`);
    }

    if (connection === 'close') {
      connected = false;
      running = false;
      const code = lastDisconnect?.error?.output?.statusCode;
      pushState();

      if (code === DisconnectReason.loggedOut) {
        log('err', 'Sesi logout. Folder ./auth dihapus, scan ulang.');
        fs.rmSync(AUTH_DIR, { recursive: true, force: true });
        setTimeout(connect, 2000);
      } else {
        log('warn', `Koneksi putus (${code ?? '?'}). Reconnect 3 detik...`);
        setTimeout(connect, 3000);
      }
    }
  });
}

app.get('/api/stream', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  res.write(': ok\n\n');
  sse.add(res);
  pushState();
  req.on('close', () => sse.delete(res));
});

app.post('/api/check', async (req, res) => {
  if (!connected) return res.status(400).json({ error: 'Belum terhubung.' });
  const digits = normalize(req.body.number);
  if (!digits) return res.status(400).json({ error: 'Nomor tidak valid.' });
  try {
    const [result] = await sock.onWhatsApp(digits);
    res.json({ exists: !!result?.exists, jid: result?.jid ?? null });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/boom', async (req, res) => {
  if (!connected || !sock) return res.status(400).json({ error: 'Belum terhubung ke WhatsApp.' });
  if (running) return res.status(409).json({ error: 'Boom masih berjalan. Stop dulu.' });

  const digits = normalize(req.body.number);
  if (!digits) return res.status(400).json({ error: 'Nomor tidak valid. Pakai format 628xxx.' });

  const message = String(req.body.message ?? '').trim();
  if (!message) return res.status(400).json({ error: 'Pesan kosong.' });

  const total = Math.min(Math.max(parseInt(req.body.count) || 20, 1), 5000);
  const base = Math.min(Math.max(parseInt(req.body.interval) || 1200, 200), 60000);
  const jitter = Math.min(Math.max(parseInt(req.body.jitter) || 0, 0), base);
  const typing = req.body.typing !== false;
  const jid = `${digits}@s.whatsapp.net`;

  running = true;
  stats = { sent: 0, failed: 0, total };
  pushState();
  res.json({ ok: true, jid, total });

  (async () => {
    log('info', `MULAI → ${digits} | ${total}x | jeda ${base}–${base + jitter}ms`);

    for (let i = 1; i <= total && running; i++) {
      try {
        if (typing) {
          await sock.sendPresenceUpdate('composing', jid).catch(() => {});
          await sleep(300 + Math.random() * 400);
        }
        await sock.sendMessage(jid, { text: render(message, i, total) });
        stats.sent++;
        log('ok', `#${i}/${total} terkirim`);
      } catch (e) {
        stats.failed++;
        log('err', `#${i}/${total} gagal: ${e.message}`);
      }
      pushState();
      if (i < total && running) await sleep(base + Math.random() * jitter);
    }

    if (typing) await sock.sendPresenceUpdate('paused', jid).catch(() => {});
    running = false;
    pushState();
    log('info', `SELESAI. Terkirim ${stats.sent}, gagal ${stats.failed}.`);
  })();
});

app.post('/api/stop', (req, res) => {
  if (!running) return res.status(409).json({ error: 'Tidak ada proses berjalan.' });
  running = false;
  log('warn', 'Dihentikan manual oleh user.');
  pushState();
  res.json({ ok: true });
});

app.post('/api/logout', async (req, res) => {
  try {
    await sock?.logout();
  } catch {}
  connected = false;
  qrDataUrl = null;
  pushState();
  res.json({ ok: true });
});

app.listen(PORT, () => {
  console.log(`\n  WA-BOOM → http://localhost:${PORT}\n`);
  connect();
});
