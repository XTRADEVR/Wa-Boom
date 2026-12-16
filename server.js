import express from 'express';
import QRCode from 'qrcode';
import pino from 'pino';
import fs from 'fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason,
  Browsers
} from '@whiskeysockets/baileys';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const INDEX = path.join(PUBLIC_DIR, 'index.html');
const AUTH_DIR = path.join(__dirname, 'auth');
const PORT = Number(process.env.PORT || 3000);

// --- PREFLIGHT: gagal cepat, pesan jelas ---
if (!fs.existsSync(INDEX)) {
  console.error('\n[FATAL] index.html tidak ditemukan.');
  console.error('  dicari di :', INDEX);
  console.error('  cwd       :', process.cwd());
  console.error('  fix       : mkdir public, lalu taruh index.html di dalamnya.\n');
  process.exit(1);
}

const logger = pino({ level: 'silent' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(express.static(PUBLIC_DIR));   // absolut, bukan relatif

let sock = null;
let connected = false;
let qrDataUrl = null;
let running = false;
let stats = { sent: 0, failed: 0, total: 0 };
const sse = new Set();

/* ... fungsi broadcast, log, pushState, normalize, render, connect() SAMA PERSIS ... */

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

app.post('/api/check', async (req, res) => { /* sama */ });
app.post('/api/boom', async (req, res) => { /* sama */ });
app.post('/api/stop', (req, res) => { /* sama */ });
app.post('/api/logout', async (req, res) => { /* sama */ });

// --- 404 yang ngasih tau, bukan diem ---
app.use((req, res) => {
  res.status(404).json({
    error: 'Not found',
    method: req.method,
    path: req.path,
    hint: req.method === 'GET' && req.path.startsWith('/api/boom')
      ? '/api/boom hanya POST. Pakai tombol di UI.'
      : 'UI di http://localhost:' + PORT + '/ — API: POST /api/boom|stop|check|logout, GET /api/stream'
  });
});

const server = app.listen(PORT, () => {
  console.log(`\n  WA-BOOM`);
  console.log(`  UI  : http://localhost:${PORT}/`);
  console.log(`  file: ${INDEX}`);
  console.log(`  auth: ${AUTH_DIR}\n`);
  connect();
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error(`\n[FATAL] Port ${PORT} sudah dipakai proses lain.`);
    console.error(`  fix: PORT=3001 npm start\n`);
    process.exit(1);
  }
  throw e;
});
