// Phone access while away: a Cloudflare quick tunnel (free, no account) to this laptop,
// locked with a secret key. The key travels only inside the Telegram link sent to the paired chat.
// On the laptop itself (localhost) no key is needed.
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, appendFileSync } from 'node:fs';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { ROOT, PORT } from './config.mjs';

const EXE = path.join(ROOT, 'bin', 'cloudflared.exe');
const COOKIE = 'desk_key';

/** Secret key for remote access: kept in .env as DASH_KEY, created on first run. */
export function dashKey() {
  if (!process.env.DASH_KEY) {
    const k = randomBytes(24).toString('base64url');
    appendFileSync(path.join(ROOT, '.env'), `\nDASH_KEY=${k}\n`);
    process.env.DASH_KEY = k;
  }
  return process.env.DASH_KEY;
}

const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && timingSafeEqual(x, y); };

/** Came in through the tunnel (anything not addressed to localhost)? */
export const isRemote = (req) => !/^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(String(req.headers.host || ''));

/**
 * Gate for remote requests. Returns true if the request was handled here (redirect or refusal).
 * ?key=… sets a 30-day cookie and redirects to a clean URL, so the key does not stay in the address bar.
 */
export function guard(req, res, url) {
  if (!isRemote(req)) return false;
  const key = dashKey();
  const q = url.searchParams.get('key');
  if (q && same(q, key)) {
    res.writeHead(302, {
      'Set-Cookie': `${COOKIE}=${key}; Path=/; Max-Age=${30 * 86400}; HttpOnly; Secure; SameSite=Lax`,
      Location: url.pathname === '/' ? '/' : url.pathname, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
    });
    res.end();
    return true;
  }
  const c = String(req.headers.cookie || '').split(/;\s*/).find((x) => x.startsWith(`${COOKIE}=`));
  if (c && same(c.slice(COOKIE.length + 1), key)) return false;
  res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><body style="background:#0b0e14;color:#e6eaf2;font:16px system-ui;padding:32px"><h1 style="font-size:20px">Trading Desk</h1><p>Locked. Open the dashboard link that your Telegram bot sent you, or send <b>link</b> to the bot to get it again.</p>');
  return true;
}

let child = null, current = null, stopping = false;
export const tunnelUrl = () => current;

/** Start the tunnel; calls onUrl(url) every time a new public address is ready. Restarts itself if it dies. */
export function startTunnel(onUrl, log = console.log) {
  if (!existsSync(EXE)) { log('[remote] bin/cloudflared.exe missing, phone link off'); return; }
  // Leftover tunnels from a desk that was force-closed would keep old links alive: stop them first.
  try { execFileSync('taskkill', ['/IM', 'cloudflared.exe', '/F'], { stdio: 'ignore' }); } catch { /* none running */ }
  const run = () => {
    current = null;
    child = spawn(EXE, ['tunnel', '--url', `http://127.0.0.1:${PORT}`, '--no-autoupdate'], { windowsHide: true });
    const scan = (buf) => {
      const m = String(buf).match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
      if (m && m[0] !== current) { current = m[0]; log(`[remote] phone link ready: ${current}`); onUrl(current); }
    };
    child.stdout.on('data', scan);
    child.stderr.on('data', scan);
    child.on('exit', (code) => {
      current = null; child = null;
      if (!stopping) { log(`[remote] tunnel stopped (code ${code}), retrying in 30 s`); setTimeout(run, 30000); }
    });
  };
  run();
  const stop = () => { stopping = true; try { child?.kill(); } catch { /* gone */ } };
  process.on('exit', stop);
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK']) process.on(sig, () => { stop(); process.exit(0); });
}

/** The link to send: tunnel address + key. */
export const phoneLink = () => (current ? `${current}/?key=${encodeURIComponent(dashKey())}` : null);
