// Neon Pulse app flow: intro -> language -> landing, solo with the weekly board,
// and live rooms (1v1 / 2v2) with friends.
import { createGame, TEAM_COLORS } from './game.js';
import * as sound from './sound.js';
import * as net from './net.js';
import { api } from './net.js';
import { t, apply as applyI18n, getLang, setLang } from './i18n.js';
import { store, session } from './store.js';

const APP_VERSION = '1.0.0';
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ------------------------------------------------------------------ identity
function makeId() {
    const a = new Uint8Array(18);
    crypto.getRandomValues(a);
    const abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    return Array.from(a, (b) => abc[b & 63]).join('');
}
let playerId = store.get('neonPulse.player');
if (!/^[A-Za-z0-9_-]{8,64}$/.test(playerId || '')) {
    playerId = makeId();
    store.set('neonPulse.player', playerId);
}
let myName = store.get('neonPulse.name') || '';
let highScore = parseInt(store.get('neonPulseHighScore'), 10) || 0;

const cleanName = (s) => {
    const n = String(s || '').normalize('NFC').replace(/[^\p{L}\p{N} _.\-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 14);
    return n.length >= 2 ? n : null;
};

// ------------------------------------------------------------------ device
const isTouch = 'ontouchstart' in window || navigator.maxTouchPoints > 0;
const isIOS = /iP(hone|od|ad)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isStandalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

// ------------------------------------------------------------------ screens + HUD
const SCREENS = ['intro', 'langScreen', 'landing', 'pauseScreen', 'gameOverScreen', 'lobby', 'resultScreen'];
let current = null;
function show(id) {
    current = id;
    for (const s of SCREENS) $(s).classList.toggle('hidden', s !== id);
}
const visible = (id) => current === id;

function setHud(kind) {
    $('hud').classList.toggle('hidden', kind === 'none');
    $('soloInfo').classList.toggle('hidden', kind === 'mp');
    $('teamInfo').classList.toggle('hidden', kind !== 'mp');
    $('scoreDisplay').classList.toggle('hidden', kind === 'landing');
    $('gearBtn').classList.toggle('hidden', kind !== 'landing');
    if (kind !== 'solo') $('comboBadge').classList.add('hidden');
}

function updateScore(s) {
    const el = $('scoreDisplay');
    el.textContent = s;
    el.classList.remove('score-pop');
    void el.offsetWidth;
    el.classList.add('score-pop');
}
function updateCombo(c) {
    $('comboBadge').classList.toggle('hidden', !(c > 1) || game.mode !== 'solo');
    $('comboCount').textContent = c;
}

let toastTimer = null;
function toast(msg, ms = 2800) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), ms);
}

// ------------------------------------------------------------------ game
const game = createGame($('gameCanvas'), $('safeProbe'), {
    sound: (type, n) => sound.play(type, n),
    onScore: (s, c) => {
        updateScore(s);
        updateCombo(c);
        if (room) updateTeamScores();
    },
    onSoloOver: handleSoloOver,
    onMpPos: (y, s, f) => { if (net.isReady()) net.send({ t: 'pos', y, s, f }); },
    onMpCrash: (score) => {
        net.send({ t: 'crash', score });
        $('outBanner').classList.remove('hidden');
        updateTeamScores();
    },
});

// ------------------------------------------------------------------ solo
let soloRun = null;
let lastSolo = null;
let restartReadyAt = 0;

function startSolo() {
    sound.unlock();
    closeSheets();
    soloRun = api.run().then((r) => r.run).catch(() => null);
    show(null);
    setHud('solo');
    updateScore(0);
    updateCombo(1);
    game.startSolo();
}

function handleSoloOver({ score, gates }) {
    let isNew = false;
    if (score > highScore) {
        highScore = score;
        store.set('neonPulseHighScore', highScore);
        $('highScoreDisplay').textContent = highScore;
        isNew = true;
    }
    lastSolo = { score, gates, run: soloRun, submitted: false };
    setTimeout(() => {
        if (game.mode !== 'over') return;
        $('finalScore').textContent = score;
        $('finalBestScore').textContent = highScore;
        $('newRecordBadge').classList.toggle('hidden', !(isNew && score > 0));
        $('weekResult').innerHTML = '';
        show('gameOverScreen');
        restartReadyAt = performance.now() + 450;
        submitWeek();
    }, 450);
}

async function submitWeek() {
    const s = lastSolo;
    const el = $('weekResult');
    if (!s || s.score <= 0 || s.submitted) return;
    if (!myName) {
        el.innerHTML = `<button class="ghost-btn small" id="putOnBoardBtn">${esc(t('putOnBoard'))}</button>`;
        $('putOnBoardBtn').addEventListener('click', (e) => {
            e.stopPropagation();
            askName(() => submitWeek(), true);
        });
        return;
    }
    s.submitted = true;
    const run = await s.run;
    if (!run) { el.textContent = t('boardFailed'); return; }
    try {
        const b = await api.score({ run, player: playerId, name: myName, score: s.score, gates: s.gates });
        boardData = b;
        boardAt = Date.now();
        boardSkew = b.now - Date.now();
        let html = '';
        if (b.improved && b.me) html += `<b>${esc(t('newWeekBest'))}</b><br>`;
        if (b.me) html += esc(t('yourRank', { rank: b.me.rank, n: b.players }));
        if (lastSolo === s) el.innerHTML = html;
    } catch {
        if (lastSolo === s) el.textContent = t('boardFailed');
    }
}

// ------------------------------------------------------------------ weekly board
let boardData = null;
let boardAt = 0;
let boardSkew = 0;
let boardOffline = false;

function fmtDuration(ms) {
    const m = Math.max(0, Math.floor(ms / 60000));
    const d = Math.floor(m / 1440);
    const h = Math.floor((m % 1440) / 60);
    if (d > 0) return t('durDays', { d, h });
    if (h > 0) return t('durHours', { h, m: m % 60 });
    return t('durMin', { m: Math.max(1, m) });
}

async function refreshBoard(force) {
    renderBoard();
    if (!force && boardData && Date.now() - boardAt < 20000) return;
    try {
        boardData = await api.board(playerId);
        boardAt = Date.now();
        boardSkew = boardData.now - Date.now();
        boardOffline = false;
    } catch {
        boardOffline = true;
    }
    renderBoard();
}

function renderBoard() {
    const el = $('landingBoard');
    const b = boardData;
    let html = `<div class="board-head"><span class="board-title">${esc(t('weekBoard'))}</span>`;
    if (b) html += `<span class="board-reset">${esc(t('resetsIn', { t: fmtDuration(b.resetsAt - (Date.now() + boardSkew)) }))}</span>`;
    html += '</div>';
    if (!b) {
        html += `<div class="board-msg">${esc(t(boardOffline ? 'boardOffline' : 'boardLoading'))}</div>`;
    } else if (!b.top.length) {
        html += `<div class="board-msg">${esc(t('boardEmpty'))}</div>`;
    } else {
        html += '<ol class="board-list">';
        b.top.slice(0, 5).forEach((r, i) => {
            html += `<li class="${r.me ? 'me' : ''}"><span class="rk">${i + 1}</span><span class="nm">${esc(r.name)}${r.me ? `<span class="tag">${esc(t('you'))}</span>` : ''}</span><span class="sc">${r.score}</span></li>`;
        });
        if (b.me && b.me.rank > 5) {
            html += `<li class="me"><span class="rk">${b.me.rank}</span><span class="nm">${esc(myName || t('you'))}<span class="tag">${esc(t('you'))}</span></span><span class="sc">${b.me.score}</span></li>`;
        }
        html += '</ol>';
    }
    if (b && b.lastWeek) html += `<div class="board-foot">${esc(t('lastWeekChamp', { name: b.lastWeek.name, score: b.lastWeek.score }))}</div>`;
    el.innerHTML = html;
}

setInterval(() => { if (visible('landing')) refreshBoard(); }, 30000);

// ------------------------------------------------------------------ sheets
let nameCb = null;

function openSheet(id) {
    for (const s of ['nameSheet', 'joinSheet', 'settingsSheet']) $(s).classList.toggle('hidden', s !== id);
    $('backdrop').classList.remove('hidden');
}
function closeSheets() {
    for (const s of ['nameSheet', 'joinSheet', 'settingsSheet']) $(s).classList.add('hidden');
    $('backdrop').classList.add('hidden');
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
}
const sheetOpen = () => !$('backdrop').classList.contains('hidden');

function askName(cb, force = false) {
    if (myName && !force) { cb && cb(); return; }
    nameCb = cb;
    $('nameInput').value = myName;
    $('nameErr').textContent = '';
    openSheet('nameSheet');
    $('nameInput').focus();
}

$('nameForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const n = cleanName($('nameInput').value);
    if (!n) { $('nameErr').textContent = t('nameInvalid'); return; }
    myName = n;
    store.set('neonPulse.name', n);
    api.name({ player: playerId, name: n }).catch(() => {});
    net.setName(n);
    renderSettings();
    closeSheets();
    const cb = nameCb;
    nameCb = null;
    if (cb) cb();
});
$('nameCancel').addEventListener('click', () => { nameCb = null; closeSheets(); });
$('backdrop').addEventListener('click', () => { nameCb = null; closeSheets(); });

function openJoin(prefill = '') {
    $('codeInput').value = prefill;
    $('joinErr').textContent = '';
    openSheet('joinSheet');
    $('codeInput').focus();
}
$('codeInput').addEventListener('input', () => {
    const el = $('codeInput');
    el.value = el.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
});
$('joinForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const code = $('codeInput').value.toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (code.length !== 4) { $('joinErr').textContent = t('err_code'); return; }
    askName(() => joinRoom(code));
});
$('joinCancel').addEventListener('click', closeSheets);

function renderSoundIcon() {
    $('soundOnIcon').classList.toggle('hidden', !sound.isEnabled());
    $('soundOffIcon').classList.toggle('hidden', sound.isEnabled());
}

function renderSettings() {
    $('setName').textContent = myName || t('noName');
    $('appVersion').textContent = APP_VERSION;
    for (const b of $('soundSeg').children) b.classList.toggle('on', (b.dataset.v === 'on') === sound.isEnabled());
    for (const b of $('langSeg').children) b.classList.toggle('on', b.dataset.v === (getLang() || 'nl'));
}

$('gearBtn').addEventListener('click', () => { renderSettings(); openSheet('settingsSheet'); });
$('settingsClose').addEventListener('click', closeSheets);
$('setNameBtn').addEventListener('click', () => askName(() => { renderSettings(); openSheet('settingsSheet'); }, true));
$('soundSeg').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    sound.unlock();
    sound.setEnabled(b.dataset.v === 'on');
    renderSoundIcon();
    renderSettings();
});
$('langSeg').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    setLang(b.dataset.v);
    renderStatic();
});
$('soundToggle').addEventListener('click', (e) => {
    e.stopPropagation();
    sound.unlock();
    sound.setEnabled(!sound.isEnabled());
    renderSoundIcon();
});

// ------------------------------------------------------------------ static texts
function renderStatic() {
    applyI18n();
    $('howTo').innerHTML = t(isTouch ? 'howToTouch' : 'howToKeys');
    $('restartHint').textContent = t(isTouch ? 'tapAnywhere' : 'pressSpace');
    $('highScoreDisplay').textContent = highScore;
    renderSoundIcon();
    renderSettings();
    renderBoard();
    if (room) {
        if (visible('lobby')) renderLobby();
        if (visible('resultScreen')) renderResult();
        updateTeamScores();
    }
}

// ------------------------------------------------------------------ intro + language
function runIntro(done) {
    const el = $('intro');
    const TEXT = 'An Artnomad Game';
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const timers = [];
    let ran = false, cancelled = false, finished = false;

    show('intro');
    setHud('none');

    const finish = () => {
        if (finished) return;
        finished = true;
        cancelled = true;
        timers.forEach(clearTimeout);
        done();
    };

    const run = (withSound) => {
        if (ran) return;
        ran = true;
        el.classList.add('started');
        $('introCaret').classList.remove('blink');
        if (withSound) sound.unlock();
        if (reduced) {
            $('introMark').classList.add('in');
            $('introTyped').textContent = TEXT;
            timers.push(setTimeout(finish, 900));
            return;
        }
        let i = 0;
        const step = () => {
            if (cancelled) return;
            i++;
            $('introTyped').textContent = TEXT.slice(0, i);
            if (withSound && TEXT[i - 1] !== ' ') sound.play('twKey');
            if (i < TEXT.length) timers.push(setTimeout(step, 135));
            else {
                $('introCaret').classList.add('blink');
                if (withSound) sound.play('twBell');
                timers.push(setTimeout(finish, 1300));
            }
        };
        // Strike one is the mark; the letters follow a beat later.
        timers.push(setTimeout(() => {
            if (cancelled) return;
            $('introMark').classList.add('in');
            if (withSound) sound.play('twKey');
            timers.push(setTimeout(step, 420));
        }, 350));
    };

    // Never a dead end: run silently if nobody taps.
    timers.push(setTimeout(() => run(false), 6500));
    const tap = () => (ran ? finish() : run(true));
    el.addEventListener('click', tap);
    el.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') tap(); });
}

for (const b of document.querySelectorAll('.lang-btn')) {
    b.addEventListener('click', () => {
        sound.unlock();
        setLang(b.dataset.lang);
        renderStatic();
        enterApp();
    });
}

// ------------------------------------------------------------------ landing
function goLanding() {
    closeSheets();
    game.toMenu();
    $('outBanner').classList.add('hidden');
    setHud('landing');
    show('landing');
    refreshBoard();
}

$('soloBtn').addEventListener('click', startSolo);
$('createBtn').addEventListener('click', () => { sound.unlock(); askName(createRoom); });
$('joinBtn').addEventListener('click', () => { sound.unlock(); openJoin(); });

$('restartBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    if (performance.now() >= restartReadyAt) startSolo();
});
$('menuBtn').addEventListener('click', (e) => { e.stopPropagation(); goLanding(); });
$('gameOverScreen').addEventListener('click', (e) => {
    if (e.target.closest('button, .week-result')) return;
    if (performance.now() >= restartReadyAt) startSolo();
});
$('pauseScreen').addEventListener('click', () => {
    sound.unlock();
    game.press();
    show(null);
});

// ------------------------------------------------------------------ rooms
let room = null;
let awaiting = false;
let connectTimer = null;
let roundStarted = 0;
let liveScores = new Map();
let qrFor = null;

function startAwaiting() {
    awaiting = true;
    clearTimeout(connectTimer);
    connectTimer = setTimeout(() => {
        if (!awaiting) return;
        awaiting = false;
        net.disconnect();
        toast(t('err_offline'));
    }, 9000);
}

function createRoom() {
    closeSheets();
    net.connect({ player: playerId, name: myName });
    startAwaiting();
    net.send({ t: 'create' });
}

function joinRoom(code) {
    sound.unlock();
    closeSheets();
    net.connect({ player: playerId, name: myName });
    startAwaiting();
    net.send({ t: 'join', code });
}

function leaveRoom() {
    net.send({ t: 'leave' });
    net.disconnect();
    room = null;
    roundStarted = 0;
    session.del('neonPulse.room');
    goLanding();
}

net.on('ready', () => {
    // Reconnected while in a room: take our seat again.
    if (room && !awaiting) net.send({ t: 'join', code: room.code });
});

net.on('status', (s) => {
    $('connDot').classList.toggle('off', s !== 'open');
});

net.on('room', ({ room: r }) => {
    const prev = room;
    const me = r.players.find((p) => p.id === playerId);
    awaiting = false;
    clearTimeout(connectTimer);
    if (!me) { leaveRoom(); return; }
    room = r;
    session.set('neonPulse.room', r.code);

    if (prev && prev.code === r.code && r.phase === 'lobby' && r.players.length > prev.players.length) sound.play('join');
    for (const p of r.players) {
        if (r.phase !== 'playing' || !p.alive || !liveScores.has(p.id)) liveScores.set(p.id, p.score);
    }

    if (r.phase === 'lobby') {
        if (game.mode !== 'menu') game.toMenu();
        game.syncGhosts(r.players, playerId);
        $('outBanner').classList.add('hidden');
        if (!visible('lobby')) closeSheets();
        setHud('none');
        show('lobby');
        renderLobby();
    } else if (r.phase === 'playing') {
        if (roundStarted !== r.round) {
            roundStarted = r.round;
            liveScores = new Map(r.players.map((p) => [p.id, 0]));
            closeSheets();
            game.startMp({ seed: r.seed, startAt: r.startAt, now: net.serverNow, color: TEAM_COLORS[me.team] });
            show(null);
            setHud('mp');
            updateScore(0);
            $('pillA').classList.toggle('mine', me.team === 0);
            $('pillB').classList.toggle('mine', me.team === 1);
        }
        game.syncGhosts(r.players, playerId);
        if (!me.alive && game.mode === 'mp') {
            game.forceOut();
            $('outBanner').classList.remove('hidden');
        }
        updateTeamScores();
    } else if (r.phase === 'result') {
        game.endMp();
        $('outBanner').classList.add('hidden');
        setHud('none');
        show('resultScreen');
        renderResult();
        if (prev && prev.phase === 'playing' && r.result) {
            if (r.result.winner === me.team) sound.play('win');
            else if (r.result.winner >= 0) sound.play('lose');
        }
    }
});

net.on('pos', (m) => {
    liveScores.set(m.id, m.s);
    game.ghostPos(m.id, m.y);
    updateTeamScores();
});

net.on('error', (m) => {
    const msg = t(`err_${m.code}`);
    if (awaiting) {
        awaiting = false;
        clearTimeout(connectTimer);
        if (!room) net.disconnect();
        if (m.code === 'notfound') session.del('neonPulse.room');
    }
    toast(msg === `err_${m.code}` ? t('err_offline') : msg);
});

net.on('kicked', () => {
    toast(t('kicked'));
    leaveRoom();
});

function teamTotals() {
    const totals = [0, 0];
    if (!room) return totals;
    for (const p of room.players) {
        if (!p.inRound) continue;
        const s = p.id === playerId && game.mode === 'mp' ? game.score : (liveScores.get(p.id) ?? p.score);
        totals[p.team] += s;
    }
    return totals;
}

function updateTeamScores() {
    const [a, b] = teamTotals();
    $('teamScoreA').textContent = a;
    $('teamScoreB').textContent = b;
}

const CROWN = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M3 7l4.5 4L12 4l4.5 7L21 7l-2 12H5L3 7z"/></svg>';

function qrSvg(text) {
    if (typeof window.qrcode !== 'function') return '';
    const qr = window.qrcode(0, 'M');
    qr.addData(text);
    qr.make();
    const n = qr.getModuleCount();
    let d = '';
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c} ${r}h1v1h-1z`;
    return `<svg viewBox="0 0 ${n} ${n}" shape-rendering="crispEdges" role="img" aria-label="QR"><path d="${d}" fill="#05050a"/></svg>`;
}

const roomUrl = (code) => `${location.origin}/?room=${code}`;

function renderLobby() {
    const r = room;
    if (!r) return;
    $('codeBtn').textContent = r.code;
    if (qrFor !== r.code) {
        qrFor = r.code;
        $('qr').innerHTML = qrSvg(roomUrl(r.code));
    }
    const standing = $('standing');
    standing.classList.toggle('hidden', r.round < 1);
    standing.textContent = t('standing', { a: r.wins[0], b: r.wins[1] });

    const me = r.players.find((p) => p.id === playerId);
    for (const team of [0, 1]) {
        const list = r.players.filter((p) => p.team === team);
        let html = '';
        for (const p of list) {
            html += `<div class="slot${p.connected ? '' : ' away'}"><span class="dot"></span><span class="nm">${esc(p.name)}</span>${p.id === r.host ? CROWN : ''}${p.id === playerId ? `<span class="me">${esc(t('you'))}</span>` : ''}</div>`;
        }
        for (let i = list.length; i < 2; i++) {
            if (me && me.team !== team) html += `<button class="slot empty switch" data-team="${team}">${esc(t('switchHere'))}</button>`;
            else html += `<div class="slot empty">${esc(t('openSlot'))}</div>`;
        }
        $(team === 0 ? 'slotsA' : 'slotsB').innerHTML = html;
    }

    const isHost = r.host === playerId;
    const counts = [0, 0];
    for (const p of r.players) if (p.connected) counts[p.team]++;
    const ok = counts[0] >= 1 && counts[1] >= 1;
    const btn = $('startRoundBtn');
    btn.classList.toggle('hidden', !isHost);
    btn.disabled = !ok;
    btn.textContent = t('startVs', { a: counts[0], b: counts[1] });
    $('lobbyHint').textContent = isHost ? (ok ? '' : t('needTeams')) : t('waitHost');
}

$('slotsA').parentElement.parentElement.addEventListener('click', (e) => {
    const b = e.target.closest('.switch');
    if (!b) return;
    sound.play('tap');
    net.send({ t: 'team', team: Number(b.dataset.team) });
});

$('startRoundBtn').addEventListener('click', () => {
    sound.unlock();
    const btn = $('startRoundBtn');
    btn.disabled = true;
    net.send({ t: 'start' });
    setTimeout(() => { if (room && room.phase === 'lobby') renderLobby(); }, 1500);
});

async function shareRoom() {
    if (!room) return;
    const text = t('shareText', { code: room.code });
    const url = roomUrl(room.code);
    if (navigator.share) {
        try { await navigator.share({ title: 'Neon Pulse', text, url }); } catch { /* cancelled */ }
        return;
    }
    try {
        await navigator.clipboard.writeText(`${text}\n${url}`);
        $('shareLabel').textContent = t('copied');
        setTimeout(() => { $('shareLabel').textContent = t('shareCode'); }, 1400);
    } catch { /* no clipboard */ }
}
$('shareBtn').addEventListener('click', shareRoom);
$('codeBtn').addEventListener('click', shareRoom);
$('leaveBtn').addEventListener('click', leaveRoom);
$('resultLeaveBtn').addEventListener('click', leaveRoom);
$('againRoundBtn').addEventListener('click', () => { sound.unlock(); net.send({ t: 'again' }); });

function renderResult() {
    const r = room;
    if (!r || !r.result) return;
    const res = r.result;
    const title = $('resultTitle');
    title.className = `result-title ${res.winner === 0 ? 'a' : res.winner === 1 ? 'b' : 'draw'}`;
    title.textContent = res.winner < 0 ? t('draw') : t('teamWins', { team: t(res.winner === 0 ? 'teamA' : 'teamB') });
    $('resultRound').textContent = t('roundN', { n: r.round });
    $('resA').textContent = res.totals[0];
    $('resB').textContent = res.totals[1];
    $('rteamA').classList.toggle('win', res.winner === 0);
    $('rteamB').classList.toggle('win', res.winner === 1);
    for (const team of [0, 1]) {
        const rows = res.scores.filter((s) => s.team === team).sort((x, y) => y.score - x.score);
        $(team === 0 ? 'resPlayersA' : 'resPlayersB').innerHTML = rows
            .map((s) => `<div><span>${esc(s.name)}${s.id === playerId ? ` (${esc(t('you'))})` : ''}</span><b>${s.score}</b></div>`)
            .join('');
    }
    $('resultStanding').textContent = t('standing', { a: r.wins[0], b: r.wins[1] });
    const isHost = r.host === playerId;
    $('againRoundBtn').classList.toggle('hidden', !isHost);
    $('resultHint').textContent = isHost ? '' : t('waitNext');
}

// ------------------------------------------------------------------ input
function canvasPress(e) {
    if (e.type === 'touchstart') e.preventDefault();
    sound.unlock();
    game.press();
}
const canvas = $('gameCanvas');
canvas.addEventListener('touchstart', canvasPress, { passive: false });
canvas.addEventListener('mousedown', canvasPress);
// iOS sometimes only releases audio when the finger lifts.
window.addEventListener('touchend', () => sound.unlock(), { passive: true });

window.addEventListener('keydown', (e) => {
    if (e.target && e.target.matches && e.target.matches('input, textarea')) return;
    if (sheetOpen()) {
        if (e.key === 'Escape') { nameCb = null; closeSheets(); }
        return;
    }
    if (e.code === 'Space' || e.code === 'ArrowUp') {
        e.preventDefault();
        if (e.repeat) return;
        sound.unlock();
        const m = game.mode;
        if (m === 'solo' || m === 'mp') game.press();
        else if (m === 'paused') { game.press(); show(null); }
        else if (visible('landing')) startSolo();
        else if (visible('gameOverScreen') && performance.now() >= restartReadyAt) startSolo();
        else if (visible('intro')) $('intro').click();
    } else if (e.code === 'Escape' || e.code === 'KeyP') {
        if (game.pause()) show('pauseScreen');
        else if (game.mode === 'paused') { game.press(); show(null); }
    }
});

document.addEventListener('visibilitychange', () => {
    if (document.hidden && game.pause()) show('pauseScreen');
});
window.addEventListener('pagehide', () => { if (game.pause()) show('pauseScreen'); });
window.addEventListener('resize', () => game.resize());
window.addEventListener('orientationchange', () => setTimeout(() => game.resize(), 150));
document.addEventListener('gesturestart', (e) => e.preventDefault());

// ------------------------------------------------------------------ boot
const params = new URLSearchParams(location.search);
let deepCode = (params.get('room') || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
if (params.has('room')) history.replaceState(null, '', location.pathname);

function enterApp() {
    goLanding();
    const code = deepCode.length === 4 ? deepCode : session.get('neonPulse.room');
    deepCode = '';
    if (code && code.length === 4) askName(() => joinRoom(code));
}

function afterIntro() {
    session.set('neonPulse.introSeen', '1');
    if (!getLang()) {
        setHud('none');
        show('langScreen');
    } else {
        enterApp();
    }
}

renderStatic();
if (isIOS && !isStandalone) $('installTip').classList.remove('hidden');
if (session.get('neonPulse.introSeen') === '1') afterIntro();
else runIntro(afterIntro);

if ('serviceWorker' in navigator && location.protocol === 'https:') {
    window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
}
