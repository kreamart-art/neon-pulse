// Network: the HTTP API for the weekly board and the WebSocket for live rooms.

async function request(path, body, timeout = 6000) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeout);
    try {
        const res = await fetch(path, {
            method: body ? 'POST' : 'GET',
            headers: body ? { 'Content-Type': 'application/json' } : undefined,
            body: body ? JSON.stringify(body) : undefined,
            signal: ctrl.signal,
            cache: 'no-store',
        });
        const data = await res.json().catch(() => null);
        if (!res.ok) throw Object.assign(new Error(data?.error || 'http'), { status: res.status });
        return data;
    } finally {
        clearTimeout(timer);
    }
}

export const api = {
    board: (player) => request(`/api/board?player=${encodeURIComponent(player)}`),
    run: () => request('/api/run', {}),
    score: (body) => request('/api/score', body),
    name: (body) => request('/api/name', body),
};

// ---------------------------------------------------------------- live rooms
let ws = null;
let wanted = false;
let ready = false;
let identity = null;
let retry = 0;
let retryTimer = null;
let pingTimer = null;
let offset = 0;
let bestRtt = Infinity;
const queue = [];
const handlers = {};

export const on = (type, fn) => { handlers[type] = fn; };
const emit = (type, data) => handlers[type] && handlers[type](data);

export const serverNow = () => Date.now() + offset;
export const isReady = () => ready;

function wsUrl() {
    return `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;
}

function rawSend(msg) {
    if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));
}

function ping() {
    rawSend({ t: 'ping', c: Date.now() });
}

function open() {
    clearTimeout(retryTimer);
    if (ws && (ws.readyState === 0 || ws.readyState === 1)) return;
    emit('status', 'connecting');
    let sock;
    try { sock = new WebSocket(wsUrl()); } catch { return scheduleRetry(); }
    ws = sock;

    sock.onopen = () => {
        retry = 0;
        rawSend({ t: 'hello', player: identity.player, name: identity.name });
        // A few quick pings to find the clock offset, then one every 10 s.
        for (let i = 0; i < 5; i++) setTimeout(ping, i * 160);
        clearInterval(pingTimer);
        pingTimer = setInterval(ping, 10_000);
    };

    sock.onmessage = (ev) => {
        let m;
        try { m = JSON.parse(ev.data); } catch { return; }
        if (m.t === 'pong') {
            const now = Date.now();
            const rtt = now - m.c;
            if (rtt <= bestRtt + 25) {
                bestRtt = Math.min(bestRtt, rtt);
                offset = m.s + rtt / 2 - now;
            }
            return;
        }
        if (m.t === 'hello') {
            if (bestRtt === Infinity) offset = m.now - Date.now();
            ready = true;
            emit('status', 'open');
            emit('ready');
            while (queue.length) rawSend(queue.shift());
            return;
        }
        emit(m.t, m);
    };

    sock.onclose = () => {
        if (ws !== sock) return;
        ready = false;
        clearInterval(pingTimer);
        ws = null;
        if (wanted) {
            emit('status', 'lost');
            scheduleRetry();
        }
    };
    sock.onerror = () => { /* onclose follows */ };
}

function scheduleRetry() {
    if (!wanted) return;
    clearTimeout(retryTimer);
    const delay = Math.min(5000, 400 * 2 ** retry);
    retry++;
    retryTimer = setTimeout(open, delay);
}

export function connect(id) {
    identity = id;
    wanted = true;
    bestRtt = Infinity;
    open();
}

// Send now if connected, otherwise as soon as the hello is answered.
export function send(msg) {
    if (ready) rawSend(msg);
    else queue.push(msg);
}

export function setName(name) {
    if (identity) identity.name = name;
    if (ready) rawSend({ t: 'name', name });
}

export function disconnect() {
    wanted = false;
    ready = false;
    queue.length = 0;
    clearTimeout(retryTimer);
    clearInterval(pingTimer);
    if (ws) {
        const s = ws;
        ws = null;
        try { s.close(); } catch { /* closed */ }
    }
}

// Back from the background: check the socket straight away instead of waiting.
document.addEventListener('visibilitychange', () => {
    if (!document.hidden && wanted && (!ws || ws.readyState > 1)) {
        retry = 0;
        open();
    }
});
