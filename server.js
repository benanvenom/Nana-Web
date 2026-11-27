const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const WebSocket = require('ws');

const PORT = process.env.PORT || 8080;
const HISTORY_FILE = path.join(__dirname, 'messages.json');
const USERS_FILE = path.join(__dirname, 'users.json');

let messageHistory = [];
try {
  if (fs.existsSync(HISTORY_FILE)) {
    const raw = fs.readFileSync(HISTORY_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) messageHistory = parsed;
  }
} catch (err) {
  console.error('Помилка читання messages.json:', err);
  messageHistory = [];
}

let usersStore = {};
try {
  if (fs.existsSync(USERS_FILE)) {
    const raw = fs.readFileSync(USERS_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      usersStore = parsed;
    }
  }
} catch (err) {
  console.error('Помилка читання users.json:', err);
  usersStore = {};
}

function saveHistoryToFile() {
  fs.writeFile(HISTORY_FILE, JSON.stringify(messageHistory, null, 2), (err) => {
    if (err) console.error('Помилка збереження messages.json:', err);
  });
}

function saveUsersToFile() {
  fs.writeFile(USERS_FILE, JSON.stringify(usersStore, null, 2), (err) => {
    if (err) console.error('Помилка збереження users.json:', err);
  });
}

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return { salt, hash };
}

function verifyPassword(password, userRecord) {
  if (!userRecord || !userRecord.salt || !userRecord.hash) return false;
  const derived = crypto.scryptSync(password, userRecord.salt, 64).toString('hex');
  return crypto.timingSafeEqual(
    Buffer.from(derived, 'hex'),
    Buffer.from(userRecord.hash, 'hex')
  );
}

const server = http.createServer((req, res) => {
  if (req.url === '/' || req.url === '/index.html') {
    const filePath = path.join(__dirname, 'index.html');
    fs.readFile(filePath, (err, content) => {
      if (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Помилка завантаження сторінки');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(content);
    });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not Found');
});

const wss = new WebSocket.Server({ server });
const clientsByNick = new Map();

function normalizeNick(raw) {
  return String(raw || '').trim().slice(0, 24);
}

function sendJson(ws, payload) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function broadcastPresence() {
  const onlineNicks = Array.from(clientsByNick.values()).map((entry) => entry.nick);
  for (const entry of clientsByNick.values()) {
    sendJson(entry.ws, {
      type: 'presence',
      online: onlineNicks
    });
  }
}

function removeClient(ws) {
  if (!ws.nickKey) return;
  const current = clientsByNick.get(ws.nickKey);
  if (current && current.ws === ws) {
    clientsByNick.delete(ws.nickKey);
    ws.nickKey = null;
    ws.nick = null;
    broadcastPresence();
  }
}

function sendUserHistory(ws, nickKey) {
  const userMessages = messageHistory.filter(
    (m) =>
      (m.from.toLowerCase() === nickKey || m.to.toLowerCase() === nickKey) &&
      !(m.deletedBy || []).includes(nickKey)
  );

  sendJson(ws, {
    type: 'history',
    messages: userMessages
  });
}

wss.on('connection', (ws) => {
  ws.nick = null;
  ws.nickKey = null;

  ws.on('message', (rawData) => {
    let data;
    try {
      data = JSON.parse(rawData.toString());
    } catch {
      return;
    }

    if (!data || typeof data.type !== 'string') return;

    if (data.type === 'register' || data.type === 'login') {
      const nick = normalizeNick(data.nick);
      const password = typeof data.password === 'string' ? data.password : '';

      if (!nick) {
        sendJson(ws, { type: 'auth_error', message: 'Введіть коректний нік.' });
        return;
      }

      if (password.length < 4) {
        sendJson(ws, {
          type: 'auth_error',
          message: 'Пароль обов’язковий (мінімум 4 символи).'
        });
        return;
      }

      const key = nick.toLowerCase();
      const existingUser = usersStore[key];

      if (data.type === 'register') {
        if (existingUser) {
          sendJson(ws, {
            type: 'auth_error',
            message: `Нік "${existingUser.nick}" уже зареєстрований. Перемкніться на «Вхід».`
          });
          return;
        }

        const { salt, hash } = hashPassword(password);
        usersStore[key] = {
          nick,
          salt,
          hash,
          createdAt: new Date().toISOString()
        };
        saveUsersToFile();
      } else {
        if (!existingUser) {
          sendJson(ws, {
            type: 'auth_error',
            message: 'Акаунт із таким ніком не знайдено. Створіть новий акаунт.'
          });
          return;
        }

        if (!verifyPassword(password, existingUser)) {
          sendJson(ws, {
            type: 'auth_error',
            message: 'Невірний пароль.'
          });
          return;
        }
      }

      const activeSession = clientsByNick.get(key);
      if (
        activeSession &&
        activeSession.ws !== ws &&
        activeSession.ws.readyState === WebSocket.OPEN
      ) {
        sendJson(ws, {
          type: 'auth_error',
          message: `Акаунт "${usersStore[key].nick}" уже відкритий в іншій вкладці або пристрої.`
        });
        return;
      }

      if (ws.nickKey && ws.nickKey !== key) {
        const prev = clientsByNick.get(ws.nickKey);
        if (prev && prev.ws === ws) {
          clientsByNick.delete(ws.nickKey);
        }
      }

      const canonicalNick = usersStore[key].nick;
      ws.nick = canonicalNick;
      ws.nickKey = key;
      clientsByNick.set(key, { ws, nick: canonicalNick });

      sendJson(ws, { type: 'auth_ok', nick: canonicalNick });
      sendUserHistory(ws, key);
      broadcastPresence();
      return;
    }

    if (data.type === 'change_nick') {
      if (!ws.nick || !ws.nickKey) {
        sendJson(ws, { type: 'auth_error', message: 'Спочатку увійдіть у свій акаунт.' });
        return;
      }

      const nextNick = normalizeNick(data.nick);
      if (!nextNick) {
        sendJson(ws, { type: 'auth_error', message: 'Нік не може бути порожнім.' });
        return;
      }

      const nextKey = nextNick.toLowerCase();
      if (nextKey !== ws.nickKey && usersStore[nextKey]) {
        sendJson(ws, { type: 'auth_error', message: 'Цей нік уже зайнятий.' });
        return;
      }

      const currentUser = usersStore[ws.nickKey];
      if (!currentUser) return;

      delete usersStore[ws.nickKey];
      currentUser.nick = nextNick;
      usersStore[nextKey] = currentUser;
      saveUsersToFile();

      clientsByNick.delete(ws.nickKey);
      ws.nick = nextNick;
      ws.nickKey = nextKey;
      clientsByNick.set(nextKey, { ws, nick: nextNick });

      sendJson(ws, { type: 'auth_ok', nick: nextNick });
      broadcastPresence();
      return;
    }

    if (data.type === 'logout') {
      removeClient(ws);
      sendJson(ws, { type: 'logged_out' });
      return;
    }

    if (!ws.nick || !ws.nickKey) {
      sendJson(ws, { type: 'auth_error', message: 'Спочатку увійдіть під своїм ніком.' });
      return;
    }

    if (data.type === 'dm') {
      const toNick = normalizeNick(data.to);
      const text = typeof data.text === 'string' ? data.text.trim().slice(0, 1000) : '';
      if (!toNick || !text) return;

      const time = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      const msgRecord = {
        id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        from: ws.nick,
        to: toNick,
        text,
        time,
        deletedBy: []
      };

      messageHistory.push(msgRecord);
      saveHistoryToFile();

      const packet = {
        type: 'dm',
        from: msgRecord.from,
        to: msgRecord.to,
        text: msgRecord.text,
        time: msgRecord.time
      };

      sendJson(ws, packet);

      const target = clientsByNick.get(toNick.toLowerCase());
      if (target && target.ws !== ws && target.ws.readyState === WebSocket.OPEN) {
        sendJson(target.ws, packet);
      }
      return;
    }

    if (data.type === 'delete_chat') {
      const peerKey = normalizeNick(data.peer).toLowerCase();
      if (!peerKey) return;

      let changed = false;
      for (const m of messageHistory) {
        const isBetween =
          (m.from.toLowerCase() === ws.nickKey && m.to.toLowerCase() === peerKey) ||
          (m.from.toLowerCase() === peerKey && m.to.toLowerCase() === ws.nickKey);

        if (isBetween) {
          if (!Array.isArray(m.deletedBy)) m.deletedBy = [];
          if (!m.deletedBy.includes(ws.nickKey)) {
            m.deletedBy.push(ws.nickKey);
            changed = true;
          }
        }
      }

      if (changed) {
        saveHistoryToFile();
      }
    }
  });

  ws.on('close', () => removeClient(ws));
  ws.on('error', () => removeClient(ws));
});

server.listen(PORT, () => {
  console.log(`nana web running on port ${PORT}`);
});