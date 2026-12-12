const express = require('express');
const http = require('http');
const os = require('os');
const path = require('path');
const { Server } = require('socket.io');
const crypto = require('crypto');
const { startKeepAlive } = require('./keep-alive');

// ---------- Admin config ----------
// Checked on the server only — never sent to browsers.
// Override without editing this file:  set ADMIN_USER=you && set ADMIN_PASS=secret && npm start
const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_PASS = process.env.ADMIN_PASS || '007sheam';
const sha = s => crypto.createHash('sha256').update(String(s)).digest();
const safeEq = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));

const PORT = process.env.PORT || 3000;
const HOST = '0.0.0.0';
const ROOM = 'AI CLASSROOM';

const MAX_NAME = 24;
const MAX_MESSAGE = 500;
const MAX_CONFESSION = 280;
const MAX_HISTORY = 300;
const MAX_CONFESSIONS = 200;
const REACTIONS = ['❤️', '😂', '👍', '🔥', '😭', '😮'];
const MAX_FILE = 10 * 1024 * 1024;        // 10 MB per file
const MAX_FILE_STORE = 200 * 1024 * 1024; // 200 MB total in memory

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 1e4 });

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});
app.use(express.static(path.join(__dirname, 'public')));

app.get('/health', (req, res) => {
  res.status(200).json({ ok: true, uptime: Math.round(process.uptime()) });
});

// ---------- File sharing (kept in memory only, tied to the chat message) ----------
const files = new Map(); // fileId -> { name, type, size, buf }
let fileBytes = 0;
function dropFile(msg) {
  const f = msg && msg.file && files.get(msg.file.id);
  if (f) { fileBytes -= f.size; files.delete(msg.file.id); }
}
function fileName(raw) {
  let n = '';
  try { n = decodeURIComponent(String(raw || '')); } catch { n = ''; }
  n = n.replace(/[\u0000-\u001F\u007F\\/:*?"<>|]/g, '_').trim().slice(0, 120);
  return n || 'file';
}

app.post('/upload', express.raw({ type: () => true, limit: MAX_FILE }), (req, res) => {
  const socket = io.sockets.sockets.get(String(req.get('x-socket-id') || ''));
  const user = socket && users.get(socket.id);
  if (!user) return res.status(401).json({ ok: false, error: 'Not in the classroom.' });
  if (blocked(socket, user)) return res.status(403).json({ ok: false, error: 'You cannot share files right now.' });
  if (!limiter(socket, 'file', 60000, 5)) return res.status(429).json({ ok: false, error: 'Too many uploads — slow down.' });
  const buf = req.body;
  if (!Buffer.isBuffer(buf) || !buf.length) return res.status(400).json({ ok: false, error: 'Empty file.' });
  const id = crypto.randomBytes(12).toString('hex');
  files.set(id, { name: fileName(req.get('x-file-name')), size: buf.length, buf, owner: user.uid, claimed: false });
  fileBytes += buf.length;
  // Uploads that never get attached to a message are discarded after 5 minutes
  setTimeout(() => { const f = files.get(id); if (f && !f.claimed) { fileBytes -= f.size; files.delete(id); } }, 300000).unref();
  // Evict the oldest shared files if the in-memory store is full
  for (const m of messages) {
    if (fileBytes <= MAX_FILE_STORE) break;
    if (m.file && m.file.id !== id && files.has(m.file.id)) { dropFile(m); m.file.expired = true; io.emit('fileExpired', { id: m.id }); }
  }
  res.json({ ok: true, fileId: id });
});

app.get('/file/:id', (req, res) => {
  const f = files.get(req.params.id);
  if (!f) return res.status(404).send('File is no longer available.');
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Length', f.size);
  res.setHeader('Content-Disposition', `attachment; filename="download"; filename*=UTF-8''${encodeURIComponent(f.name)}`);
  res.send(f.buf);
});

// ---------- In-memory state (nothing is written to disk) ----------
const users = new Map(); // socket.id -> { uid, name, anonymous }
const messages = [];
const confessions = [];
let totalMessages = 0;
let nextId = 1;
let locked = false; // when true only admins can send chat messages
const bans = new Map(); // banId -> { ip, label, time }   (memory only; cleared on restart)
const loginFails = new Map(); // ip -> { count, until }

// ---------- Helpers ----------
function clean(value, max) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F​-‏‪-‮⁦-⁩]/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, max);
}

// @mentions: match "@Name" (case-insensitive) against people currently online
function findMentions(text, selfUid) {
  const lower = text.toLowerCase();
  const out = [];
  const seen = new Set();
  for (const u of users.values()) {
    if (u.uid === selfUid || seen.has(u.uid)) continue;
    const tag = '@' + u.name.toLowerCase();
    let i = lower.indexOf(tag);
    while (i !== -1) {
      const next = lower.charAt(i + tag.length);
      if (!next || !/[\p{L}\p{N}_]/u.test(next)) { seen.add(u.uid); out.push({ uid: u.uid, name: u.name }); break; }
      i = lower.indexOf(tag, i + 1);
    }
  }
  return out;
}

function randomUid() {
  return Math.random().toString(36).slice(2, 10);
}

function anonNumberInUse(n) {
  for (const u of users.values()) if (u.anonNumber === n) return true;
  return false;
}

function newAnonNumber() {
  for (let i = 0; i < 200; i++) {
    const n = Math.floor(1000 + Math.random() * 9000);
    if (!anonNumberInUse(n)) return n;
  }
  return Math.floor(10000 + Math.random() * 90000);
}

function publicUsers() {
  return [...users.values()].map(u => ({ uid: u.uid, name: u.name, anonymous: u.anonymous }));
}

function stats() {
  return { online: users.size, totalMessages, room: ROOM };
}

// Reactions are stored as { emoji: Set(uid) } and serialised as { emoji: [uid, ...] }
function serialize(item) {
  const reactions = {};
  for (const [emoji, set] of Object.entries(item.reactions)) {
    if (set.size) reactions[emoji] = [...set];
  }
  return { ...item, reactions };
}

function broadcastUsers() {
  io.emit('users', { users: publicUsers(), stats: stats() });
  pushAdmin();
}

// ----- admin helpers -----
const ipOf = s => {
  const fwd = s.handshake.headers && s.handshake.headers['x-forwarded-for'];
  const raw = fwd ? String(fwd).split(',')[0].trim() : String(s.handshake.address || '');
  return raw.replace(/^::ffff:/, '');
};
const isBannedIp = ip => [...bans.values()].some(b => b.ip === ip);

function adminState() {
  return {
    locked,
    users: [...users.entries()].map(([sid, u]) => {
      const s = io.sockets.sockets.get(sid);
      return { uid: u.uid, name: u.name, anonymous: u.anonymous, muted: !!u.muted, admin: !!(s && s.data.admin) };
    }),
    bans: [...bans.entries()].map(([id, b]) => ({ id, label: b.label, time: b.time }))
  };
}
function pushAdmin() {
  io.to('admins').emit('admin:state', adminState());
}
function findSocketByUid(uid) {
  for (const [sid, u] of users) if (u.uid === uid) return io.sockets.sockets.get(sid);
  return null;
}
// Returns true (and tells the user why) if this user may not post right now.
function blocked(socket, user, opts = {}) {
  if (socket.data.admin) return false;
  if (user.muted) { socket.emit('notice', { text: '🔇 You have been muted by an admin.' }); return true; }
  if (locked && !opts.ignoreLock) { socket.emit('notice', { text: '🔒 Chat is locked by an admin.' }); return true; }
  return false;
}

function systemMessage(text) {
  io.emit('system', { text, time: Date.now() });
}

// Very small per-socket rate limiter
function limiter(socket, key, perMs, max) {
  socket.data.rl = socket.data.rl || {};
  const now = Date.now();
  const arr = (socket.data.rl[key] = (socket.data.rl[key] || []).filter(t => now - t < perMs));
  if (arr.length >= max) return false;
  arr.push(now);
  return true;
}

// ---------- Socket.IO ----------
// Banned IPs are refused at the door.
io.use((socket, next) => (isBannedIp(ipOf(socket)) ? next(new Error('banned')) : next()));

io.on('connection', socket => {
  socket.on('join', (payload, ack) => {
    if (users.has(socket.id)) return;
    payload = payload && typeof payload === 'object' ? payload : {};
    const anonymous = payload.anonymous === true;
    let name;
    let anonNumber = null;

    if (anonymous) {
      const wanted = Number(payload.anonNumber);
      anonNumber =
        Number.isInteger(wanted) && wanted >= 1000 && wanted <= 99999 && !anonNumberInUse(wanted)
          ? wanted
          : newAnonNumber();
      name = `Anonymous #${anonNumber}`;
    } else {
      name = clean(payload.name, MAX_NAME).replace(/\s+/g, ' ');
      if (!name) {
        if (typeof ack === 'function') ack({ ok: false, error: 'Please enter a display name.' });
        return;
      }
      // Don't let people impersonate anonymous identities
      if (/^anonymous\b/i.test(name)) name = name.replace(/^anonymous/i, 'Anon');
    }

    const user = { uid: randomUid(), name, anonymous, anonNumber };
    users.set(socket.id, user);
    socket.join('room');

    if (typeof ack === 'function') {
      ack({
        ok: true,
        me: { uid: user.uid, name: user.name, anonymous, anonNumber },
        reactions: REACTIONS,
        messages: messages.map(serialize),
        confessions: confessions.map(serialize),
        users: publicUsers(),
        stats: stats(),
        locked,
        limits: { message: MAX_MESSAGE, confession: MAX_CONFESSION, name: MAX_NAME }
      });
    }
    socket.broadcast.emit('system', { text: `👻 ${user.name} joined the classroom`, time: Date.now() });
    broadcastUsers();
  });

  socket.on('message', text => {
    const user = users.get(socket.id);
    if (!user || !limiter(socket, 'msg', 5000, 8)) return;
    if (blocked(socket, user)) return;
    let file = null;
    let replyTo = null;
    if (text && typeof text === 'object' && text.replyTo != null) {
      const orig = messages.find(x => x.id === text.replyTo);
      if (orig) replyTo = { id: orig.id, name: orig.name, anonymous: orig.anonymous, text: (orig.text || (orig.file ? '📎 ' + orig.file.name : '')).slice(0, 100) };
    }
    if (text && typeof text === 'object') {
      if (text.fileId != null) {
        const f = files.get(String(text.fileId));
        if (!f || f.claimed || f.owner !== user.uid) return;
        f.claimed = true;
        file = { id: String(text.fileId), name: f.name, size: f.size };
      }
      text = text.text;
    }
    text = clean(text, MAX_MESSAGE);
    if (!text && !file) return;
    const msg = {
      id: nextId++,
      uid: user.uid,
      name: user.name,
      anonymous: user.anonymous,
      text,
      time: Date.now(),
      reactions: {}
    };
    if (file) msg.file = file;
    if (replyTo) msg.replyTo = replyTo;
    const mentions = findMentions(text, user.uid);
    if (mentions.length) msg.mentions = mentions;
    messages.push(msg);
    if (messages.length > MAX_HISTORY) dropFile(messages.shift());
    totalMessages++;
    io.emit('message', serialize(msg));
    io.emit('stats', stats());
    socket.data.typing = false;
    broadcastTyping();
  });

  socket.on('typing', isTyping => {
    const user = users.get(socket.id);
    if (!user) return;
    socket.data.typing = !!isTyping;
    broadcastTyping();
  });

  socket.on('confession', text => {
    const user = users.get(socket.id);
    if (!user || !limiter(socket, 'conf', 30000, 3)) return;
    if (blocked(socket, user, { ignoreLock: true })) return;
    text = clean(text, MAX_CONFESSION);
    if (!text) return;
    // Deliberately NO author information is stored with a confession.
    const c = { id: nextId++, text, time: Date.now(), reactions: {} };
    confessions.push(c);
    if (confessions.length > MAX_CONFESSIONS) confessions.shift();
    io.emit('confession', serialize(c));
  });

  socket.on('react', ({ kind, id, emoji } = {}) => {
    const user = users.get(socket.id);
    if (!user || !limiter(socket, 'react', 5000, 20)) return;
    if (blocked(socket, user, { ignoreLock: true })) return;
    if (!REACTIONS.includes(emoji)) return;
    const list = kind === 'confession' ? confessions : kind === 'message' ? messages : null;
    if (!list) return;
    const item = list.find(x => x.id === id);
    if (!item) return;
    const set = (item.reactions[emoji] = item.reactions[emoji] || new Set());
    if (set.has(user.uid)) set.delete(user.uid);
    else set.add(user.uid);
    io.emit('reactions', { kind, id, reactions: serialize(item).reactions });
  });

  // ---------- Admin ----------
  const isAdmin = () => socket.data.admin === true;
  const done = (ack, res) => typeof ack === 'function' && ack(res);

  socket.on('admin:login', (p, ack) => {
    const ip = ipOf(socket);
    const f = loginFails.get(ip) || { count: 0, until: 0 };
    if (f.until > Date.now()) {
      return done(ack, { ok: false, error: `Too many attempts. Try again in ${Math.ceil((f.until - Date.now()) / 1000)}s.` });
    }
    p = p && typeof p === 'object' ? p : {};
    if (safeEq(p.username, ADMIN_USER) && safeEq(p.password, ADMIN_PASS)) {
      loginFails.delete(ip);
      socket.data.admin = true;
      socket.join('admins');
      done(ack, { ok: true });
      socket.emit('admin:state', adminState());
      pushAdmin();
    } else {
      f.count++;
      if (f.count >= 5) { f.until = Date.now() + 60000; f.count = 0; }
      loginFails.set(ip, f);
      done(ack, { ok: false, error: 'Wrong username or password.' });
    }
  });

  socket.on('admin:kick', (uid, ack) => {
    if (!isAdmin()) return;
    const t = findSocketByUid(uid);
    if (!t || t.data.admin) return done(ack, { ok: false, error: 'Cannot kick that user.' });
    t.emit('kicked');
    setTimeout(() => t.disconnect(true), 150);
    done(ack, { ok: true });
  });

  socket.on('admin:ban', (uid, ack) => {
    if (!isAdmin()) return;
    const t = findSocketByUid(uid);
    if (!t || t.data.admin) return done(ack, { ok: false, error: 'Cannot ban that user.' });
    const ip = ipOf(t);
    if (ip === ipOf(socket)) {
      return done(ack, { ok: false, error: "That user is on the same device/IP as you (e.g. testing on one computer), so banning would lock you out too." });
    }
    const label = users.get(t.id).name;
    bans.set(crypto.randomBytes(4).toString('hex'), { ip, label, time: Date.now() });
    // disconnect every connection coming from that address
    for (const s of io.sockets.sockets.values()) {
      if (ipOf(s) === ip && !s.data.admin) { s.emit('banned'); setTimeout(() => s.disconnect(true), 150); }
    }
    done(ack, { ok: true });
    pushAdmin();
  });

  socket.on('admin:unban', (id, ack) => {
    if (!isAdmin()) return;
    bans.delete(id);
    done(ack, { ok: true });
    pushAdmin();
  });

  socket.on('admin:mute', (p, ack) => {
    if (!isAdmin() || !p) return;
    const t = findSocketByUid(p.uid);
    const u = t && users.get(t.id);
    if (!u || t.data.admin) return done(ack, { ok: false, error: 'Cannot mute that user.' });
    u.muted = !!p.muted;
    t.emit('notice', { text: u.muted ? '🔇 You have been muted by an admin.' : '🔊 You can chat again.' });
    done(ack, { ok: true });
    pushAdmin();
  });

  socket.on('admin:delete', (p, ack) => {
    if (!isAdmin() || !p) return;
    const list = p.kind === 'confession' ? confessions : p.kind === 'message' ? messages : null;
    if (!list) return;
    const i = list.findIndex(x => x.id === p.id);
    if (i === -1) return done(ack, { ok: false });
    if (p.kind === 'message') dropFile(list[i]);
    list.splice(i, 1);
    io.emit('deleted', { kind: p.kind, id: p.id });
    done(ack, { ok: true });
  });

  socket.on('admin:clear', (kind, ack) => {
    if (!isAdmin()) return;
    if (kind === 'messages') {
      messages.forEach(dropFile);
      messages.length = 0;
      totalMessages = 0;
      io.emit('cleared', { kind });
      io.emit('stats', stats());
      systemMessage('🧹 Chat was cleared by an admin');
    } else if (kind === 'confessions') {
      confessions.length = 0;
      io.emit('cleared', { kind });
    } else return;
    done(ack, { ok: true });
  });

  socket.on('admin:lock', (value, ack) => {
    if (!isAdmin()) return;
    locked = !!value;
    io.emit('locked', locked);
    systemMessage(locked ? '🔒 Chat locked by an admin' : '🔓 Chat unlocked');
    done(ack, { ok: true });
    pushAdmin();
  });

  socket.on('admin:announce', (text, ack) => {
    if (!isAdmin()) return;
    text = clean(text, 200);
    if (!text) return done(ack, { ok: false });
    io.emit('announcement', { text, time: Date.now() });
    done(ack, { ok: true });
  });

  socket.on('disconnect', () => {
    const user = users.get(socket.id);
    if (!user) return;
    users.delete(socket.id);
    systemMessage(`${user.name} left the classroom`);
    broadcastUsers();
    broadcastTyping();
  });
});

function broadcastTyping() {
  const typing = [];
  for (const [id, s] of io.sockets.sockets) {
    const u = users.get(id);
    if (u && s.data.typing) typing.push({ uid: u.uid, name: u.name });
  }
  io.emit('typing', typing);
}

// ---------- Start ----------
function lanAddresses() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const i of list || []) {
      if (i.family === 'IPv4' && !i.internal) out.push({ name, address: i.address });
    }
  }
  // Prefer typical home/school ranges first, virtual adapters last
  const score = a =>
    (/vmware|virtual|vbox|vethernet|wsl|docker|hyper-v/i.test(a.name) ? 10 : 0) +
    (a.address.startsWith('192.168.') ? 0 : a.address.startsWith('10.') ? 1 : a.address.startsWith('172.') ? 2 : 3);
  return out.sort((a, b) => score(a) - score(b));
}

server.listen(PORT, HOST, () => {
  const line = '─'.repeat(52);
  console.log(`\n${line}`);
  console.log('  GhostChat — Your classroom. Your network. Your conversation.');
  console.log(line);
  console.log(`  GhostChat running at http://localhost:${PORT}`);
  const ips = lanAddresses();
  if (ips.length) {
    ips.forEach((ip, idx) =>
      console.log(`  LAN access${idx === 0 ? ' ' : '*'}: http://${ip.address}:${PORT}   (${ip.name})`)
    );
    console.log('\n  Share the LAN address with classmates on the same Wi-Fi.');
  } else {
    console.log('  No LAN IPv4 address found — are you connected to Wi-Fi?');
  }
  console.log('  If classmates cannot connect, allow Node.js through Windows Firewall.');
  console.log(`${line}\n`);

  const keepAliveUrl = process.env.KEEP_ALIVE_URL || process.env.RENDER_EXTERNAL_URL;
  if (keepAliveUrl && process.env.KEEP_ALIVE !== 'false') {
    startKeepAlive({
      url: keepAliveUrl,
      intervalMs: Number(process.env.KEEP_ALIVE_INTERVAL_MS) || 10 * 60 * 1000,
      unref: true
    });
  }
});
