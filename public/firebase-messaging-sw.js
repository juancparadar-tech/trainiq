/* Service worker de Threshold.
 *
 * Hace dos cosas:
 *   1. Recibe las notificaciones push cuando la app está cerrada.
 *   2. Abre la app (o la trae al frente) cuando el usuario toca la notificación.
 *
 * NO cachea nada a propósito. Un caché mal invalidado deja a la gente con una
 * versión vieja de la app y es muy difícil de depurar en iOS; el contenido lo
 * sirve Firebase Hosting con sus propias cabeceras.
 */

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

self.addEventListener('install', function(){ self.skipWaiting(); });
self.addEventListener('activate', function(e){ e.waitUntil(clients.claim()); });
