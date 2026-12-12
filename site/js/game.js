// Neon Pulse engine: canvas, physics, solo mode and the live room mode.
// Physics run in fixed 1/60 s steps so 60 Hz and 120 Hz screens play the same.

const STEP = 1000 / 60;
export const TEAM_COLORS = ['#00f3ff', '#ff2bd6'];
const SOLO_GATE_COLORS = ['#ff007f', '#9d00ff', '#00ff88', '#ff5500'];
const MP_GATE_COLORS = ['#7c3aed', '#00ff88', '#ff6a00'];

const GRAVITY = 0.45;
const JUMP = -8.5;
const MARGIN = 80;
const MP_FIRST_GATE = 560;

function mulberry32(a) {
    return function () {
        a |= 0;
        a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

export function createGame(canvas, probe, hooks) {
    const ctx = canvas.getContext('2d', { alpha: false });

    // W/H are world units; on narrow screens the view zooms out a little so you
    // see further ahead (view < 1), the physics stay in world units.
    let W = 0, H = 0, dpr = 1, view = 1;
    let playTop = 0, playBottom = 0;
    let lastGapY = null;
    let bgGrad = null;
    let baseSpeed = 4.2, speedCap = 4.5, currentSpeed = 4.2;

    // menu | solo | paused | over | mp | mpdone
    let mode = 'menu';
    let frameCount = 0;
    let shakeTime = 0, shakeIntensity = 0;

    const player = { x: 0, y: 0, radius: 14, vy: 0, trail: [], color: TEAM_COLORS[0], alive: true };
    let gates = [], particles = [], texts = [], stars = [];
    let score = 0, combo = 1, gatesPassed = 0;
    let mp = null;

    const sound = (type, n) => hooks.sound && hooks.sound(type, n);

    // ------------------------------------------------------------------ screen
    function resize() {
        const sw = window.innerWidth;
        const sh = window.innerHeight;
        dpr = Math.min(window.devicePixelRatio || 1, 2);
        view = sw < 600 ? Math.max(0.74, Math.min(1, sw / 500)) : 1;
        W = sw / view;
        H = sh / view;
        canvas.width = Math.round(sw * dpr);
        canvas.height = Math.round(sh * dpr);

        const cs = getComputedStyle(probe);
        playTop = (parseFloat(cs.paddingTop) || 0) / view;
        playBottom = H - (parseFloat(cs.paddingBottom) || 0) / view;

        player.x = Math.max(70, Math.min(W * 0.2, 220));
        if (mode === 'menu') player.y = mid();

        baseSpeed = Math.max(4, Math.min(W * 0.0045, 6.5));
        speedCap = sw < 600 ? 2.6 : 4.5;
        if (mode !== 'solo') currentSpeed = baseSpeed;

        bgGrad = ctx.createRadialGradient(W / 2, H / 2, 50, W / 2, H / 2, Math.max(W, H));
        bgGrad.addColorStop(0, '#0d0d1a');
        bgGrad.addColorStop(1, '#040408');

        stars = [];
        const n = Math.max(20, Math.floor((W * H) / 12000));
        for (let i = 0; i < n; i++) {
            stars.push({
                x: Math.random() * W,
                y: Math.random() * H,
                size: Math.random() * 2 + 0.5,
                speed: Math.random() * 0.8 + 0.2,
                alpha: Math.random() * 0.6 + 0.2,
            });
        }
    }

    const mid = () => (playTop + playBottom) / 2;
    const normY = (y) => (y - playTop) / Math.max(1, playBottom - playTop);

    // ------------------------------------------------------------------ effects
    function explode(x, y, color, count = 25) {
        for (let i = 0; i < count; i++) {
            const a = Math.random() * Math.PI * 2;
            const s = Math.random() * 6 + 1;
            particles.push({
                x, y, vx: Math.cos(a) * s, vy: Math.sin(a) * s,
                radius: Math.random() * 4 + 2, color, alpha: 1,
                decay: Math.random() * 0.02 + 0.015,
            });
        }
    }

    function pulseParticles() {
        for (let i = 0; i < 6; i++) {
            particles.push({
                x: player.x - 5, y: player.y + 5,
                vx: (Math.random() - 0.8) * 3, vy: Math.random() * 3 + 1,
                radius: Math.random() * 3 + 1.5, color: player.color, alpha: 1, decay: 0.04,
            });
        }
    }

    function addText(x, y, text, color) {
        texts.push({ x, y, text, color, alpha: 1, vy: -1.8 });
    }

    function shake(d, i) { shakeTime = d; shakeIntensity = i; }

    function updateTrail() {
        player.trail.push({ x: player.x, y: player.y });
        if (player.trail.length > 18) player.trail.shift();
        for (const t of player.trail) t.x -= currentSpeed * 0.85;
    }

    function ambientStep(starFactor) {
        frameCount++;
        for (const s of stars) {
            s.x -= s.speed * starFactor;
            if (s.x < 0) { s.x = W; s.y = Math.random() * H; }
        }
        if (shakeTime > 0) shakeTime--;
        for (let i = particles.length - 1; i >= 0; i--) {
            const p = particles[i];
            p.x += p.vx; p.y += p.vy; p.alpha -= p.decay;
            if (p.alpha <= 0) particles.splice(i, 1);
        }
        for (let i = texts.length - 1; i >= 0; i--) {
            const t = texts[i];
            t.y += t.vy; t.alpha -= 0.02;
            if (t.alpha <= 0) texts.splice(i, 1);
        }
    }

    function hover() {
        player.y = mid() + Math.sin(frameCount * 0.06) * 15;
        updateTrail();
    }

    // ------------------------------------------------------------------ shared gate logic
    // Returns true when the player crashed into this gate.
    function gateLogic(g) {
        const topWall = g.gapY - g.gapHeight / 2;
        const bottomWall = g.gapY + g.gapHeight / 2;

        if (player.x + player.radius > g.x && player.x - player.radius < g.x + g.width) {
            if (player.y - player.radius < topWall || player.y + player.radius > bottomWall) return true;

            const d = Math.hypot(player.x - (g.x + g.width / 2), player.y - g.gapY);
            if (!g.coreCollected && d < player.radius + 16) {
                g.coreCollected = true;
                combo++;
                score += combo;
                hooks.onScore && hooks.onScore(score, combo);
                sound('combo', combo - 2);
                explode(g.x + g.width / 2, g.gapY, '#ffd700', 18);
                addText(player.x, player.y - 25, `PERFECT! +${combo}`, '#ffd700');
                shake(6, 3);
            }
        }

        if (!g.passed && g.x + g.width < player.x - player.radius) {
            g.passed = true;
            gatesPassed++;
            if (!g.coreCollected) {
                combo = 1;
                score += 1;
                hooks.onScore && hooks.onScore(score, combo);
                sound('score');
                addText(player.x, player.y - 20, '+1', player.color);
            }
        }
        return false;
    }

    function outOfBounds() {
        return player.y - player.radius < playTop || player.y + player.radius > playBottom;
    }

    function crashFx() {
        sound('crash');
        shake(20, 12);
        explode(player.x, player.y, player.color, 40);
        explode(player.x, player.y, '#ff007f', 30);
    }

    // How far the next gap may sit above or below the previous one: about half
    // the distance between two gates, so you can always see the climb coming.
    const maxShift = (spacing) => Math.min(200, Math.max(110, spacing * 0.55));

    // ------------------------------------------------------------------ solo
    const soloSpacing = () => Math.max(280, 360 - score * 1.2);

    function spawnSoloGate(x) {
        const minGap = 135;
        const maxGap = Math.max(150, 210 - score * 1.2);
        const gapHeight = Math.random() * (maxGap - minGap) + minGap;
        const minY = playTop + MARGIN + gapHeight / 2;
        const maxY = Math.max(minY, playBottom - MARGIN - gapHeight / 2);
        const prev = lastGapY ?? mid();
        const dy = maxShift(soloSpacing());
        const lo = Math.max(minY, prev - dy);
        const hi = Math.min(maxY, prev + dy);
        const gapY = hi >= lo ? lo + Math.random() * (hi - lo) : Math.min(maxY, Math.max(minY, prev));
        lastGapY = gapY;
        gates.push({
            x, width: 24,
            gapY,
            gapHeight,
            color: SOLO_GATE_COLORS[Math.floor(Math.random() * SOLO_GATE_COLORS.length)],
            passed: false, coreCollected: false, pulseAngle: 0,
        });
    }

    function soloStep() {
        ambientStep(currentSpeed / baseSpeed);
        player.vy += GRAVITY;
        player.y += player.vy;
        updateTrail();
        currentSpeed = baseSpeed + Math.min(score * 0.05, speedCap);

        if (outOfBounds()) return soloOver();

        if (!gates.length || W - gates[gates.length - 1].x >= soloSpacing()) spawnSoloGate(W + 50);

        for (let i = gates.length - 1; i >= 0; i--) {
            const g = gates[i];
            g.x -= currentSpeed;
            g.pulseAngle += 0.1;
            if (gateLogic(g)) return soloOver();
            if (g.x + g.width < -50) gates.splice(i, 1);
        }
    }

    function soloOver() {
        mode = 'over';
        player.alive = false;
        crashFx();
        hooks.onSoloOver && hooks.onSoloOver({ score, gates: gatesPassed });
    }

    function resetRun(color) {
        score = 0;
        combo = 1;
        gatesPassed = 0;
        gates = [];
        texts = [];
        lastGapY = null;
        player.color = color;
        player.alive = true;
        player.y = mid();
        player.vy = 0;
        player.trail = [];
        currentSpeed = baseSpeed;
        frameCount = 0;
    }

    // ------------------------------------------------------------------ live room mode
    const mpSpacing = (i) => Math.max(280, 360 - i * 1.6);
    const mpSpeed = (f) => 4.2 + Math.min(f * 0.0008, 2.8);

    // Gates are generated in order on every device from the same seed. The gap
    // height position is kept as a 0..1 fraction (shift limited against a 600 px
    // reference span), so every player gets the same course whatever the screen.
    function mpGate(i, wx) {
        const r = mulberry32((mp.seed ^ Math.imul(i + 1, 0x9e3779b1)) >>> 0);
        const r1 = r(), r2 = r(), r3 = r();
        const gapMax = Math.max(150, 210 - i * 1.8);
        const gapHeight = 135 + r2 * (gapMax - 135);
        const span = Math.max(0, playBottom - playTop - 2 * MARGIN - gapHeight);
        const dn = maxShift(mpSpacing(i)) / 600;
        const prev = mp.lastN ?? 0.5;
        const lo = Math.max(0, prev - dn);
        const hi = Math.min(1, prev + dn);
        const n = lo + r1 * (hi - lo);
        mp.lastN = n;
        return {
            wx, x: 0, width: 24,
            gapY: playTop + MARGIN + gapHeight / 2 + n * span,
            gapHeight,
            color: MP_GATE_COLORS[Math.floor(r3 * MP_GATE_COLORS.length)],
            passed: false, coreCollected: false, pulseAngle: 0,
        };
    }

    function mpStep() {
        mp.frame++;
        currentSpeed = mpSpeed(mp.frame);
        ambientStep(currentSpeed / 4.2);
        mp.dist += currentSpeed;

        while (player.x + (mp.nextWx - mp.dist) < W + 80) {
            gates.push(mpGate(mp.nextIndex, mp.nextWx));
            mp.nextWx += mpSpacing(mp.nextIndex);
            mp.nextIndex++;
        }
        for (let i = gates.length - 1; i >= 0; i--) {
            const g = gates[i];
            g.x = player.x + (g.wx - mp.dist);
            g.pulseAngle += 0.1;
            if (g.x + g.width < -50) gates.splice(i, 1);
        }

        for (const gh of mp.ghosts.values()) {
            gh.y += (gh.ty - gh.y) * 0.35;
        }

        if (!player.alive) return;

        if (mp.frame === 0) {
            player.vy = JUMP;
            pulseParticles();
            sound('jump');
        }
        player.vy += GRAVITY;
        player.y += player.vy;
        updateTrail();

        if (outOfBounds()) return mpCrash();
        for (const g of gates) if (gateLogic(g)) return mpCrash();

        if (mp.frame % 5 === 0) hooks.onMpPos && hooks.onMpPos(normY(player.y), score, mp.frame);
    }

    function mpCrash() {
        if (!player.alive) return;
        player.alive = false;
        crashFx();
        hooks.onMpCrash && hooks.onMpCrash(score);
    }

    // ------------------------------------------------------------------ loop
    let acc = 0, last = 0;

    function loop(now) {
        if (!last) last = now;
        let dt = now - last;
        last = now;
        if (dt > 250) dt = STEP;

        if (mode === 'mp') {
            const target = Math.floor((mp.now() - mp.startAt) / STEP);
            if (target < 0) {
                acc += dt;
                while (acc >= STEP) { ambientStep(0.5); hover(); acc -= STEP; }
            } else {
                acc = 0;
                // Too far behind (app was in the background): you are out, the course goes on.
                if (player.alive && target - mp.frame > 180) mpCrash();
                const max = player.alive ? 8 : 20000;
                let n = 0;
                while (mp.frame < target && n < max) { mpStep(); n++; }
            }
        } else {
            acc += dt;
            let n = 0;
            while (acc >= STEP && n < 4) {
                if (mode === 'solo') soloStep();
                else if (mode === 'menu') { ambientStep(0.5); hover(); }
                else if (mode === 'over' || mode === 'mpdone') ambientStep(0.5);
                else if (mode === 'paused') { /* frozen */ }
                acc -= STEP;
                n++;
            }
            if (n === 4) acc = 0;
        }

        draw();
        requestAnimationFrame(loop);
    }

    // ------------------------------------------------------------------ drawing
    function glow(color, blur) {
        ctx.shadowColor = color;
        ctx.shadowBlur = blur * dpr * view; // shadowBlur ignores the transform
    }

    function drawOrb(x, y, r, color, alpha) {
        ctx.globalAlpha = alpha;
        glow(color, 22);
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fill();
        ctx.shadowBlur = 0;
        ctx.fillStyle = '#ffffff';
        ctx.beginPath();
        ctx.arc(x, y, r * 0.55, 0, Math.PI * 2);
        ctx.fill();
        ctx.globalAlpha = 1;
    }

    function draw() {
        ctx.setTransform(dpr * view, 0, 0, dpr * view, 0, 0);
        ctx.shadowBlur = 0;
        ctx.globalAlpha = 1;
        ctx.fillStyle = bgGrad;
        ctx.fillRect(0, 0, W, H);

        ctx.save();
        if (shakeTime > 0) {
            ctx.translate((Math.random() - 0.5) * shakeIntensity, (Math.random() - 0.5) * shakeIntensity);
        }

        // grid
        ctx.strokeStyle = 'rgba(0, 243, 255, 0.05)';
        ctx.lineWidth = 1;
        const grid = 50;
        const off = -(frameCount * (currentSpeed * 0.3)) % grid;
        ctx.beginPath();
        for (let x = off; x < W; x += grid) { ctx.moveTo(x, 0); ctx.lineTo(x, H); }
        for (let y = 0; y < H; y += grid) { ctx.moveTo(0, y); ctx.lineTo(W, y); }
        ctx.stroke();

        // stars
        ctx.fillStyle = '#fff';
        for (const s of stars) {
            ctx.globalAlpha = s.alpha;
            ctx.beginPath();
            ctx.arc(s.x, s.y, s.size, 0, Math.PI * 2);
            ctx.fill();
        }
        ctx.globalAlpha = 1;

        // danger edges inside the safe area
        glow('#ff0055', 15);
        ctx.fillStyle = '#ff0055';
        ctx.fillRect(0, playTop, W, 4);
        ctx.fillRect(0, playBottom - 4, W, 4);
        ctx.shadowBlur = 0;

        // gates
        for (const g of gates) {
            if (g.x > W + 40 || g.x + g.width < -40) continue;
            const topH = g.gapY - g.gapHeight / 2;
            const botY = g.gapY + g.gapHeight / 2;
            const botH = H - botY;

            glow(g.color, 20);
            ctx.fillStyle = g.color;
            ctx.beginPath();
            if (ctx.roundRect) {
                ctx.roundRect(g.x, -10, g.width, topH + 10, 8);
                ctx.roundRect(g.x, botY, g.width, botH + 10, 8);
            } else {
                ctx.rect(g.x, -10, g.width, topH + 10);
                ctx.rect(g.x, botY, g.width, botH + 10);
            }
            ctx.fill();
            ctx.shadowBlur = 0;
            ctx.fillStyle = 'rgba(255, 255, 255, 0.7)';
            ctx.fillRect(g.x + g.width * 0.35, 0, g.width * 0.3, Math.max(0, topH - 4));
            ctx.fillRect(g.x + g.width * 0.35, botY + 4, g.width * 0.3, botH);

            if (!g.coreCollected) {
                const ps = 8 + Math.sin(g.pulseAngle) * 2.5;
                const cx = g.x + g.width / 2;
                ctx.beginPath();
                ctx.arc(cx, g.gapY, ps + 5, 0, Math.PI * 2);
                ctx.strokeStyle = 'rgba(255, 215, 0, 0.4)';
                ctx.lineWidth = 2;
                ctx.stroke();
                glow('#ffd700', 15);
                ctx.fillStyle = '#ffd700';
                ctx.beginPath();
                ctx.arc(cx, g.gapY, ps, 0, Math.PI * 2);
                ctx.fill();
                ctx.shadowBlur = 0;
            }
        }

        // ghosts (other players in the room)
        if (mp && (mode === 'mp' || mode === 'mpdone')) {
            ctx.font = '600 11px Orbitron, sans-serif';
            ctx.textAlign = 'center';
            for (const gh of mp.ghosts.values()) {
                if (!gh.alive) continue;
                const y = playTop + gh.y * (playBottom - playTop);
                drawOrb(player.x, y, 12, gh.color, 0.42);
                ctx.globalAlpha = 0.75;
                ctx.fillStyle = gh.color;
                ctx.fillText(gh.name, player.x, y - 20);
                ctx.globalAlpha = 1;
            }
        }

        // player + trail
        const showPlayer = player.alive && mode !== 'over' && mode !== 'mpdone';
        if (showPlayer) {
            const n = player.trail.length;
            const rgb = hexToRgb(player.color);
            for (let i = 0; i < n - 1; i++) {
                const ratio = i / n;
                ctx.beginPath();
                ctx.arc(player.trail[i].x, player.trail[i].y, player.radius * ratio * 0.85, 0, Math.PI * 2);
                ctx.fillStyle = `rgba(${rgb}, ${ratio * 0.4})`;
                ctx.fill();
            }
            drawOrb(player.x, player.y, player.radius, player.color, 1);
        }

        // particles: additive instead of a shadow per particle (much lighter on phones)
        if (particles.length) {
            ctx.globalCompositeOperation = 'lighter';
            for (const p of particles) {
                const a = Math.max(0, p.alpha);
                ctx.fillStyle = p.color;
                ctx.globalAlpha = a * 0.25;
                ctx.beginPath();
                ctx.arc(p.x, p.y, p.radius * 2.2, 0, Math.PI * 2);
                ctx.fill();
                ctx.globalAlpha = a;
                ctx.beginPath();
                ctx.arc(p.x, p.y, p.radius, 0, Math.PI * 2);
                ctx.fill();
            }
            ctx.globalAlpha = 1;
            ctx.globalCompositeOperation = 'source-over';
        }

        // floating texts
        if (texts.length) {
            ctx.font = 'bold 18px Orbitron, sans-serif';
            ctx.textAlign = 'center';
            for (const t of texts) {
                ctx.globalAlpha = Math.max(0, t.alpha);
                ctx.fillStyle = t.color;
                glow(t.color, 8);
                ctx.fillText(t.text, t.x, t.y);
            }
            ctx.shadowBlur = 0;
            ctx.globalAlpha = 1;
        }

        ctx.restore();

        // countdown for the live mode
        if (mode === 'mp') {
            const ms = mp.startAt - mp.now();
            let label = null;
            if (ms > 0) label = String(Math.min(3, Math.ceil(ms / 1000)));
            else if (ms > -700) label = 'GO!';
            if (label) {
                const k = ms > 0 ? (ms % 1000) / 1000 : 1 + ms / 700;
                ctx.save();
                ctx.globalAlpha = Math.max(0, Math.min(1, k + 0.2));
                ctx.font = `900 ${Math.round(Math.min(W, 500) * 0.26)}px Orbitron, sans-serif`;
                ctx.textAlign = 'center';
                ctx.textBaseline = 'middle';
                glow(player.color, 30);
                ctx.fillStyle = '#ffffff';
                ctx.fillText(label, W / 2, H * 0.42);
                ctx.restore();
            }
            if (ms > 0 && Math.ceil(ms / 1000) !== mp.lastCount) {
                mp.lastCount = Math.ceil(ms / 1000);
                if (mp.lastCount <= 3) sound('tick');
            } else if (ms <= 0 && mp.lastCount !== 0) {
                mp.lastCount = 0;
                sound('go');
            }
        }
    }

    const rgbCache = {};
    function hexToRgb(hex) {
        if (!rgbCache[hex]) {
            const n = parseInt(hex.slice(1), 16);
            rgbCache[hex] = `${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}`;
        }
        return rgbCache[hex];
    }

    // ------------------------------------------------------------------ public API
    const api = {
        get mode() { return mode; },
        get score() { return score; },

        toMenu() {
            mode = 'menu';
            mp = null;
            gates = [];
            player.alive = true;
            player.color = TEAM_COLORS[0];
            player.vy = 0;
            currentSpeed = baseSpeed;
        },

        startSolo() {
            mp = null;
            resetRun(TEAM_COLORS[0]);
            mode = 'solo';
            spawnSoloGate(W + 250);
            api.press();
        },

        // Jump (or resume when paused). Returns true if the press was used.
        press() {
            if (mode === 'paused') { mode = 'solo'; last = 0; }
            if (mode === 'solo' || (mode === 'mp' && player.alive && mp.frame >= 0)) {
                player.vy = JUMP;
                sound('jump');
                pulseParticles();
                return true;
            }
            return false;
        },

        pause() {
            if (mode === 'solo') { mode = 'paused'; return true; }
            return false;
        },

        startMp({ seed, startAt, now, color }) {
            resetRun(color);
            mp = {
                seed, startAt, now,
                frame: -1, dist: 0, nextIndex: 0, nextWx: MP_FIRST_GATE, lastN: null,
                ghosts: mp ? mp.ghosts : new Map(), lastCount: null,
            };
            for (const gh of mp.ghosts.values()) { gh.y = gh.ty = 0.5; }
            mode = 'mp';
            acc = 0;
        },

        // Keep the ghost roster in step with the room.
        syncGhosts(players, myId) {
            if (!mp) mp = { ghosts: new Map() };
            const seen = new Set();
            for (const p of players) {
                if (p.id === myId) continue;
                seen.add(p.id);
                let gh = mp.ghosts.get(p.id);
                if (!gh) {
                    gh = { y: 0.5, ty: 0.5, alive: true };
                    mp.ghosts.set(p.id, gh);
                }
                const wasAlive = gh.alive;
                gh.name = p.name;
                gh.color = TEAM_COLORS[p.team] || TEAM_COLORS[0];
                gh.alive = !!p.alive && p.inRound;
                if (wasAlive && !gh.alive && mode === 'mp' && mp.frame >= 0) {
                    explode(player.x, playTop + gh.y * (playBottom - playTop), gh.color, 22);
                }
            }
            for (const id of [...mp.ghosts.keys()]) if (!seen.has(id)) mp.ghosts.delete(id);
        },

        ghostPos(id, y) {
            const gh = mp && mp.ghosts.get(id);
            if (gh) gh.ty = Math.max(0, Math.min(1, y));
        },

        // Server says this player is out (e.g. reconnect after a crash).
        forceOut() {
            if (mode === 'mp' && player.alive) {
                player.alive = false;
                crashFx();
            }
        },

        endMp() {
            if (mode === 'mp') mode = 'mpdone';
        },

        resize,
    };

    resize();
    requestAnimationFrame(loop);
    return api;
}
