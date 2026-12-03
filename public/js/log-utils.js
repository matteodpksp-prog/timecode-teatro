// ============================================================
//  Utility del registro serata: condivise tra server (Node) e regia (browser)
// ============================================================
(function (root, factory) {
    const api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.LogUtils = api;
})(typeof self !== 'undefined' ? self : this, function () {

    // Calcola la durata di ogni scena dal registro, usando il TIMECODE
    // (non l'orologio): così l'intervallo e le pause a timecode fermo non
    // gonfiano la durata dell'ultima scena del primo atto.
    // liveTcMs: timecode attuale, per la scena ancora in corso (opzionale).
    function computeSceneDurations(entries, liveTcMs) {
        const rows = [];
        let cur = null;
        let lastTc = 0;

        for (const e of entries || []) {
            if (typeof e.tc !== 'number') continue;

            if (e.type === 'reset' || e.type === 'goto') {
                // Salto di timecode: chiude il segmento prima del salto
                if (cur) {
                    cur.durationMs += Math.max(0, (e.tcBefore ?? e.tc) - cur.segStart);
                    cur.segStart = e.tc;
                }
            } else if (e.type === 'scene') {
                if (cur) cur.durationMs += Math.max(0, e.tc - cur.segStart);
                cur = {
                    index: e.index,
                    name: e.name || '',
                    label: e.label || '',
                    startT: e.t,
                    startTc: e.tc,
                    segStart: e.tc,
                    durationMs: 0,
                    ongoing: false
                };
                rows.push(cur);
            }
            lastTc = e.tc;
        }

        if (cur) {
            const end = typeof liveTcMs === 'number' ? liveTcMs : lastTc;
            cur.durationMs += Math.max(0, end - cur.segStart);
            cur.ongoing = typeof liveTcMs === 'number';
        }
        rows.forEach(r => { delete r.segStart; });
        return rows;
    }

    // Somma le durate per indice di scena (se una scena viene ripresa più volte)
    function totalsByScene(rows) {
        const map = new Map();
        for (const r of rows) {
            const t = map.get(r.index) || { index: r.index, name: r.name, label: r.label, durationMs: 0, ongoing: false };
            t.durationMs += r.durationMs;
            t.ongoing = t.ongoing || r.ongoing;
            map.set(r.index, t);
        }
        return [...map.values()].sort((a, b) => a.index - b.index);
    }

    function formatDuration(ms) {
        let s = Math.round(Math.abs(ms) / 1000);
        const neg = ms < 0 && s > 0; // niente "-00:00"
        const h = Math.floor(s / 3600); s -= h * 3600;
        const m = Math.floor(s / 60); s -= m * 60;
        const p = n => String(n).padStart(2, '0');
        return (neg ? '-' : '') + (h ? `${h}:${p(m)}:${p(s)}` : `${p(m)}:${p(s)}`);
    }

    function formatTcMs(ms, fps) {
        fps = fps || 25;
        const total = Math.floor((ms * fps) / 1000 + 1e-6);
        const ff = total % fps, ts = Math.floor(total / fps);
        const p = n => String(n).padStart(2, '0');
        return `${p(Math.floor(ts / 3600))}:${p(Math.floor(ts / 60) % 60)}:${p(ts % 60)}:${p(ff)}`;
    }

    return { computeSceneDurations, totalsByScene, formatDuration, formatTcMs };
});
