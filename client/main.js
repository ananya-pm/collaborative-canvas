// client/main.js
const canvas = document.getElementById('canvas');
const ctx = canvas.getContext('2d');
const cursorsEl = document.getElementById('cursors');
const usersList = document.getElementById('users');
const statusEl = document.getElementById('status');

const toolEl = document.getElementById('tool');
const colorEl = document.getElementById('color');
const sizeEl = document.getElementById('size');
const undoBtn = document.getElementById('undo');
const redoBtn = document.getElementById('redo');
const clearBtn = document.getElementById('clear');

let width = window.innerWidth;
let height = window.innerHeight;
function resize() {
  // preserve drawing by scaling canvas bitmap to new size
  const prev = document.createElement('canvas');
  prev.width = canvas.width;
  prev.height = canvas.height;
  prev.getContext('2d').drawImage(canvas,0,0);
  canvas.width = window.innerWidth;
  canvas.height = window.innerHeight;
  ctx.drawImage(prev,0,0);
}
window.addEventListener('resize', resize);
resize();

// networking
const wsProto = location.protocol === 'https:' ? 'wss' : 'ws';
const ws = new WebSocket(`${wsProto}://${location.host}`);

let me = null; // assigned user object from server
const users = new Map(); // id => user object
const remoteCursors = new Map(); // id => {x,y,el}

// stroke handling (in-progress and committed)
const inProgress = new Map(); // key = sender+tempId -> {points,color,width,tool}
const committed = []; // committed strokes (we don't fully rely on this for drawing, server snapshot is source of truth)

// local stroke building
let drawing = false;
let currentTempId = null;
let currentPoints = [];

// helpers
function drawStrokeOnCtx(s) {
  if (!s || !s.points || s.points.length < 1) return;
  ctx.save();
  if (s.tool === 'eraser') {
    ctx.globalCompositeOperation = 'destination-out';
  } else {
    ctx.globalCompositeOperation = 'source-over';
  }
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = s.color;
  ctx.lineWidth = s.width;
  ctx.beginPath();
  ctx.moveTo(s.points[0].x, s.points[0].y);
  for (let i = 1; i < s.points.length; i++) ctx.lineTo(s.points[i].x, s.points[i].y);
  ctx.stroke();
  ctx.restore();
}

// redraw all committed strokes (server-sent)
function redrawAll(strokes) {
  ctx.clearRect(0,0,canvas.width,canvas.height);
  for (const s of strokes) drawStrokeOnCtx(s);
  // also draw any in-progress strokes (local or remote)
  for (const v of inProgress.values()) drawStrokeOnCtx(v);
}

// send cursor throttled
let lastCursorSend = 0;
function sendCursor(x,y) {
  const now = Date.now();
  if (now - lastCursorSend < 40) return; // ~25Hz
  lastCursorSend = now;
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type:'cursor', x, y }));
}

// DOM helpers for users
function renderUserList() {
  usersList.innerHTML = '';
  for (const user of users.values()) {
    const li = document.createElement('li');
    li.className = 'userItem';
    li.innerHTML = `<span class="userColor" style="background:${user.color}"></span><strong>${user.name}</strong>`;
    usersList.appendChild(li);
  }
}

// cursor DOM
function updateCursor(id, x, y) {
  let el = remoteCursors.get(id);
  if (!el) {
    el = document.createElement('div');
    el.className = 'cursor';
    el.innerHTML = `<div class="dot"></div><div class="label"></div>`;
    cursorsEl.appendChild(el);
    remoteCursors.set(id, el);
  }
  el.style.left = (x) + 'px';
  el.style.top = (y) + 'px';
  const user = users.get(id);
  el.querySelector('.dot').style.background = user ? user.color : '#000';
  el.querySelector('.label').textContent = user ? user.name : id.slice(0,6);
}

// remove cursor
function removeCursor(id) {
  const el = remoteCursors.get(id);
  if (el) { el.remove(); remoteCursors.delete(id); }
}

// canvas pointer events
canvas.addEventListener('pointerdown', (e) => {
  drawing = true;
  currentTempId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2,8)}`;
  currentPoints = [{ x: e.clientX, y: e.clientY }];
  const tool = toolEl.value;
  const color = colorEl.value;
  const size = parseInt(sizeEl.value, 10);

  // local preview
  inProgress.set(`${(me && me.id)||'me'}|${currentTempId}`, { points: currentPoints.slice(), color, width: size, tool });

  // tell server we started
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type:'strokeBegin', tempId: currentTempId, color, width: size, tool }));
    ws.send(JSON.stringify({ type:'strokePoint', tempId: currentTempId, point: currentPoints[0] })); // first point
  }
});

canvas.addEventListener('pointermove', (e) => {
  sendCursor(e.clientX, e.clientY);
  if (!drawing) return;
  currentPoints.push({ x: e.clientX, y: e.clientY });

  // update local in-progress
  const key = `${(me && me.id)||'me'}|${currentTempId}`;
  const entry = inProgress.get(key);
  if (entry) {
    entry.points = currentPoints.slice();
  } else {
    inProgress.set(key, { points: currentPoints.slice(), color: colorEl.value, width: parseInt(sizeEl.value,10), tool: toolEl.value });
  }

  // draw just the latest segment locally for responsiveness
  const len = currentPoints.length;
  if (len >= 2) {
    const p1 = currentPoints[len-2], p2 = currentPoints[len-1];
    ctx.save();
    if (toolEl.value === 'eraser') ctx.globalCompositeOperation = 'destination-out';
    else ctx.globalCompositeOperation = 'source-over';
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    ctx.strokeStyle = colorEl.value; ctx.lineWidth = parseInt(sizeEl.value,10);
    ctx.beginPath(); ctx.moveTo(p1.x, p1.y); ctx.lineTo(p2.x, p2.y); ctx.stroke();
    ctx.restore();
  }

  // stream the new point to server
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type:'strokePoint', tempId: currentTempId, point: currentPoints[currentPoints.length - 1] }));
  }
});

canvas.addEventListener('pointerup', (e) => {
  if (!drawing) return;
  drawing = false;
  // finalize
  const tool = toolEl.value;
  const color = colorEl.value;
  const size = parseInt(sizeEl.value,10);
  // send final commit with all points
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type:'strokeEnd', tempId: currentTempId, points: currentPoints, color, width: size, tool }));
  }
  // keep inProgress until server commits (it will send strokeCommitted)
  currentTempId = null;
  currentPoints = [];
});

// UI buttons
undoBtn.addEventListener('click', () => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type:'undo' })); });
redoBtn.addEventListener('click', () => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type:'redo' })); });
clearBtn.addEventListener('click', () => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type:'clear' })); });

// WebSocket handlers
ws.addEventListener('open', () => {
  statusEl.textContent = 'Connected';
});

ws.addEventListener('message', (ev) => {
  let msg;
  try { msg = JSON.parse(ev.data); } catch (e) { return; }

  switch (msg.type) {
    case 'init': {
      // server sent assigned user, strokes snapshot, users list
      me = msg.payload.you;
      statusEl.textContent = `You: ${me.name}`;
      // populate users
      for (const u of msg.payload.users) users.set(u.id, u);
      renderUserList();
      // draw committed strokes
      redrawAll(msg.payload.strokes || []);
      break;
    }

    case 'user-join': {
      users.set(msg.payload.id, msg.payload);
      renderUserList();
      break;
    }

    case 'userList': {
      users.clear();
      for (const u of msg.payload) users.set(u.id, u);
      renderUserList();
      break;
    }

    case 'user-leave': {
      users.delete(msg.payload.id);
      renderUserList();
      removeCursor(msg.payload.id);
      break;
    }

    case 'strokeBegin': {
      const p = msg.payload;
      const key = `${p.sender}|${p.tempId}`;
      inProgress.set(key, { points: [], color: p.color, width: p.width, tool: p.tool });
      break;
    }

    case 'strokePoint': {
      const p = msg.payload;
      const key = `${p.sender}|${p.tempId}`;
      const entry = inProgress.get(key);
      if (entry) {
        entry.points.push(p.point);
        // draw that segment immediately for remote preview
        const len = entry.points.length;
        if (len >= 2) {
          const a = entry.points[len-2], b = entry.points[len-1];
          ctx.save();
          if (entry.tool === 'eraser') ctx.globalCompositeOperation = 'destination-out';
          else ctx.globalCompositeOperation = 'source-over';
          ctx.lineCap = 'round'; ctx.lineJoin = 'round';
          ctx.strokeStyle = entry.color; ctx.lineWidth = entry.width;
          ctx.beginPath(); ctx.moveTo(a.x,a.y); ctx.lineTo(b.x,b.y); ctx.stroke();
          ctx.restore();
        }
      } else {
        // no begin received? create minimal entry
        inProgress.set(key, { points: [p.point], color: '#000', width: 4, tool: 'brush' });
      }
      break;
    }

    case 'strokeCommitted': {
      // server committed a stroke with permanent id
      const s = msg.payload;
      // remove any matching inProgress entries (by tempId & user)
      // we can't map tempId to permanent id reliably here unless the client used consistent tempId; server doesn't forward tempId in commit.
      // For simplicity remove in-progress entries for that user (they are already drawn) and then redraw full canvas from server strokes by asking server snapshot? 
      // But since server broadcasts commits and clients keep their own committed list, we append
      committed.push(s);
      // remove in-progress of the committing user: find any keys with that user
      for (const key of Array.from(inProgress.keys())) {
        if (key.startsWith(s.user + '|')) inProgress.delete(key);
      }
      // redraw by clearing and drawing committed + in-progress
      redrawAll(committed.concat(Array.from(inProgress.values())));
      break;
    }

    case 'undo': {
      const id = msg.payload.id;
      // remove from committed
      for (let i = committed.length - 1; i >= 0; i--) if (committed[i].id === id) { committed.splice(i,1); break; }
      redrawAll(committed.concat(Array.from(inProgress.values())));
      break;
    }

    case 'redo': {
      const s = msg.payload;
      committed.push(s);
      redrawAll(committed.concat(Array.from(inProgress.values())));
      break;
    }

    case 'clear': {
      // clear everything
      committed.length = 0;
      inProgress.clear();
      ctx.clearRect(0,0,canvas.width,canvas.height);
      break;
    }

    case 'cursor': {
      const p = msg.payload;
      updateCursor(p.id, p.x, p.y);
      break;
    }

    default:
      break;
  }
});

// periodic cleanup of remote cursors for users no longer present could be added

// initial status
statusEl.textContent = 'Connecting...';
