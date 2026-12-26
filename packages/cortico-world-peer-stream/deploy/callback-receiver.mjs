#!/usr/bin/env node
// Minimal peer-stream callback receiver (default 127.0.0.1:7850, POST /v1/messages).
// PEER_CALLBACK_TOKEN=<same as peer-stream callbackTokenSecret> PEER_CALLBACK_OUT=callbacks.jsonl node callback-receiver.mjs
import { createServer } from 'node:http';
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const PORT = Number(process.env.PEER_CALLBACK_PORT || 7850);
const TOKEN = process.env.PEER_CALLBACK_TOKEN || '';
const OUT = resolve(process.env.PEER_CALLBACK_OUT || 'callbacks.jsonl');
mkdirSync(dirname(OUT), { recursive: true });

createServer((req, res) => {
  if (req.method !== 'POST') { res.writeHead(405).end(); return; }
  if (TOKEN && req.headers.authorization !== `Bearer ${TOKEN}`) { res.writeHead(401).end(); return; }
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => {
    try {
      appendFileSync(OUT, JSON.stringify({ ts: new Date().toISOString(), ...JSON.parse(body || '{}') }) + '\n');
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
    } catch { res.writeHead(400).end(); }
  });
}).listen(PORT, '127.0.0.1', () => console.error(`callback receiver on http://127.0.0.1:${PORT} -> ${OUT}`));
