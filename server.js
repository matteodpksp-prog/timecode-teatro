const express = require('express');
const http = require('http');
const https = require('https');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { Server } = require('socket.io');
const QRCode = require('qrcode');
const LogUtils = require('./public/js/log-utils.js');

// ============================================================
//  CONFIGURAZIONE (sovrascrivibile da variabili d'ambiente)
//    PORT=3000            porta HTTP
//    HTTPS=0              disattiva HTTPS (attivo di default)
//    HTTPS_PORT=3443      porta HTTPS
//    CERT_FILE / KEY_FILE certificato proprio (es. creato con mkcert)
//    PUBLIC_HOST=1.2.3.4  IP/host da mostrare nel QR (utile in Docker/VPN)
//    MASTER_PIN=1234      se impostato, la regia richiede il PIN
//    DATA_DIR=./data      cartella per stato, registri e certificati
// ============================================================
const PORT = parseInt(process.env.PORT, 10) || 3000;
const HTTPS_ENABLED = process.env.HTTPS !== '0';
const HTTPS_PORT = parseInt(process.env.HTTPS_PORT, 10) || (PORT === 3000 ? 3443 : PORT + 1);
const MASTER_PIN = (process.env.MASTER_PIN || '').trim();
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'state.json');
const LOG_DIR = path.join(DATA_DIR, 'logs');
const CERT_CACHE = path.join(DATA_DIR, 'certs', 'selfsigned.json');
const VALID_FPS = [24, 25, 30, 60];
const ROLES = ['generale', 'palco', 'quinte', 'camerini', 'luci', 'audio'];
const MAX_LOG_ENTRIES = 5000;

// Chiamate standard della direzione di scena (minuti prima dell'orario)
const CALLS = {
    show: [
        { min: 30, text: "Mezz'ora" },
        { min: 15, text: "Un quarto d'ora" },
        { min: 5, text: 'Cinque minuti' },
        { min: 1, text: 'Chi è di scena: ai posti!' }
    ],
    interval: [
        { min: 5, text: 'Cinque minuti alla ripresa' },
        { min: 1, text: 'Fine intervallo: ai posti!' }
    ]
};

const app = express();
app.use(express.static(path.join(__dirname, 'public')));
// Font serviti in locale: niente dipendenza da Internet in teatro
app.use('/vendor/fontsource', express.static(path.join(__dirname, 'node_modules', '@fontsource')));

const io = new Server({ maxHttpBufferSize: 2e6 });

// ------------------------------------------------------------
//  STATO
// ------------------------------------------------------------
let timecodeState = {
    isRunning: false,
    startTime: 0,
    accumulatedTime: 0,
    fps: 25,
    setlist: [],            // Array delle scene da CSV
    currentSceneIndex: 0,   // Indice della scena attiva
    countdown: null         // { kind: 'show'|'interval', target, fired: [min] }
};

const config = {
    clientUrl: '', masterUrl: '', qrCodeDataUrl: '',
    httpsUrl: '', httpsQrCodeDataUrl: '', httpsCustomCert: false,
    pinRequired: !!MASTER_PIN, roles: ROLES, calls: CALLS
};

const clients = new Map();     // socket.id -> { id, name, ip, deviceId, role }
let savedNames = {};           // deviceId (o IP) -> nome
let savedRoles = {};           // deviceId (o IP) -> ruolo
let showLog = newLog();        // registro della replica in corso

function newLog() {
    return { startedAt: Date.now(), entries: [] };
}

// ------------------------------------------------------------
//  PERSISTENZA SU DISCO (sopravvive al riavvio del server)
// ------------------------------------------------------------
function loadState() {
    try {
        const raw = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
        if (raw.timecode) {
            timecodeState.isRunning = !!raw.timecode.isRunning;
            timecodeState.startTime = Number(raw.timecode.startTime) || 0;
            timecodeState.accumulatedTime = Number(raw.timecode.accumulatedTime) || 0;
            if (VALID_FPS.includes(raw.timecode.fps)) timecodeState.fps = raw.timecode.fps;
        }
        timecodeState.setlist = sanitizeSetlist(raw.setlist);
        timecodeState.currentSceneIndex = clampIndex(raw.currentSceneIndex);
        if (raw.countdown && Number.isFinite(raw.countdown.target) && CALLS[raw.countdown.kind]) {
            timecodeState.countdown = { kind: raw.countdown.kind, target: raw.countdown.target, fired: Array.isArray(raw.countdown.fired) ? raw.countdown.fired : [] };
        }
        if (raw.savedNames && typeof raw.savedNames === 'object') savedNames = raw.savedNames;
        if (raw.savedRoles && typeof raw.savedRoles === 'object') savedRoles = raw.savedRoles;
        if (raw.showLog && Array.isArray(raw.showLog.entries)) showLog = raw.showLog;
        console.log(`💾 Stato ripristinato da ${DATA_FILE}`);
    } catch (e) {
        if (e.code !== 'ENOENT') console.warn('⚠️  Impossibile leggere lo stato salvato:', e.message);
    }
}

function snapshot() {
    return {
        timecode: {
            isRunning: timecodeState.isRunning,
            startTime: timecodeState.startTime,
            accumulatedTime: timecodeState.accumulatedTime,
            fps: timecodeState.fps
        },
        setlist: timecodeState.setlist,
        currentSceneIndex: timecodeState.currentSceneIndex,
        countdown: timecodeState.countdown,
        savedNames,
        savedRoles,
        showLog
    };
}

function writeJsonAtomic(file, data) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, file);
}

function writeStateNow() {
    try { writeJsonAtomic(DATA_FILE, snapshot()); }
    catch (e) { console.warn('⚠️  Impossibile salvare lo stato:', e.message); }
}

let saveTimer = null;
function saveState() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(writeStateNow, 300);
}

// ------------------------------------------------------------
//  VALIDAZIONE INPUT
// ------------------------------------------------------------
function str(v, max) {
    if (v === null || v === undefined) return '';
    return String(v).slice(0, max).trim();
}

function sanitizeSetlist(list) {
    if (!Array.isArray(list)) return [];
    return list.slice(0, 2000).map((item, i) => ({
        id: i,
        scena: str(item && item.scena, 50),
        nomeScena: str(item && item.nomeScena, 200) || `Scena ${i + 1}`,
        note: str(item && item.note, 500)
    }));
}

function clampIndex(i) {
    const n = Number(i);
    if (!Number.isInteger(n) || n < 0) return 0;
    return Math.min(n, Math.max(0, timecodeState.setlist.length - 1));
}

function elapsedMs() {
    return timecodeState.accumulatedTime + (timecodeState.isRunning ? Date.now() - timecodeState.startTime : 0);
}

function sceneInfo(index) {
    const s = timecodeState.setlist[index];
    if (!s) return null;
    return { index, name: s.nomeScena, label: s.scena || String(index + 1) };
}

// ------------------------------------------------------------
//  REGISTRO SERATA
// ------------------------------------------------------------
function logEvent(type, text, extra = {}) {
    const entry = { t: Date.now(), tc: elapsedMs(), type, text, ...extra };
    showLog.entries.push(entry);
    if (showLog.entries.length > MAX_LOG_ENTRIES) showLog.entries.splice(0, showLog.entries.length - MAX_LOG_ENTRIES);
    io.to('master').emit('log_entry', entry);
    saveState();
    return entry;
}

function logScene(index) {
    const s = sceneInfo(index);
    if (s) logEvent('scene', `Scena ${s.label} – ${s.name}`, s);
}

function hasSceneInLog() {
    return showLog.entries.some(e => e.type === 'scene');
}

function logFileName(startedAt) {
    const d = new Date(startedAt);
    const p = n => String(n).padStart(2, '0');
    return `replica_${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}.json`;
}

function listArchivedLogs() {
    try {
        return fs.readdirSync(LOG_DIR)
            .filter(f => /^replica_[\d_-]+\.json$/.test(f))
            .sort()
            .reverse();
    } catch (e) { return []; }
}

function readArchivedLog(file) {
    if (!/^replica_[\d_-]+\.json$/.test(file)) return null;
    try { return JSON.parse(fs.readFileSync(path.join(LOG_DIR, file), 'utf8')); }
    catch (e) { return null; }
}

// Una replica "vuota" (solo l'evento di apertura) non viene archiviata
function archiveCurrentLog() {
    if (!showLog.entries.some(e => e.type !== 'replica')) return null;
    const file = logFileName(showLog.startedAt);
    const data = { ...showLog, endedAt: Date.now(), fps: timecodeState.fps, setlist: timecodeState.setlist };
    writeJsonAtomic(path.join(LOG_DIR, file), data);
    return file;
}

function previousLogSummary() {
    const file = listArchivedLogs()[0];
    if (!file) return null;
    const log = readArchivedLog(file);
    if (!log) return null;
    return { file, startedAt: log.startedAt, totals: LogUtils.totalsByScene(LogUtils.computeSceneDurations(log.entries)) };
}

const TYPE_LABELS = {
    start: 'Start', stop: 'Stop', reset: 'Reset', goto: 'Vai a TC', scene: 'Scena',
    message: 'Messaggio', ciak: 'Ciak', call: 'Chiamata', countdown: 'Countdown',
    setlist: 'Scaletta', fps: 'FPS', note: 'Nota', replica: 'Replica'
};

function csvCell(v) {
    const s = String(v ?? '');
    return /[";\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function logToCsv(log, fps) {
    const p = n => String(n).padStart(2, '0');
    const lines = [];
    lines.push(['Data', 'Ora', 'Timecode', 'Tipo', 'Descrizione'].join(';'));
    for (const e of log.entries) {
        const d = new Date(e.t);
        lines.push([
            `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()}`,
            `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`,
            LogUtils.formatTcMs(e.tc, fps),
            TYPE_LABELS[e.type] || e.type,
            e.text
        ].map(csvCell).join(';'));
    }
    lines.push('');
    lines.push('RIEPILOGO SCENE');
    lines.push(['Scena', 'Nome', 'Durata (mm:ss)', 'Durata (secondi)'].join(';'));
    let total = 0;
    for (const r of LogUtils.totalsByScene(LogUtils.computeSceneDurations(log.entries))) {
        total += r.durationMs;
        lines.push([r.label, r.name, LogUtils.formatDuration(r.durationMs), Math.round(r.durationMs / 1000)].map(csvCell).join(';'));
    }
    lines.push(['', 'TOTALE', LogUtils.formatDuration(total), Math.round(total / 1000)].map(csvCell).join(';'));
    return '﻿' + lines.join('\r\n'); // BOM: Excel riconosce gli accenti
}

// --- API HTTP per scaricare i registri ---
function requirePin(req, res, next) {
    if (!MASTER_PIN) return next();
    const pin = req.get('x-master-pin') || req.query.pin || '';
    if (pin === MASTER_PIN) return next();
    res.status(401).send('PIN regia richiesto');
}

app.get('/api/logs', requirePin, (req, res) => {
    res.json({
        current: { startedAt: showLog.startedAt, entries: showLog.entries.length },
        archived: listArchivedLogs()
    });
});

app.get('/api/log.csv', requirePin, (req, res) => {
    let log = showLog, fps = timecodeState.fps, name = logFileName(showLog.startedAt);
    if (req.query.file) {
        const archived = readArchivedLog(String(req.query.file));
        if (!archived) return res.status(404).send('Registro non trovato');
        log = archived; fps = archived.fps || fps; name = String(req.query.file);
    }
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${name.replace(/\.json$/, '.csv')}"`);
    res.send(logToCsv(log, fps));
});

// ------------------------------------------------------------
//  CHIAMATE / COUNTDOWN
// ------------------------------------------------------------
function emitCall(text, sub) {
    io.to('monitor').emit('call', { text, sub: sub || '', at: Date.now() });
    logEvent('call', sub ? `${text} (${sub})` : text);
}

function hhmm(ms) {
    const d = new Date(ms);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function countdownSub(cd) {
    return cd.kind === 'show' ? `Inizio alle ${hhmm(cd.target)}` : `Ripresa alle ${hhmm(cd.target)}`;
}

function setCountdown(kind, target) {
    // Le chiamate già passate al momento dell'impostazione non vengono inviate
    const now = Date.now();
    const fired = CALLS[kind].filter(c => now >= target - c.min * 60000).map(c => c.min);
    timecodeState.countdown = { kind, target, fired };
}

function checkCalls() {
    const cd = timecodeState.countdown;
    if (!cd) return;
    const now = Date.now();
    for (const c of CALLS[cd.kind] || []) {
        if (cd.fired.includes(c.min)) continue;
        const at = cd.target - c.min * 60000;
        if (now >= at) {
            cd.fired.push(c.min);
            // Dopo un riavvio non "spara" chiamate vecchie di oltre un minuto
            if (now - at < 60000) emitCall(c.text, countdownSub(cd));
            broadcastSync();
        }
    }
}
setInterval(checkCalls, 500);

// ------------------------------------------------------------
//  RETE, QR, HTTPS
// ------------------------------------------------------------
function getLocalIps() {
    const virtual = /^(lo|docker|br-|veth|vboxnet|vmnet|utun|tun|tap|awdl|llw|bridge|zt|tailscale)/i;
    const candidates = [];
    for (const [name, ifaces] of Object.entries(os.networkInterfaces())) {
        for (const iface of ifaces || []) {
            if (iface.family !== 'IPv4' && iface.family !== 4) continue;
            if (iface.internal) continue;
            candidates.push({ name, address: iface.address, virtual: virtual.test(name) });
        }
    }
    const isPrivate = (a) => /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a);
    const best = candidates.find(c => !c.virtual && isPrivate(c.address))
        || candidates.find(c => !c.virtual)
        || candidates[0];
    return { best: best ? best.address : '127.0.0.1', all: candidates };
}

async function getHttpsCredentials(ips) {
    if (process.env.CERT_FILE && process.env.KEY_FILE) {
        config.httpsCustomCert = true;
        return { cert: fs.readFileSync(process.env.CERT_FILE), key: fs.readFileSync(process.env.KEY_FILE) };
    }
    const wanted = [...new Set(['127.0.0.1', ...ips])].sort();
    try {
        const cached = JSON.parse(fs.readFileSync(CERT_CACHE, 'utf8'));
        const valid = cached.notAfter > Date.now() + 7 * 864e5;
        if (valid && wanted.every(ip => cached.ips.includes(ip))) return { cert: cached.cert, key: cached.key };
    } catch (e) {}

    // Certificato autofirmato, rigenerato se cambia l'IP della macchina
    const selfsigned = require('selfsigned');
    const notAfter = new Date(Date.now() + 825 * 864e5);
    const host = os.hostname().replace(/\.local$/, '');
    const pems = await selfsigned.generate([{ name: 'commonName', value: 'Timecode Teatro' }], {
        keyType: 'ec',
        curve: 'P-256',
        algorithm: 'sha256',
        notAfterDate: notAfter,
        extensions: [
            { name: 'basicConstraints', cA: false },
            { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
            { name: 'extKeyUsage', serverAuth: true },
            {
                name: 'subjectAltName',
                altNames: [
                    { type: 2, value: 'localhost' },
                    ...(/^[\d.]+$/.test(host) ? [] : [{ type: 2, value: `${host}.local` }]),
                    ...wanted.map(ip => ({ type: 7, ip }))
                ]
            }
        ]
    });
    const data = { cert: pems.cert, key: pems.private, ips: wanted, notAfter: notAfter.getTime() };
    try { writeJsonAtomic(CERT_CACHE, data); } catch (e) {}
    return { cert: data.cert, key: data.key };
}

const net = getLocalIps();
const publicHost = process.env.PUBLIC_HOST || net.best;
config.clientUrl = `http://${publicHost}:${PORT}`;
config.masterUrl = `${config.clientUrl}/master.html`;
if (HTTPS_ENABLED) config.httpsUrl = `https://${publicHost}:${HTTPS_PORT}`;

async function buildQrCodes() {
    const opts = { margin: 1, width: 280 };
    try {
        config.qrCodeDataUrl = await QRCode.toDataURL(config.clientUrl, opts);
        if (config.httpsUrl) config.httpsQrCodeDataUrl = await QRCode.toDataURL(config.httpsUrl, opts);
    } catch (err) {
        console.warn('⚠️  QR non generato:', err.message);
    }
    io.to('master').emit('config', config);
}

// ------------------------------------------------------------
//  BROADCAST
// ------------------------------------------------------------
function broadcastSync() {
    io.emit('sync', { ...timecodeState, serverTime: Date.now() });
    saveState();
}

function broadcastClients() {
    io.to('master').emit('update_clients', Array.from(clients.values()));
}

function sendDeviceInfo(client) {
    io.to(client.id).emit('device_info', { name: client.name, role: client.role });
}

function sendLogToMaster(target) {
    target.emit('log_full', { log: showLog, previous: previousLogSummary(), archived: listArchivedLogs() });
}

// ------------------------------------------------------------
//  SOCKET
// ------------------------------------------------------------
io.on('connection', (socket) => {
    const clientIp = (socket.handshake.address || '').replace(/^::ffff:/, '') || '?';
    const auth = socket.handshake.auth || {};
    const deviceId = str(auth.deviceId, 64) || null;
    const nameKey = deviceId || clientIp;
    socket.data.isMaster = false;

    // Ogni socket parte come monitor; la regia si "promuove" con join
    if (auth.role !== 'master') {
        const requestedView = ROLES.includes(auth.view) ? auth.view : null;
        const role = savedRoles[nameKey] || requestedView || 'generale';
        const client = {
            id: socket.id,
            name: savedNames[nameKey] || `Monitor-${socket.id.substring(0, 4)}`,
            ip: clientIp,
            deviceId,
            role
        };
        clients.set(socket.id, client);
        socket.join('monitor');
        socket.join(`role:${role}`);
        sendDeviceInfo(client);
        broadcastClients();
    }

    socket.emit('sync', { ...timecodeState, serverTime: Date.now() });

    // --- SINCRONIZZAZIONE OROLOGIO (stile NTP) ---
    socket.on('time_sync', (clientT0, ack) => {
        if (typeof ack === 'function') ack(Date.now());
    });

    // --- AUTENTICAZIONE REGIA ---
    socket.on('join', (payload, ack) => {
        const role = typeof payload === 'string' ? payload : payload && payload.role;
        const pin = payload && typeof payload === 'object' ? str(payload.pin, 64) : '';
        const reply = typeof ack === 'function' ? ack : () => {};
        if (role !== 'master') return reply({ ok: false, error: 'ruolo non valido' });
        if (MASTER_PIN && pin !== MASTER_PIN) return reply({ ok: false, error: 'PIN errato' });

        socket.data.isMaster = true;
        socket.leave('monitor');
        for (const r of ROLES) socket.leave(`role:${r}`);
        socket.join('master');
        if (clients.delete(socket.id)) broadcastClients();
        socket.emit('sync', { ...timecodeState, serverTime: Date.now() });
        socket.emit('config', config);
        socket.emit('update_clients', Array.from(clients.values()));
        sendLogToMaster(socket);
        reply({ ok: true });
    });

    // Solo la regia autenticata può pilotare lo show
    const masterOnly = (handler) => (...args) => {
        if (!socket.data.isMaster) return;
        try { handler(...args); }
        catch (e) { console.warn('⚠️  Errore evento:', e.message); }
    };

    // --- TIMECODE CONTROL ---
    socket.on('start', masterOnly(() => {
        if (timecodeState.isRunning) return;
        timecodeState.isRunning = true;
        timecodeState.startTime = Date.now();
        // Lo spettacolo (o la ripresa) è partito: il countdown non serve più
        const cd = timecodeState.countdown;
        if (cd && Date.now() > cd.target - 10 * 60000) timecodeState.countdown = null;
        logEvent('start', 'Timecode avviato');
        if (!hasSceneInLog()) logScene(timecodeState.currentSceneIndex);
        broadcastSync();
    }));

    socket.on('stop', masterOnly(() => {
        if (!timecodeState.isRunning) return;
        timecodeState.accumulatedTime += Date.now() - timecodeState.startTime;
        timecodeState.isRunning = false;
        logEvent('stop', 'Timecode fermato');
        broadcastSync();
    }));

    socket.on('reset', masterOnly(() => {
        const before = elapsedMs();
        timecodeState.isRunning = false;
        timecodeState.accumulatedTime = 0;
        timecodeState.startTime = 0;
        logEvent('reset', 'Timecode azzerato', { tcBefore: before });
        broadcastSync();
    }));

    // Imposta un timecode preciso (in millisecondi), mantenendo lo stato run/stop
    socket.on('set_time', masterOnly((ms) => {
        const n = Number(ms);
        if (!Number.isFinite(n) || n < 0 || n > 864e5) return;
        const before = elapsedMs();
        timecodeState.accumulatedTime = n;
        timecodeState.startTime = Date.now();
        logEvent('goto', `Timecode impostato a ${LogUtils.formatTcMs(n, timecodeState.fps)}`, { tcBefore: before });
        broadcastSync();
    }));

    socket.on('update_fps', masterOnly((newFps) => {
        const fps = parseInt(newFps, 10);
        if (!VALID_FPS.includes(fps) || fps === timecodeState.fps) return;
        timecodeState.fps = fps;
        logEvent('fps', `FPS impostato a ${fps}`);
        broadcastSync();
    }));

    // --- GESTIONE SCALETTA CSV E RUOTA SCENE ---
    socket.on('upload_setlist', masterOnly((setlistData) => {
        timecodeState.setlist = sanitizeSetlist(setlistData);
        timecodeState.currentSceneIndex = 0;
        logEvent('setlist', `Scaletta caricata (${timecodeState.setlist.length} scene)`);
        broadcastSync();
    }));

    socket.on('change_scene', masterOnly((index) => {
        const n = Number(index);
        if (Number.isInteger(n) && n >= 0 && n < timecodeState.setlist.length && n !== timecodeState.currentSceneIndex) {
            timecodeState.currentSceneIndex = n;
            logScene(n);
            broadcastSync();
        }
    }));

    // --- CIAK & PING ---
    socket.on('trigger_clapperboard', masterOnly(() => {
        io.emit('ciak', { at: Date.now(), tcMs: elapsedMs() });
        logEvent('ciak', 'Ciak');
    }));

    socket.on('ping_client', masterOnly((clientId) => {
        if (typeof clientId === 'string' && clients.has(clientId)) {
            io.to(clientId).emit('ping_flash');
        }
    }));

    // targetId: 'all' | 'role:<ruolo>' | id di un singolo monitor
    socket.on('send_message', masterOnly((data) => {
        if (!data || typeof data !== 'object') return;
        const message = str(data.message, 300);
        if (!message) return;
        const target = data.targetId;
        if (target === 'all') {
            io.to('monitor').emit('show_message', message);
            logEvent('message', `A tutti: ${message}`);
        } else if (typeof target === 'string' && target.startsWith('role:') && ROLES.includes(target.slice(5))) {
            io.to(target).emit('show_message', message);
            logEvent('message', `A ${target.slice(5)}: ${message}`);
        } else if (typeof target === 'string' && clients.has(target)) {
            io.to(target).emit('show_message', message);
            logEvent('message', `A ${clients.get(target).name}: ${message}`);
        }
    }));

    socket.on('rename_client', masterOnly((data) => {
        if (!data || typeof data !== 'object') return;
        const client = clients.get(data.id);
        const newName = str(data.newName, 40);
        if (!client || !newName) return;
        client.name = newName;
        savedNames[client.deviceId || client.ip] = newName;
        sendDeviceInfo(client);
        broadcastClients();
        saveState();
    }));

    socket.on('set_role', masterOnly((data) => {
        if (!data || typeof data !== 'object') return;
        const client = clients.get(data.id);
        if (!client || !ROLES.includes(data.role)) return;
        const target = io.sockets.sockets.get(client.id);
        if (target) {
            target.leave(`role:${client.role}`);
            target.join(`role:${data.role}`);
        }
        client.role = data.role;
        savedRoles[client.deviceId || client.ip] = data.role;
        sendDeviceInfo(client);
        broadcastClients();
        saveState();
    }));

    // --- CHIAMATE ---
    socket.on('set_countdown', masterOnly((data) => {
        if (!data || typeof data !== 'object') return;
        if (data.kind === 'show') {
            const m = /^(\d{1,2}):(\d{2})$/.exec(str(data.time, 5));
            if (!m || +m[1] > 23 || +m[2] > 59) return;
            const t = new Date();
            t.setHours(+m[1], +m[2], 0, 0);
            let target = t.getTime();
            if (target < Date.now() - 6 * 3600e3) target += 864e5; // orario di domani
            setCountdown('show', target);
            logEvent('countdown', `Inizio spettacolo previsto alle ${hhmm(target)}`);
        } else if (data.kind === 'interval') {
            const minutes = Math.round(Number(data.minutes));
            if (!Number.isFinite(minutes) || minutes < 1 || minutes > 120) return;
            const target = Date.now() + minutes * 60000;
            setCountdown('interval', target);
            emitCall(`Intervallo: ${minutes} minuti`, `Ripresa alle ${hhmm(target)}`);
        } else return;
        broadcastSync();
    }));

    socket.on('cancel_countdown', masterOnly(() => {
        if (!timecodeState.countdown) return;
        timecodeState.countdown = null;
        logEvent('countdown', 'Countdown annullato');
        broadcastSync();
    }));

    socket.on('send_call', masterOnly((text) => {
        const t = str(text, 80);
        if (!t) return;
        const cd = timecodeState.countdown;
        emitCall(t, cd ? countdownSub(cd) : '');
    }));

    // --- REGISTRO SERATA ---
    socket.on('log_note', masterOnly((text) => {
        const t = str(text, 300);
        if (t) logEvent('note', t);
    }));

    socket.on('new_replica', masterOnly(() => {
        const file = archiveCurrentLog();
        showLog = newLog();
        logEvent('replica', 'Nuova replica');
        saveState();
        for (const id of io.sockets.adapter.rooms.get('master') || []) {
            const sock = io.sockets.sockets.get(id);
            if (sock) sendLogToMaster(sock);
        }
        if (file) console.log(`🗂️  Registro archiviato: ${file}`);
    }));

    socket.on('disconnect', () => {
        if (clients.delete(socket.id)) broadcastClients();
    });
});

// ------------------------------------------------------------
//  AVVIO
// ------------------------------------------------------------
function onListenError(port) {
    return (err) => {
        if (err.code === 'EADDRINUSE') {
            console.error(`❌ La porta ${port} è già in uso. Chiudi l'altra istanza o cambia porta (PORT / HTTPS_PORT).`);
        } else {
            console.error('❌ Errore server:', err);
        }
        process.exit(1);
    };
}

async function main() {
    loadState();

    const httpServer = http.createServer(app);
    httpServer.on('error', onListenError(PORT));
    io.attach(httpServer);
    await new Promise(r => httpServer.listen(PORT, '0.0.0.0', r));

    let httpsOk = false;
    if (HTTPS_ENABLED) {
        try {
            const ips = net.all.map(c => c.address).concat(publicHost).filter(a => /^\d+\.\d+\.\d+\.\d+$/.test(a));
            const creds = await getHttpsCredentials(ips);
            const httpsServer = https.createServer(creds, app);
            httpsServer.on('error', onListenError(HTTPS_PORT));
            io.attach(httpsServer);
            await new Promise(r => httpsServer.listen(HTTPS_PORT, '0.0.0.0', r));
            httpsOk = true;
        } catch (e) {
            console.warn('⚠️  HTTPS non avviato:', e.message);
            config.httpsUrl = '';
        }
    } else {
        config.httpsUrl = '';
    }

    await buildQrCodes();

    console.log('\n==================================================');
    console.log('🎬 SERVER TIMECODE TEATRALE ATTIVO');
    console.log(`📡 Monitor (HTTP)      : ${config.clientUrl}`);
    if (httpsOk) {
        console.log(`🔒 Monitor (HTTPS)     : ${config.httpsUrl}   ← schermo sempre acceso`);
        if (!config.httpsCustomCert) console.log('   (certificato autofirmato: al primo accesso accetta l\'avviso del browser)');
    }
    console.log(`🎛️  Regia               : http://localhost:${PORT}/master.html`);
    console.log(`🔐 PIN regia           : ${MASTER_PIN ? 'attivo' : 'disattivato (imposta MASTER_PIN per attivarlo)'}`);
    if (net.all.length > 1 && !process.env.PUBLIC_HOST) {
        console.log('ℹ️  Altre interfacce: ' + net.all.map(c => `${c.name}=${c.address}`).join(', '));
        console.log('   (se il QR punta all\'IP sbagliato avvia con PUBLIC_HOST=<ip>)');
    }
    console.log('==================================================\n');
}

main();

// Salva lo stato anche alla chiusura
function shutdown() {
    clearTimeout(saveTimer);
    writeStateNow();
    process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
