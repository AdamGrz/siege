// Siege: the game server. No packages needed, only Node 18 or newer. Start it with: node server.js
// It hands out public/index.html and runs the fights. The rules are NOT written here: they are the script inside index.html,
// which this server runs once for every game. So a change to index.html changes the server's rules as well.
'use strict';
const http = require('http'), fs = require('fs'), path = require('path'), zlib = require('zlib'), crypto = require('crypto');
const PORT = process.env.PORT || 3000;
const MAX_GAMES = 40;          // games at the same time
const AWAY = +process.env.AWAY || 180; // seconds a player who lost the connection has to come back
// voice chat: where browsers find out their own address. If two players' networks do not allow a direct connection, a relay (TURN) server helps:
// rent one and set TURN_URL, TURN_USER and TURN_PASS in Render's settings. Without one, such a pair simply does not hear each other
const ICE = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }];
if (process.env.TURN_URL) ICE.push({ urls: process.env.TURN_URL.split(',').map(s => s.trim()), username: process.env.TURN_USER || '', credential: process.env.TURN_PASS || '' });
const EMPTY = 120;             // seconds until a game that nobody is connected to is thrown away

// ---------- the page, and the rules inside it
const PAGE = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
const PAGE_GZ = zlib.gzipSync(PAGE), ETAG = '"' + crypto.createHash('sha1').update(PAGE).digest('hex') + '"';
const script = PAGE.slice(PAGE.lastIndexOf('<script>') + 8, PAGE.lastIndexOf('</script>'));
const at = script.indexOf('const D='), end = script.indexOf('\n', at);
const DATA = JSON.parse(script.slice(at + 8, end).replace(/;\s*$/, '')); // the shapes of soldiers and weapons, shared by all games
const WINDOW = ['window', 'document', 'THREE', 'localStorage', 'sessionStorage', 'location', 'navigator', 'requestAnimationFrame', 'addEventListener', 'D'];
const RULES = new Function(...WINDOW, script.slice(0, at) + script.slice(end));
// there is no screen here: everything that draws talks to this stand-in, which accepts anything and does nothing
const nothing = new Proxy(function () {}, {
  get: (t, k) => k === Symbol.toPrimitive ? () => 0 : k === Symbol.iterator ? function* () {} : k === 'length' ? 0 : k === 'then' ? undefined : nothing,
  set: () => true, apply: () => nothing, construct: () => nothing, has: () => false
});
function newFight(send) {
  const SRV = { send }, store = { getItem: () => null, setItem() {}, removeItem() {} };
  const document = { getElementById: () => nothing, createElement: () => nothing, querySelectorAll: () => [], querySelector: () => nothing, addEventListener() {}, body: nothing };
  RULES({ SIEGE_SERVER: SRV, THREE: nothing, devicePixelRatio: 1, addEventListener() {} }, document, nothing, store, store, { protocol: 'server:', search: '', href: '' }, nothing, () => 0, () => {}, DATA);
  return SRV;
}

// ---------- games
const games = new Map();
const PICK = { mode: ['2', '3', '4'], map: ['r', 'o', '0', '1', '2', '3'], size: ['30,30', '50,50', '75,75', '75,100', '100,125'], fill: ['0', '1', '2'], side: ['0', '1', '2', '3', 'r'], timer: ['0', '120', '180', '300', '600'], priv: ['0', '1'] };
const STANDARD = { mode: '2', map: 'r', size: '75,75', fill: '1', side: 'r', timer: '300', priv: '0' };
function settings(c) {
  c = c && typeof c === 'object' ? c : {}; const o = {};
  for (const k in PICK) o[k] = PICK[k].includes(String(c[k])) ? String(c[k]) : STANDARD[k];
  o.team = Math.max(1, Math.min({ 2: 10, 3: 5, 4: 3 }[o.mode], Math.floor(+c.team) || 3)); o.num = Math.max(1, Math.min(99999, Math.floor(+c.num) || 1));
  if (+o.side >= +o.mode) o.side = 'r';
  if (o.map === 'o' ? !['30,30', '50,50', '75,75'].includes(o.size) : o.size === '30,30') o.size = '50,50';
  return o;
}
const nameOf = n => String(n || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 20) || 'Somebody';
const fail = (text, status = 400) => Object.assign(new Error(text), { status });
class Game {
  constructor(cfg) {
    const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    do this.code = Array.from({ length: 4 }, () => A[crypto.randomInt(A.length)]).join(''); while (games.has(this.code));
    this.cfg = cfg; this.players = []; this.phase = 'wait'; this.fight = null; this.traits = null; this.empty = 0; this.used = Date.now(); games.set(this.code, this);
  }
  add(name, side) {
    const free = Array.from({ length: +this.cfg.mode }, (_, i) => i).filter(i => !this.players.some(p => p.side === i));
    if (this.phase !== 'wait' || !free.length) throw fail('That game is already full');
    const p = { side: free.includes(side) ? side : free[crypto.randomInt(free.length)], name: nameOf(name), token: crypto.randomBytes(18).toString('base64url'), res: null, away: 0, ready: false, gone: false, again: false, kits: null, n: 0, voice: 0, notes: 0 };
    this.players.push(p); this.players.sort((a, b) => a.side - b.side);
    if (this.players.length === +this.cfg.mode) this.toEquip(); else this.tell();
    return { code: this.code, token: p.token, side: p.side };
  }
  send(p, o) { o.n = ++p.n; if (p.res) p.res.write('data: ' + JSON.stringify(o) + '\n\n'); }
  lobby() { return { phase: this.phase, cfg: this.cfg, players: this.players.map(p => ({ side: p.side, name: p.name, on: !!p.res, ready: p.ready, gone: p.gone, v: p.voice })) }; }
  tell() { for (const p of this.players) this.send(p, { lobby: this.lobby() }); }
  mine(p) { return this.traits.slice(p.side * 10, p.side * 10 + this.cfg.team); }
  toEquip() {
    if (!this.fight) this.fight = newFight((side, o) => { const p = this.players.find(p => p.side === side); if (p && this.phase === 'play') this.send(p, o); });
    this.traits = this.fight.prepare(this.cfg); this.phase = 'equip'; for (const p of this.players) { p.ready = false; p.again = false; }
    for (const p of this.players) this.send(p, { lobby: this.lobby(), equip: { traits: this.mine(p), ready: false } });
  }
  tryStart() {
    const in_ = this.players.filter(p => !p.gone); if (this.phase !== 'equip' || !in_.every(p => p.ready)) return this.tell();
    this.phase = 'play'; this.tell(); const K = []; for (const p of this.players) K[p.side] = p.kits;
    this.fight.start(K, this.players.filter(p => p.gone).map(p => p.side));
  }
  // somebody has left, or stayed away too long
  quit(p) {
    if (p.gone) return; p.voice = 0; if (p.res) { p.res.end(); p.res = null; }
    if (this.phase === 'wait') { this.players = this.players.filter(q => q !== p); if (!this.players.length) return games.delete(this.code); return this.tell(); }
    p.gone = true; const left = this.players.filter(q => !q.gone); if (!left.length) return games.delete(this.code);
    if (this.phase === 'equip') { if (left.length < 2) return this.close(p.name + ' has left the game'); return this.tryStart(); }
    this.tell(); this.fight.quit(p.side);
  }
  close(text) { for (const p of this.players) if (p.res) { this.send(p, { gone: text }); p.res.end(); p.res = null; } games.delete(this.code); }
  again(p) {
    if (this.phase !== 'play' || !this.fight.over()) return; p.again = true; const left = this.players.filter(q => !q.gone);
    if (left.length < 2) throw fail('The other players have left'); if (left.every(q => q.again)) this.toEquip();
  }
  second() { // once a second
    for (const p of this.players) p.notes = Math.max(0, p.notes - 1);
    for (const p of [...this.players]) if (!p.gone && !p.res && ++p.away > (this.phase === 'wait' ? 60 : AWAY)) this.quit(p);
    if (this.players.some(p => p.res)) this.empty = 0; else if (++this.empty > EMPTY) return games.delete(this.code);
    if (this.phase === 'play') this.fight.tick();
  }
}
setInterval(() => { for (const g of [...games.values()]) try { g.second(); } catch (e) { console.error('game', g.code, e); } }, 1000);
setInterval(() => { for (const g of games.values()) for (const p of g.players) if (p.res) p.res.write(': still here\n\n'); }, 20000);

// ---------- the web side
function body(req) {
  return new Promise((ok, no) => { let s = ''; req.setEncoding('utf8'); req.on('data', d => { s += d; if (s.length > 60000) { no(fail('Too much data', 413)); req.destroy(); } }); req.on('end', () => { try { const j = JSON.parse(s || '{}'); ok(j && typeof j === 'object' ? j : {}); } catch (e) { no(fail('That was not readable')); } }); req.on('error', no); });
}
function find(code, token) {
  const g = games.get(String(code || '').toUpperCase()), p = g && g.players.find(p => p.token === token);
  if (!p || p.gone) throw fail('The game is no longer there', 404); g.used = Date.now(); return [g, p];
}
const API = {
  create(q) { if (games.size >= MAX_GAMES) throw fail('The server is full. Try again later', 503); const g = new Game(settings(q.cfg)); return g.add(q.name, g.cfg.side === 'r' ? -1 : +g.cfg.side); },
  join(q) { const g = games.get(String(q.code || '').trim().toUpperCase()); if (!g) throw fail('There is no game with that code', 404); return g.add(q.name, -1); },
  // joining (or leaving) the voice chat, and passing on a note from one player's browser to another's. The server never hears anything
  voice(q) { const [g, p] = find(q.code, q.token); p.voice = q.on ? (g.stays = (g.stays || 0) + 1) : 0; g.tell(); return { v: p.voice, ice: ICE }; },
  signal(q) { const [g, p] = find(q.code, q.token), to = g.players.find(o => o.side === q.to && !o.gone), d = q.d; if (!to || to === p || !p.voice || !to.voice || p.voice !== q.me || to.voice !== q.you) return {};
    if (!d || !['offer', 'answer'].includes(d.type) || typeof d.sdp !== 'string' || d.sdp.length > 20000 || p.notes > 60) return {}; p.notes++; g.send(to, { sig: { from: p.side, me: q.me, you: q.you, d: { type: d.type, sdp: d.sdp } } }); return {}; },
  ping(q) { find(q.code, q.token); return {}; },
  leave(q) { const [g, p] = find(q.code, q.token); g.quit(p); return {}; },
  ready(q) { const [g, p] = find(q.code, q.token); if (g.phase !== 'equip') return {}; p.kits = Array.isArray(q.kits) ? q.kits.slice(0, 10) : []; p.ready = true; setImmediate(() => { try { g.tryStart(); } catch (e) { console.error(e); g.close('Something went wrong on the server'); } }); return {}; },
  again(q) { const [g, p] = find(q.code, q.token); g.again(p); return {}; },
  async act(q) { const [g, p] = find(q.code, q.token); if (g.phase === 'play') try { await g.fight.act(p.side, q.a, q); } catch (e) { console.error('act', q.a, e); } return { n: p.n }; }
};
http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x'), json = (o, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(o)); };
  try {
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      if (req.headers['if-none-match'] === ETAG) { res.writeHead(304); return res.end(); }
      const gz = /gzip/.test(req.headers['accept-encoding'] || ''); res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', ETag: ETAG, Vary: 'Accept-Encoding', ...(gz ? { 'Content-Encoding': 'gzip' } : {}) }); return res.end(gz ? PAGE_GZ : PAGE);
    }
    if (req.method === 'GET' && url.pathname === '/api/games') return json({ games: [...games.values()].filter(g => g.phase === 'wait' && g.cfg.priv === '0' && g.players.some(p => p.res)).map(g => ({ code: g.code, host: g.players[0].name, in: g.players.length, cfg: g.cfg })) });
    if (req.method === 'GET' && url.pathname === '/api/stream') {
      const q = url.searchParams; let g, p; try { [g, p] = find(q.get('code'), q.get('token')); } catch (e) { return json({ error: e.message }, 404); }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' }); res.write('retry: 2000\n\n');
      if (p.res) p.res.end(); p.res = res; p.away = 0; req.on('close', () => { if (p.res === res) { p.res = null; if (games.has(g.code)) g.tell(); } });
      if (g.phase === 'equip') g.send(p, { lobby: g.lobby(), equip: { traits: g.mine(p), ready: p.ready } });
      else if (g.phase === 'play') { g.send(p, { lobby: g.lobby(), equip: { traits: g.mine(p), ready: true } }); g.fight.full(); }
      return g.tell();
    }
    if (req.method === 'POST' && url.pathname.startsWith('/api/')) { const f = url.pathname.slice(5); if (Object.prototype.hasOwnProperty.call(API, f)) return json(await API[f](await body(req))); }
    res.writeHead(404); res.end('Not found');
  } catch (e) { if (!e.status) console.error(e); if (!res.headersSent) json({ error: e.status ? e.message : 'Something went wrong on the server' }, e.status || 500); }
}).listen(PORT, () => console.log('Siege is running on port ' + PORT));
process.on('unhandledRejection', e => console.error(e));
