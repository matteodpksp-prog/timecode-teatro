// ============================================================
//  Funzioni condivise tra Monitor (index.html) e Regia (master.html)
// ============================================================
window.TC = (function () {
    // ---------- Sincronizzazione orologio con il server (stile NTP) ----------
    // Ogni dispositivo ha un orologio diverso: senza questa correzione
    // telefoni e tablet mostrerebbero timecode sfasati anche di secondi.
    let offset = 0;          // serverTime - localTime (ms)
    let lastRtt = null;
    let synced = false;

    function serverNow() { return Date.now() + offset; }

    function syncClock(socket, samples = 6) {
        const results = [];
        let n = 0;
        const one = () => {
            const t0 = Date.now();
            socket.timeout(2000).emit('time_sync', t0, (err, serverT) => {
                const t1 = Date.now();
                if (!err && typeof serverT === 'number') {
                    const rtt = t1 - t0;
                    results.push({ rtt, off: serverT + rtt / 2 - t1 });
                }
                if (++n < samples) setTimeout(one, 60);
                else apply();
            });
        };
        const apply = () => {
            if (!results.length) return;
            // Usa i campioni con latenza minore (più affidabili)
            results.sort((a, b) => a.rtt - b.rtt);
            const best = results.slice(0, 3);
            const measured = best.reduce((s, r) => s + r.off, 0) / best.length;
            offset = synced ? offset * 0.5 + measured * 0.5 : measured;
            lastRtt = results[0].rtt;
            synced = true;
        };
        one();
    }

    function startAutoSync(socket, intervalMs = 15000) {
        socket.on('connect', () => syncClock(socket));
        if (socket.connected) syncClock(socket);
        setInterval(() => { if (socket.connected) syncClock(socket, 4); }, intervalMs);
    }

    // ---------- Timecode ----------
    function elapsedMs(state) {
        let ms = state.accumulatedTime || 0;
        if (state.isRunning) ms += serverNow() - state.startTime;
        return Math.max(0, ms);
    }

    function pad(n) { return String(n).padStart(2, '0'); }

    function msToParts(ms, fps) {
        const totalFrames = Math.floor((ms * fps) / 1000 + 1e-6);
        const ff = totalFrames % fps;
        const totalSeconds = Math.floor(totalFrames / fps);
        return {
            hh: Math.floor(totalSeconds / 3600),
            mm: Math.floor(totalSeconds / 60) % 60,
            ss: totalSeconds % 60,
            ff,
            totalFrames
        };
    }

    function formatTc(ms, fps) {
        const p = msToParts(ms, fps);
        return `${pad(p.hh)}:${pad(p.mm)}:${pad(p.ss)}:${pad(p.ff)}`;
    }

    // Ora del giorno sincronizzata col server (uguale su tutti i dispositivi)
    function formatTod(fps) {
        const now = new Date(serverNow());
        const ff = Math.floor((now.getMilliseconds() * fps) / 1000);
        return `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}:${pad(ff)}`;
    }

    // "HH:MM:SS:FF" (o "MM:SS", "SS") -> millisecondi
    function parseTc(text, fps) {
        const parts = String(text).trim().split(/[:;.,]/).map(p => p.trim());
        if (!parts.length || parts.some(p => !/^\d+$/.test(p))) return null;
        const nums = parts.map(Number);
        while (nums.length < 4) nums.unshift(0);
        if (nums.length > 4) return null;
        const [hh, mm, ss, ff] = nums;
        if (mm > 59 || ss > 59 || ff >= fps) return null;
        return ((hh * 3600 + mm * 60 + ss) * 1000) + Math.round((ff * 1000) / fps);
    }

    // ---------- Utility ----------
    function escapeHtml(s) {
        return String(s ?? '').replace(/[&<>"']/g, c => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
        }[c]));
    }

    // ID persistente del dispositivo: il nome assegnato dalla regia resta
    // legato al dispositivo anche se cambia IP o più device condividono lo stesso IP.
    function getDeviceId() {
        try {
            let id = localStorage.getItem('tc_device_id');
            if (!id) {
                id = (crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2) + Date.now().toString(36));
                localStorage.setItem('tc_device_id', id);
            }
            return id;
        } catch (e) { return null; }
    }

    return {
        serverNow, syncClock, startAutoSync,
        elapsedMs, msToParts, formatTc, formatTod, parseTc,
        escapeHtml, getDeviceId, pad,
        get rtt() { return lastRtt; },
        get offset() { return offset; },
        get synced() { return synced; }
    };
})();
