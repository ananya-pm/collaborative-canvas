// server/server.js
const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const path = require('path');
const { v4: uuidv4 } = require('uuid');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

app.use(express.static(path.join(__dirname, '../client')));

// simple room support (single default room for assignment)
const rooms = new Map();

function makeRoom(name = 'default') {
  return {
    name,
    clients: new Set(),
    state: {
      strokes: [],     // committed strokes
      history: [],     // operations (op: 'add', stroke)
      undone: []       // popped ops for redo
    },
    broadcast(msg, except = null) {
      const raw = JSON.stringify(msg);
      for (const c of this.clients) {
        if (c.readyState === WebSocket.OPEN && c !== except) {
          c.send(raw);
        }
      }
    }
  };
}

function getRoom(name = 'default') {
  if (!rooms.has(name)) rooms.set(name, makeRoom(name));
  return rooms.get(name);
}

// user color palette
const palette = [
  '#e6194b','#3cb44b','#ffe119','#4363d8','#f58231',
  '#911eb4','#46f0f0','#f032e6','#bcf60c','#fabebe'
];

function assignUserColor(index) {
  return palette[index % palette.length];
}

// When a client connects, generate user info and register in room
wss.on('connection', (ws, req) => {
  // parse room from query ?room=name
  const url = new URL(req.url, `http://${req.headers.host}`);
  const roomName = url.searchParams.get('room') || 'default';
  const room = getRoom(roomName);

  // assign user object
  const userId = uuidv4();
  ws._user = { id: userId, name: `User-${userId.slice(0,6)}` , color: assignUserColor(room.clients.size) };

  room.clients.add(ws);

  // send init payload: assigned user info + current strokes + userList
  const users = Array.from(room.clients).map(c => c._user);
  ws.send(JSON.stringify({ type: 'init', payload: { you: ws._user, strokes: room.state.strokes, users } }));

  // notify others about new user
  room.broadcast({ type: 'user-join', payload: ws._user }, ws);
  room.broadcast({ type: 'userList', payload: Array.from(room.clients).map(c => c._user) });

  // handle incoming messages
  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch (e) { return; }

    switch (msg.type) {
      // streaming: others should render this as-in-progress
      // msg: { type:'strokeBegin', tempId, color, width, tool }
      case 'strokeBegin':
        // forward as-is and tag with sender id
        room.broadcast({ type: 'strokeBegin', payload: { sender: ws._user.id, tempId: msg.tempId, color: msg.color, width: msg.width, tool: msg.tool } }, ws);
        break;

      // msg: { type:'strokePoint', tempId, point:{x,y} }
      case 'strokePoint':
        room.broadcast({ type:'strokePoint', payload: { sender: ws._user.id, tempId: msg.tempId, point: msg.point } }, ws);
        break;

      // commit: server assigns a permanent id and stores stroke
      // msg: { type:'strokeEnd', tempId, points:[], color, width, tool }
      case 'strokeEnd': {
        const stroke = Object.assign({}, {
          id: uuidv4(),
          user: ws._user.id,
          userName: ws._user.name,
          color: msg.color,
          width: msg.width,
          tool: msg.tool,
          points: msg.points,
          ts: Date.now()
        });
        // store
        room.state.strokes.push(stroke);
        room.state.history.push({ op: 'add', stroke });
        room.state.undone = []; // clear redo
        // broadcast commit (so clients replace temp strokes with committed stroke)
        room.broadcast({ type: 'strokeCommitted', payload: stroke });
        break;
      }

      // cursor position (sent frequently)
      // msg: { type:'cursor', x, y }
      case 'cursor':
        room.broadcast({ type: 'cursor', payload: { id: ws._user.id, x: msg.x, y: msg.y } }, ws);
        break;

      // undo global
      case 'undo': {
        const hist = room.state.history;
        if (hist.length === 0) break;
        const last = hist.pop();
        if (last && last.op === 'add') {
          room.state.strokes = room.state.strokes.filter(s => s.id !== last.stroke.id);
          room.state.undone.push(last);
          room.broadcast({ type: 'undo', payload: { id: last.stroke.id, by: ws._user.id } });
        }
        break;
      }

      // redo global
      case 'redo': {
        const undone = room.state.undone;
        if (undone.length === 0) break;
        const op = undone.pop();
        if (op.op === 'add') {
          room.state.strokes.push(op.stroke);
          room.state.history.push(op);
          room.broadcast({ type: 'redo', payload: op.stroke });
        }
        break;
      }

      // clear canvas (store as special op)
      case 'clear': {
        // store as special op so undo can restore later (for simplicity we treat clear as removing all strokes)
        const snapshot = room.state.strokes.slice();
        room.state.history.push({ op: 'clear', snapshot });
        room.state.strokes = [];
        room.state.undone = [];
        room.broadcast({ type: 'clear', payload: { by: ws._user.id } });
        break;
      }

      default:
        // ignore
    }
  });

  ws.on('close', () => {
    room.clients.delete(ws);
    room.broadcast({ type: 'user-leave', payload: ws._user });
    room.broadcast({ type: 'userList', payload: Array.from(room.clients).map(c => c._user) });
  });

  ws.on('error', (err) => {
    console.error('WS error', err);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Server started on http://localhost:${PORT}`));
