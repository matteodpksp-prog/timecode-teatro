// Service worker: rende monitor e regia installabili come app e ne conserva
// una copia, così la pagina si apre anche se il server si riavvia durante lo show.
// Strategia "prima la rete": quando il server risponde si usa sempre la versione aggiornata.
const CACHE = 'timecode-teatro-v1';
const SHELL = [
    '/', '/index.html', '/master.html',
    '/js/tc-common.js', '/js/log-utils.js',
    '/socket.io/socket.io.js',
    '/icons/icon.svg', '/icons/icon-192.png', '/icons/icon-512.png',
    '/manifest-monitor.webmanifest', '/manifest-master.webmanifest',
    '/vendor/fontsource/inter/400.css', '/vendor/fontsource/inter/500.css',
    '/vendor/fontsource/inter/600.css', '/vendor/fontsource/inter/700.css',
    '/vendor/fontsource/inter/800.css',
    '/vendor/fontsource/roboto-mono/500.css', '/vendor/fontsource/roboto-mono/700.css',
    '/vendor/fontsource/jetbrains-mono/500.css', '/vendor/fontsource/jetbrains-mono/700.css'
];

self.addEventListener('install', (event) => {
    event.waitUntil(
        caches.open(CACHE)
            .then(cache => Promise.allSettled(SHELL.map(url => cache.add(url))))
            .then(() => self.skipWaiting())
    );
});

self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys()
            .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
            .then(() => self.clients.claim())
    );
});

self.addEventListener('fetch', (event) => {
    const req = event.request;
    const url = new URL(req.url);
    if (req.method !== 'GET' || url.origin !== self.location.origin) return;
    // Connessione in tempo reale e API: mai dalla cache
    if (url.pathname.startsWith('/api/') || (url.pathname.startsWith('/socket.io/') && url.search)) return;

    event.respondWith(
        fetch(req)
            .then(res => {
                if (res.ok) {
                    const copy = res.clone();
                    caches.open(CACHE).then(c => c.put(req, copy));
                }
                return res;
            })
            .catch(() => caches.match(req, { ignoreSearch: url.pathname === '/' || url.pathname === '/index.html' }))
    );
});
