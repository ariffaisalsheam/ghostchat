(() => {
  'use strict';

  const $ = id => document.getElementById(id);
  const socket = io();
  const TITLE = 'GhostChat - Chat freely!';

  // ---------- State ----------
  let mode = 'name';
  let me = null;
  let identity = null; // used to silently re-join after a dropped connection
  let REACTIONS = ['❤️', '😂', '👍', '🔥', '😭', '😮'];
  let limits = { message: 500, confession: 280, name: 24 };
  let typingTimer = null;
  let isTyping = false;
  let unseen = 0;
  let unreadTitle = 0;
  let last = null; // last rendered message { uid, time, el } for grouping
  let isAdmin = false;
  let adminCreds = null; // kept in memory only, used to re-authenticate after a reconnect
  let locked = false;
  let adminData = null;
  const msgEls = new Map();
  const confEls = new Map();
  let anonPreview = rollAnon();

  const EMOJIS = ['😀','😂','🤣','😊','😍','😎','🤔','😅','😭','😮','😴','🥳','🤯','🙃','😬','🫡',
    '👍','👎','👏','🙌','🙏','💪','👀','🤝','❤️','🔥','💀','👻','🎉','💯','☕','📚',
    '💻','🧠','🤖','⚡','🚀','🎯','📝','✅'];

  // ---------- Helpers ----------
  function rollAnon() { return Math.floor(1000 + Math.random() * 9000); }
  const fmtTime = ts => new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  function hue(str) {
    let h = 0;
    for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) >>> 0;
    return h % 360;
  }
  function colorFor(str) { const h = hue(str); return `linear-gradient(135deg, hsl(${h} 70% 56%), hsl(${(h + 55) % 360} 70% 44%))`; }
  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text; // textContent => no HTML injection (XSS-safe)
    return e;
  }
  function ghostSvg() {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    const use = document.createElementNS(ns, 'use');
    use.setAttribute('href', '#ghost');
    svg.append(use);
    return svg;
  }
  function makeAvatar(name, anonymous) {
    if (anonymous) {
      const a = el('div', 'avatar ghosty');
      const g = ghostSvg();
      g.style.color = `hsl(${hue(name)} 80% 78%)`;
      a.append(g);
      return a;
    }
    const a = el('div', 'avatar', (Array.from(name)[0] || '?'));
    a.style.background = colorFor(name);
    return a;
  }
  let toastTimer;
  function toast(text, ms = 2600) {
    const t = $('toast');
    t.textContent = text;
    t.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.add('hidden'), ms);
  }
  function burst(emoji, x, y) {
    for (let i = 0; i < 6; i++) {
      const b = el('span', 'burst', emoji);
      b.style.left = x + 'px';
      b.style.top = y + 'px';
      b.style.setProperty('--dx', (Math.random() * 90 - 45) + 'px');
      b.style.setProperty('--dy', -(40 + Math.random() * 70) + 'px');
      b.style.setProperty('--r', (Math.random() * 60 - 30) + 'deg');
      b.style.animationDelay = (i * 40) + 'ms';
      document.body.append(b);
      setTimeout(() => b.remove(), 1200);
    }
  }
  function react(kind, id, emoji, evt) {
    socket.emit('react', { kind, id, emoji });
    const r = evt && evt.currentTarget ? evt.currentTarget.getBoundingClientRect() : null;
    burst(emoji, r ? r.left + r.width / 2 : innerWidth / 2, r ? r.top : innerHeight / 2);
  }

  // ---------- Landing ----------
  const nameInput = $('displayName');
  function applyMode(m) {
    mode = m;
    document.querySelectorAll('.mode-card').forEach(c => {
      const on = c.dataset.mode === m;
      c.classList.toggle('active', on);
      c.setAttribute('aria-checked', on);
    });
    $('landingError').textContent = '';
    $('rerollBtn').classList.toggle('hidden', m !== 'anon');
    if (m === 'anon') {
      nameInput.disabled = true;
      nameInput.value = `Anonymous #${anonPreview}`;
      $('landingHint').textContent = '👻 Nobody will know it’s you. Roll the dice for a different number.';
    } else {
      nameInput.disabled = false;
      nameInput.value = '';
      $('landingHint').textContent = 'Your name is visible to everyone in the room.';
      nameInput.focus();
    }
  }
  document.querySelectorAll('.mode-card').forEach(c => c.addEventListener('click', () => applyMode(c.dataset.mode)));
  $('rerollBtn').addEventListener('click', () => { anonPreview = rollAnon(); nameInput.value = `Anonymous #${anonPreview}`; });
  nameInput.addEventListener('keydown', e => { if (e.key === 'Enter') enter(); });
  $('enterBtn').addEventListener('click', enter);

  function enter() {
    const btn = $('enterBtn');
    const payload = mode === 'anon'
      ? { anonymous: true, anonNumber: anonPreview }
      : { anonymous: false, name: nameInput.value.trim() };
    if (!payload.anonymous && !payload.name) {
      $('landingError').textContent = 'Please enter a display name.';
      nameInput.focus();
      return;
    }
    if (!socket.connected) { $('landingError').textContent = 'Not connected to the server yet — one moment…'; return; }
    btn.disabled = true;
    socket.emit('join', payload, res => {
      btn.disabled = false;
      if (!res || !res.ok) { $('landingError').textContent = (res && res.error) || 'Could not join.'; return; }
      startSession(res);
    });
  }

  function startSession(res) {
    me = res.me;
    identity = me.anonymous ? { anonymous: true, anonNumber: me.anonNumber } : { anonymous: false, name: me.name };
    REACTIONS = res.reactions || REACTIONS;
    limits = res.limits || limits;
    applyLock(res.locked);
    $('input').maxLength = limits.message;
    $('confInput').maxLength = limits.confession;
    $('confCount').textContent = `0 / ${limits.confession}`;
    buildEmojiPicker();
    $('landing').classList.add('hidden');
    $('app').classList.remove('hidden');
    loadHistory(res.messages, res.confessions);
    renderUsers(res.users);
    renderStats(res.stats);
    setConn('on');
    scrollBottom(true);
    $('input').focus();
  }

  function loadHistory(messages, confessions) {
    $('messages').querySelectorAll('.msg, .sys').forEach(n => n.remove());
    msgEls.clear(); last = null;
    messages.forEach(m => addMessage(m, true));
    $('confList').querySelectorAll('.conf-card').forEach(n => n.remove());
    confEls.clear();
    confessions.forEach(c => addConfession(c));
    toggleEmpty();
  }

  // ---------- Connection indicator ----------
  function setConn(state) {
    $('connDot').className = 'dot' + (state === 'on' ? '' : state === 'wait' ? ' wait' : ' off');
    $('stConn').textContent = state === 'on' ? '🟢 Connected' : state === 'wait' ? '🟡 Reconnecting…' : '🔴 Disconnected';
  }
  socket.on('connect', () => {
    if (me && identity) {
      if (adminCreds) socket.emit('admin:login', adminCreds, () => {});
      socket.emit('join', identity, res => {
        if (res && res.ok) {
          me = res.me;
          applyLock(res.locked);
          if (me.anonymous) identity.anonNumber = me.anonNumber;
          loadHistory(res.messages, res.confessions);
          renderUsers(res.users);
          renderStats(res.stats);
          setConn('on');
          toast('👻 Back online');
          scrollBottom(true);
        }
      });
    }
  });
  socket.on('disconnect', () => { if (me) { setConn('wait'); toast('Connection lost — reconnecting…', 4000); } });
  socket.io.on('reconnect_failed', () => setConn('off'));
  socket.on('connect_error', err => {
    if (err && err.message === 'banned') return showBlock('🚫 You have been banned', 'An admin removed you from this classroom.');
    if (me) setConn('off');
  });
  socket.on('banned', () => { showBlock('🚫 You have been banned', 'An admin removed you from this classroom.'); socket.disconnect(); });
  socket.on('kicked', () => { showBlock('👢 You were removed', 'An admin removed you from the classroom. You can reload to join again.'); socket.disconnect(); });
  function showBlock(title, text) {
    $('blockTitle').textContent = title;
    $('blockText').textContent = text;
    $('blockScreen').classList.remove('hidden');
  }
  $('blockReload').addEventListener('click', () => location.reload());

  socket.on('notice', n => toast(n.text, 3500));

  // ---------- Online users & stats ----------
  function renderUsers(users) {
    onlineUsers = users;
    const list = $('userList');
    list.textContent = '';
    users.forEach(u => {
      const isMe = me && u.uid === me.uid;
      const li = el('li', isMe ? 'me' : '');
      const av = makeAvatar(u.name, u.anonymous);
      const wrap = el('span', 'presence');
      wrap.append(av);
      li.append(wrap, el('span', 'uname', u.name));
      if (isMe) li.append(el('span', 'you', 'YOU'));
      list.append(li);
    });
    $('sideCount').textContent = users.length;
  }
  function renderStats(s) {
    if (!s) return;
    $('onlineCount').textContent = `${s.online} ONLINE`;
    $('stOnline').textContent = `👥 ${s.online} online`;
    $('stMsgs').textContent = `💬 ${s.totalMessages} message${s.totalMessages === 1 ? '' : 's'}`;
    const stRoom = $('stRoom'); if (stRoom) stRoom.textContent = '';
  }
  socket.on('users', d => { renderUsers(d.users); renderStats(d.stats); });
  socket.on('stats', renderStats);

  // ---------- Messages ----------
  const messagesEl = $('messages');
  const nearBottom = () => messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 90;
  function scrollBottom(force) {
    if (force) messagesEl.style.scrollBehavior = 'auto';
    messagesEl.scrollTop = messagesEl.scrollHeight;
    messagesEl.style.scrollBehavior = '';
    unseen = 0;
    $('jumpBtn').classList.add('hidden');
  }
  messagesEl.addEventListener('scroll', () => { if (nearBottom()) { unseen = 0; $('jumpBtn').classList.add('hidden'); } });
  $('jumpBtn').addEventListener('click', () => scrollBottom());

  function toggleEmpty() {
    $('empty').style.display = messagesEl.querySelector('.msg, .sys') ? 'none' : '';
  }

  function makeReactBar(kind, id, msg) {
    const bar = el('div', 'react-bar');
    if (msg) {
      const rb = el('button', '', '↩️');
      rb.type = 'button';
      rb.title = 'Reply';
      rb.setAttribute('aria-label', 'Reply');
      rb.addEventListener('click', e => { e.stopPropagation(); setReply(msg); closeTapped(); });
      bar.append(rb);
    }
    REACTIONS.forEach(emoji => {
      const b = el('button', '', emoji);
      b.type = 'button';
      b.setAttribute('aria-label', `React ${emoji}`);
      b.addEventListener('click', e => { e.stopPropagation(); react(kind, id, emoji, e); closeTapped(); });
      bar.append(b);
    });
    const del = el('button', 'admin-del', '🗑');
    del.type = 'button';
    del.title = 'Delete (admin)';
    del.addEventListener('click', e => { e.stopPropagation(); socket.emit('admin:delete', { kind, id }); });
    bar.append(del);
    return bar;
  }

  const touchOnly = matchMedia('(hover: none)');
  function closeTapped() { document.querySelectorAll('.tapped').forEach(n => n.classList.remove('tapped')); }
  document.addEventListener('click', e => {
    if (!e.target.closest('.emoji-wrap')) $('emojiPicker').classList.add('hidden');
    if (!e.target.closest('.msg, .conf-card')) closeTapped();
  });

  function addMessage(m, bulk) {
    const stick = nearBottom();
    const mine = me && m.uid === me.uid;
    const cont = !!(last && last.uid === m.uid && m.time - last.time < 120000 && messagesEl.lastElementChild === last.el);

    const wrap = el('div', 'msg' + (mine ? ' mine' : '') + (m.anonymous ? ' anon' : '') + (cont ? ' cont' : ''));
    wrap.dataset.id = m.id;
    const body = el('div', 'msg-body');
    const meta = el('div', 'msg-meta');
    meta.append(el('span', 'who' + (m.anonymous ? ' anon' : ''), m.name), el('span', '', fmtTime(m.time)));
    const bubble = el('div', 'bubble');
    if (m.replyTo) {
      const q = el('div', 'quote');
      q.append(el('b', '', m.replyTo.name), el('span', '', m.replyTo.text));
      q.addEventListener('click', e => {
        e.stopPropagation();
        const t = messagesEl.querySelector(`.msg[data-id="${m.replyTo.id}"]`);
        if (!t) return toast('Original message is gone');
        t.scrollIntoView({ block: 'center', behavior: 'smooth' });
        t.classList.remove('flash'); void t.offsetWidth; t.classList.add('flash');
      });
      bubble.append(q);
    }
    if (m.text) bubble.append(renderText(m.text, m.mentions));
    const mentionedMe = !!(me && m.mentions && m.mentions.some(x => x.uid === me.uid));
    if (mentionedMe) wrap.classList.add('mentioned');
    if (!m.text) bubble.classList.add('file-only');
    if (m.file) bubble.append(makeFileCard(m));
    bubble.title = fmtTime(m.time);
    const reactRow = el('div', 'react-row');
    body.append(meta, bubble, reactRow, makeReactBar('message', m.id, m));
    wrap.append(makeAvatar(m.name, m.anonymous), body);

    bubble.addEventListener('dblclick', e => {
      if (window.getSelection) window.getSelection().removeAllRanges();
      socket.emit('react', { kind: 'message', id: m.id, emoji: '❤️' });
      burst('❤️', e.clientX, e.clientY);
    });
    bubble.addEventListener('click', e => {
      if (!touchOnly.matches) return;
      e.stopPropagation();
      const was = wrap.classList.contains('tapped');
      closeTapped();
      if (!was) wrap.classList.add('tapped');
    });

    messagesEl.append(wrap);
    last = { uid: m.uid, time: m.time, el: wrap };
    msgEls.set(m.id, { row: reactRow, bubble });
    renderReactions('message', m.id, reactRow, m.reactions);
    toggleEmpty();

    if (bulk) return;
    if (!mine && document.hidden) { unreadTitle++; document.title = `(${unreadTitle}) GhostChat`; }
    if (mentionedMe && !mine) toast(`📣 ${m.name} mentioned you`, 4000);
    if (mine || stick) scrollBottom();
    else { unseen++; $('jumpBtn').textContent = `↓ ${unseen} new message${unseen > 1 ? 's' : ''}`; $('jumpBtn').classList.remove('hidden'); }
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { unreadTitle = 0; document.title = TITLE; } });

  function renderReactions(kind, id, row, reactions) {
    row.textContent = '';
    reactions = reactions || {};
    REACTIONS.forEach(emoji => {
      const uids = reactions[emoji];
      if (!uids || !uids.length) return;
      const mineOn = me && uids.includes(me.uid);
      const chip = el('button', 'chip' + (mineOn ? ' on' : ''));
      chip.type = 'button';
      chip.title = mineOn ? 'Click to remove your reaction' : 'Click to react too';
      chip.append(el('span', '', emoji), el('span', '', String(uids.length)));
      chip.addEventListener('click', e => react(kind, id, emoji, e));
      row.append(chip);
    });
  }

  socket.on('message', m => addMessage(m));
  socket.on('system', s => {
    const stick = nearBottom();
    messagesEl.append(el('div', 'sys', s.text));
    last = null;
    toggleEmpty();
    if (stick) scrollBottom();
  });
  socket.on('reactions', ({ kind, id, reactions }) => {
    const target = (kind === 'message' ? msgEls : confEls).get(id);
    if (!target) return;
    renderReactions(kind, id, target.row, reactions);
    if (target.bubble) { target.bubble.classList.remove('pulse'); void target.bubble.offsetWidth; target.bubble.classList.add('pulse'); }
  });

  // ---------- Sending ----------
  const input = $('input');
  function autosize() { input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight, 140) + 'px'; }
  function updateCount() {
    const left = limits.message - input.value.length;
    const c = $('charCount');
    c.textContent = left < 100 ? `${left}` : '';
    c.classList.toggle('warn', left < 30);
  }
  function stopTyping() { if (isTyping) { isTyping = false; socket.emit('typing', false); } clearTimeout(typingTimer); }
  input.addEventListener('input', () => {
    autosize(); updateCount();
    if (input.value.trim()) {
      if (!isTyping) { isTyping = true; socket.emit('typing', true); }
      clearTimeout(typingTimer);
      typingTimer = setTimeout(stopTyping, 2500);
    } else stopTyping();
  });
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
  });
  $('composer').addEventListener('submit', e => { e.preventDefault(); send(); });
  function send() {
    const text = input.value.trim();
    if (!text) return;
    if (!socket.connected) { toast('Not connected — your message wasn’t sent'); return; }
    socket.emit('message', replyingTo ? { text, replyTo: replyingTo.id } : text);
    clearReply();
    input.value = '';
    autosize(); updateCount(); stopTyping();
    input.focus();
  }

  function fmtSize(n) {
    return n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : (n / 1048576).toFixed(1) + ' MB';
  }
  function makeFileCard(m) {
    const card = el('a', 'file-card');
    card.dataset.msg = m.id;
    card.append(el('span', 'file-ico', '📎'));
    const info = el('span', 'file-info');
    info.append(el('b', '', m.file.name), el('small', '', fmtSize(m.file.size)));
    card.append(info);
    if (m.file.expired) { card.classList.add('expired'); info.lastChild.textContent = 'No longer available'; }
    else { card.href = '/file/' + encodeURIComponent(m.file.id); card.setAttribute('download', m.file.name); }
    card.addEventListener('click', e => e.stopPropagation());
    card.addEventListener('dblclick', e => e.stopPropagation());
    return card;
  }
  socket.on('fileExpired', ({ id }) => {
    const c = document.querySelector(`.file-card[data-msg="${id}"]`);
    if (!c) return;
    c.classList.add('expired'); c.removeAttribute('href');
    c.querySelector('small').textContent = 'No longer available';
  });

  // ---------- File sharing ----------
  const MAX_FILE = 10 * 1024 * 1024;
  const fileInput = $('fileInput');
  $('attachBtn').addEventListener('click', () => { if (!input.disabled) fileInput.click(); });
  fileInput.addEventListener('change', async () => {
    const f = fileInput.files[0];
    fileInput.value = '';
    if (!f) return;
    if (!socket.connected) return toast('Not connected — file wasn\u2019t sent');
    if (f.size === 0) return toast('That file is empty');
    if (f.size > MAX_FILE) return toast(`File too large (max ${fmtSize(MAX_FILE)})`);
    $('attachBtn').disabled = true;
    toast(`⬆️ Uploading ${f.name}…`, 30000);
    try {
      const r = await fetch('/upload', {
        method: 'POST',
        headers: { 'x-socket-id': socket.id, 'x-file-name': encodeURIComponent(f.name), 'Content-Type': 'application/octet-stream' },
        body: f
      });
      const res = await r.json().catch(() => ({}));
      if (!r.ok || !res.ok) throw new Error(res.error || 'Upload failed');
      socket.emit('message', { fileId: res.fileId, text: input.value.trim(), replyTo: replyingTo ? replyingTo.id : undefined });
      clearReply();
      input.value = ''; autosize(); updateCount(); stopTyping();
      toast('✅ File shared');
    } catch (err) {
      toast(err.message || 'Upload failed', 4000);
    } finally {
      $('attachBtn').disabled = false;
    }
  });

  // ---------- Reply & mentions ----------
  let replyingTo = null;
  function setReply(m) {
    replyingTo = { id: m.id };
    $('replyWho').textContent = `Replying to ${m.name}`;
    $('replySnippet').textContent = (m.text || (m.file ? '📎 ' + m.file.name : '')).slice(0, 100);
    $('replyBar').classList.remove('hidden');
    input.focus();
  }
  function clearReply() { replyingTo = null; $('replyBar').classList.add('hidden'); }
  $('replyCancel').addEventListener('click', () => { clearReply(); input.focus(); });

  function renderText(text, mentions) {
    const span = el('span');
    if (!mentions || !mentions.length) { span.textContent = text; return span; }
    const names = mentions.map(x => x.name).sort((a, b) => b.length - a.length)
      .map(n => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const re = new RegExp('@(?:' + names.join('|') + ')(?![\\p{L}\\p{N}_])', 'giu');
    let pos = 0, m;
    while ((m = re.exec(text))) {
      if (m.index > pos) span.append(document.createTextNode(text.slice(pos, m.index)));
      const tag = el('span', 'mention', m[0]);
      if (me && mentions.some(x => x.uid === me.uid && '@' + x.name.toLowerCase() === m[0].toLowerCase())) tag.classList.add('me');
      span.append(tag);
      pos = m.index + m[0].length;
    }
    if (pos < text.length) span.append(document.createTextNode(text.slice(pos)));
    return span;
  }

  const mentionList = $('mentionList');
  let mentionItems = [], mentionIdx = 0, onlineUsers = [];
  function closeMentions() { mentionList.classList.add('hidden'); mentionItems = []; }
  function updateMentions() {
    const pos = input.selectionStart ?? input.value.length;
    const mt = /(?:^|\s)@([^\s@]*)$/.exec(input.value.slice(0, pos));
    if (!mt) return closeMentions();
    const q = mt[1].toLowerCase();
    mentionItems = onlineUsers.filter(u => (!me || u.uid !== me.uid) && u.name.toLowerCase().includes(q)).slice(0, 6);
    if (!mentionItems.length) return closeMentions();
    mentionIdx = 0;
    mentionList.textContent = '';
    mentionItems.forEach((u, i) => {
      const li = el('li', i === 0 ? 'on' : '');
      li.append(makeAvatar(u.name, u.anonymous), el('span', '', u.name));
      li.addEventListener('mousedown', e => { e.preventDefault(); pickMention(u); });
      mentionList.append(li);
    });
    mentionList.classList.remove('hidden');
  }
  function pickMention(u) {
    const pos = input.selectionStart ?? input.value.length;
    const before = input.value.slice(0, pos).replace(/@[^\s@]*$/, '@' + u.name + ' ');
    input.value = before + input.value.slice(pos);
    input.selectionStart = input.selectionEnd = before.length;
    closeMentions(); input.focus(); autosize(); updateCount();
  }
  function moveMention(d) {
    mentionIdx = (mentionIdx + d + mentionItems.length) % mentionItems.length;
    [...mentionList.children].forEach((li, i) => li.classList.toggle('on', i === mentionIdx));
  }
  input.addEventListener('input', updateMentions);
  input.addEventListener('click', updateMentions);
  input.addEventListener('blur', () => setTimeout(closeMentions, 100));
  input.addEventListener('keydown', e => {
    if (mentionList.classList.contains('hidden') || !mentionItems.length) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); moveMention(1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); moveMention(-1); }
    else if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); e.stopImmediatePropagation(); pickMention(mentionItems[mentionIdx]); }
    else if (e.key === 'Escape') closeMentions();
  }, true);

  // ---------- Typing indicator ----------
  socket.on('typing', list => {
    const others = list.filter(t => !me || t.uid !== me.uid);
    const t = $('typing');
    t.textContent = '';
    if (!others.length) return;
    let text;
    if (others.length === 1) text = `${others[0].name} is typing...`;
    else if (others.length === 2) text = `${others[0].name} and ${others[1].name} are typing...`;
    else text = `${others[0].name} and ${others.length - 1} others are typing...`;
    const dots = el('span', 'dots');
    dots.append(el('i'), el('i'), el('i'));
    t.append(dots, el('span', '', text));
  });

  // ---------- Emoji picker ----------
  function buildEmojiPicker() {
    const p = $('emojiPicker');
    if (p.childElementCount) return;
    EMOJIS.forEach(e => {
      const b = el('button', '', e);
      b.type = 'button';
      b.addEventListener('click', () => {
        const s = input.selectionStart ?? input.value.length;
        const end = input.selectionEnd ?? s;
        input.value = input.value.slice(0, s) + e + input.value.slice(end);
        input.selectionStart = input.selectionEnd = s + e.length;
        input.focus(); autosize(); updateCount();
      });
      p.append(b);
    });
  }
  $('emojiBtn').addEventListener('click', e => { e.stopPropagation(); $('emojiPicker').classList.toggle('hidden'); });

  // ---------- Confession wall ----------
  function addConfession(c) {
    const card = el('div', 'conf-card');
    card.style.setProperty('--tilt', (((c.id * 37) % 7) - 3) * 0.6 + 'deg');
    const row = el('div', 'react-row');
    card.append(el('p', '', c.text), row, el('div', 'conf-time', fmtTime(c.time)), makeReactBar('confession', c.id));
    card.addEventListener('click', e => {
      if (!touchOnly.matches || e.target.closest('.react-bar, .chip')) return;
      e.stopPropagation();
      const was = card.classList.contains('tapped');
      closeTapped();
      if (!was) card.classList.add('tapped');
    });
    $('confList').prepend(card);
    confEls.set(c.id, { row });
    renderReactions('confession', c.id, row, c.reactions);
  }
  socket.on('confession', c => { addConfession(c); if ($('confModal').classList.contains('hidden')) toast('🕶️ New confession on the wall'); });
  $('confForm').addEventListener('submit', e => {
    e.preventDefault();
    const text = $('confInput').value.trim();
    if (!text) return;
    socket.emit('confession', text);
    $('confInput').value = '';
    $('confCount').textContent = `0 / ${limits.confession}`;
  });
  $('confInput').addEventListener('input', () => {
    const n = $('confInput').value.length;
    $('confCount').textContent = `${n} / ${limits.confession}`;
    $('confCount').classList.toggle('warn', n > limits.confession - 30);
  });

  // ---------- Modals ----------
  const openModal = id => { $(id).classList.remove('hidden'); closeSidebar(); };
  const closeModals = () => document.querySelectorAll('.modal').forEach(m => m.classList.add('hidden'));
  $('confBtn').addEventListener('click', () => { openModal('confModal'); $('confInput').focus(); });
  $('confSide').addEventListener('click', () => { openModal('confModal'); $('confInput').focus(); });
  $('aboutBtn').addEventListener('click', () => openModal('aboutModal'));
  document.querySelectorAll('.modal').forEach(m =>
    m.addEventListener('click', e => { if (e.target === m || e.target.hasAttribute('data-close')) closeModals(); }));
  document.addEventListener('keydown', e => { if (e.key === 'Escape') { closeModals(); $('emojiPicker').classList.add('hidden'); closeSidebar(); closeTapped(); } });

  // ---------- Mobile sidebar ----------
  function closeSidebar() { $('sidebar').classList.remove('open'); $('backdrop').classList.remove('show'); }
  $('menuBtn').addEventListener('click', () => { $('sidebar').classList.toggle('open'); $('backdrop').classList.toggle('show'); });
  $('backdrop').addEventListener('click', closeSidebar);

  // ---------- Leave ----------
  $('leaveBtn').addEventListener('click', () => location.reload());

  // ---------- Lock ----------
  function applyLock(v) {
    locked = !!v;
    $('lockBanner').classList.toggle('hidden', !locked);
    const off = locked && !isAdmin;
    input.disabled = off;
    $('attachBtn').disabled = off;
    input.placeholder = off ? '🔒 Chat is locked' : 'Message the classroom…';
  }
  socket.on('locked', applyLock);

  // ---------- Announcements, deletions, clears ----------
  socket.on('announcement', a => {
    const stick = nearBottom();
    const box = el('div', 'announce');
    box.append(el('small', '', '📢 ANNOUNCEMENT'), el('span', '', a.text));
    messagesEl.append(box);
    last = null;
    toggleEmpty();
    if (stick) scrollBottom();
    if (!$('app').classList.contains('hidden')) toast('📢 New announcement');
  });
  socket.on('deleted', ({ kind, id }) => {
    if (kind === 'message') {
      const t = msgEls.get(id);
      if (!t) return;
      const wrap = t.row.closest('.msg');
      const next = wrap.nextElementSibling;
      if (!wrap.classList.contains('cont') && next && next.classList.contains('cont')) next.classList.remove('cont');
      if (last && last.el === wrap) last = null;
      wrap.remove();
      msgEls.delete(id);
      toggleEmpty();
    } else {
      const t = confEls.get(id);
      if (t) { t.row.closest('.conf-card').remove(); confEls.delete(id); }
    }
  });
  socket.on('cleared', ({ kind }) => {
    if (kind === 'messages') {
      messagesEl.querySelectorAll('.msg, .sys, .announce').forEach(n => n.remove());
      msgEls.clear(); last = null; unseen = 0;
      $('jumpBtn').classList.add('hidden');
      toggleEmpty();
    } else {
      $('confList').querySelectorAll('.conf-card').forEach(n => n.remove());
      confEls.clear();
    }
  });

  // ---------- Admin ----------
  $('adminLink').addEventListener('click', () => { $('adminLoginErr').textContent = ''; openModal('adminLogin'); $('adminUser').focus(); });
  $('adminLoginForm').addEventListener('submit', e => {
    e.preventDefault();
    const creds = { username: $('adminUser').value.trim(), password: $('adminPass').value };
    socket.emit('admin:login', creds, res => {
      if (!res || !res.ok) { $('adminLoginErr').textContent = (res && res.error) || 'Login failed.'; return; }
      isAdmin = true;
      adminCreds = creds;
      $('adminPass').value = '';
      document.body.classList.add('is-admin');
      $('adminLink').classList.add('hidden');
      $('adminBadge').classList.remove('hidden');
      closeModals();
      applyLock(locked);
    });
  });
  $('adminBtn').addEventListener('click', () => { openModal('adminPanel'); renderAdmin(); });
  socket.on('admin:state', st => { adminData = st; if (!me) locked = st.locked; renderAdmin(); });

  const ask = (msg, fn) => { if (confirm(msg)) fn(); };
  function act(event, payload) {
    socket.emit(event, payload, res => { if (res && res.ok === false && res.error) toast(res.error, 4500); });
  }
  $('aLock').addEventListener('click', () => act('admin:lock', !(adminData && adminData.locked)));
  $('aClearMsgs').addEventListener('click', () => ask('Clear ALL chat messages for everyone?', () => act('admin:clear', 'messages')));
  $('aClearConf').addEventListener('click', () => ask('Clear ALL confessions for everyone?', () => act('admin:clear', 'confessions')));
  $('aAnnounceForm').addEventListener('submit', e => {
    e.preventDefault();
    const t = $('aAnnounce').value.trim();
    if (!t) return;
    act('admin:announce', t);
    $('aAnnounce').value = '';
  });

  function miniBtn(label, cls, fn) {
    const b = el('button', 'mini ' + cls, label);
    b.type = 'button';
    b.addEventListener('click', fn);
    return b;
  }
  function renderAdmin() {
    if (!isAdmin || !adminData) return;
    const st = adminData;
    $('aLock').textContent = st.locked ? '🔓 Unlock chat' : '🔒 Lock chat';
    $('aLock').classList.toggle('on', st.locked);
    $('aCount').textContent = st.users.length;
    const ul = $('aUsers');
    ul.textContent = '';
    st.users.forEach(u => {
      const li = el('li');
      li.append(makeAvatar(u.name, u.anonymous), el('span', 'uname', u.name));
      const self = me && u.uid === me.uid;
      if (u.admin) li.append(el('span', 'tag adm', self ? 'YOU · ADMIN' : 'ADMIN'));
      if (u.muted) li.append(el('span', 'tag', 'MUTED'));
      if (!u.admin) {
        li.append(
          miniBtn(u.muted ? '🔊 Unmute' : '🔇 Mute', '', () => act('admin:mute', { uid: u.uid, muted: !u.muted })),
          miniBtn('👢 Kick', '', () => ask(`Kick ${u.name}?`, () => act('admin:kick', u.uid))),
          miniBtn('🚫 Ban', 'danger', () => ask(`Ban ${u.name}? They won't be able to rejoin from this device.`, () => act('admin:ban', u.uid)))
        );
      }
      ul.append(li);
    });
    $('aBanCount').textContent = st.bans.length;
    const bl = $('aBans');
    bl.textContent = '';
    if (!st.bans.length) bl.append(el('li', 'none', 'Nobody is banned.'));
    st.bans.forEach(b => {
      const li = el('li');
      li.append(el('span', 'uname', `${b.label} · ${fmtTime(b.time)}`), miniBtn('✅ Unban', '', () => act('admin:unban', b.id)));
      bl.append(li);
    });
  }

  // ---------- Init ----------
  applyMode('name');
})();
