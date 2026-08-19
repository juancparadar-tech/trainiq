/* Service worker de Threshold.
 *
 * Hace tres cosas:
 *   1. Recibe las notificaciones push cuando la app está cerrada.
 *   2. Abre la app (o la trae al frente) cuando el usuario toca la notificación.
 *   3. Cachea el "app shell" (HTML, manifest, iconos, fuentes) para que la PWA
 *      instalada abra algo en vez de una pantalla en blanco sin señal.
 *
 * SIEMPRE RED PRIMERO, NUNCA CACHÉ PRIMERO. Ya nos pasó una vez (ver el bug de
 * Cache-Control en firebase.json): una versión vieja servida desde caché es
 * un dolor de cabeza enorme de depurar, sobre todo en iOS. Por eso el caché
 * de este service worker SOLO se usa como último recurso cuando `fetch`
 * falla por completo (sin conexión) — con red disponible, siempre se pide lo
 * último a Firebase Hosting, exactamente igual que sin este service worker.
 *
 * El nombre del caché lleva versión: al subir CACHE_VERSION, `activate` borra
 * el caché viejo entero. Nunca hace falta invalidar entradas individuales.
 */

const CACHE_VERSION = 'threshold-shell-v1';

importScripts('https://www.gstatic.com/firebasejs/10.12.2/firebase-app-compat.js');
importScripts('https://www.gstatic.com/firebasejs/10.12.2/firebase-messaging-compat.js');

firebase.initializeApp({
  apiKey: "AIzaSyAK5UHM8Jo2s-galOMZQ5HUF_5_qLUVbIM",
  authDomain: "runthreshold.web.app",
  projectId: "runthreshold",
  storageBucket: "runthreshold.firebasestorage.app",
  messagingSenderId: "276744063508",
  appId: "1:276744063508:web:f8dc9694510810de673501"
});

const messaging = firebase.messaging();

// Mensajes recibidos con la app cerrada o en segundo plano.
messaging.onBackgroundMessage(function(payload){
  const d = payload.data || {};
  self.registration.showNotification(d.titulo || 'Threshold', {
    body: d.cuerpo || '',
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-96.png',
    tag: d.tag || 'threshold',
    renotify: false,
    data: { url: d.url || '/' }
  });
});

self.addEventListener('notificationclick', function(e){
  e.notification.close();
  const destino = (e.notification.data && e.notification.data.url) || '/';
  e.waitUntil(
    clients.matchAll({ type:'window', includeUncontrolled:true }).then(function(lista){
      // Si la app ya está abierta, la traemos al frente en vez de abrir otra.
      for(const c of lista){
        if('focus' in c) return c.focus();
      }
      return clients.openWindow(destino);
    })
  );
});

self.addEventListener('install', function(e){
  self.skipWaiting();
  // No precacheamos nada a la fuerza: el shell se guarda solo la primera vez
  // que se pide con red disponible (ver 'fetch'). Así nunca hay un install
  // que falle por un asset que cambió de nombre.
});

self.addEventListener('activate', function(e){
  e.waitUntil(
    caches.keys()
      .then(function(keys){
        return Promise.all(
          keys
            .filter(function(k){ return k.startsWith('threshold-shell-') && k !== CACHE_VERSION; })
            .map(function(k){ return caches.delete(k); })
        );
      })
      .then(function(){ return clients.claim(); })
  );
});

// No interceptar NUNCA llamadas a Firebase (Auth/Firestore/Functions),
// Strava o Intervals.icu: esas siempre van en vivo. Interceptarlas con el
// service worker es lo que rompería el login o dejaría ver datos viejos.
const HOSTS_SIN_CACHE = /(^|\.)googleapis\.com$|(^|\.)firebaseio\.com$|(^|\.)cloudfunctions\.net$|(^|\.)run\.app$|(^|\.)strava\.com$|(^|\.)intervals\.icu$/;

self.addEventListener('fetch', function(event){
  const req = event.request;
  if(req.method !== 'GET') return;

  let url;
  try{ url = new URL(req.url); }catch(e){ return; }
  if(HOSTS_SIN_CACHE.test(url.hostname)) return;

  // Navegación (abrir la app / recargar): red primero. Si responde, se
  // guarda como el shell más reciente. Si falla (sin señal), se sirve el
  // último HTML que sí cargó con red.
  if(req.mode === 'navigate'){
    event.respondWith(
      fetch(req)
        .then(function(res){
          const copia = res.clone();
          caches.open(CACHE_VERSION).then(function(cache){ cache.put('/index.html', copia); });
          return res;
        })
        .catch(function(){ return caches.match('/index.html'); })
    );
    return;
  }

  // Solo mismo origen o Google Fonts: iconos, manifest, tipografías. Red
  // primero también, con el caché como respaldo offline.
  const esFuenteGoogle = /fonts\.(googleapis|gstatic)\.com$/.test(url.hostname);
  if(url.origin !== self.location.origin && !esFuenteGoogle) return;

  event.respondWith(
    fetch(req)
      .then(function(res){
        if(res && res.ok){
          const copia = res.clone();
          caches.open(CACHE_VERSION).then(function(cache){ cache.put(req, copia); });
        }
        return res;
      })
      .catch(function(){ return caches.match(req); })
  );
});
