TrainIQ — Íconos de marca
=========================

Contenido:
  favicon.ico              -> favicon multi-tamaño (16/32/48) para la raíz del sitio
  favicon.svg              -> favicon escalable (navegadores modernos)
  site.webmanifest         -> manifest PWA (nombre, colores, íconos)
  icons/apple-touch-icon.png  (180x180)  -> iOS "Agregar a inicio"
  icons/icon-192.png       (192x192)  -> PWA / Android
  icons/icon-512.png       (512x512)  -> PWA / Android (splash)
  icons/maskable-512.png   (512x512)  -> Android adaptable (con zona segura)
  icons/favicon-16/32/48.png          -> PNG sueltos por si los necesitas

CÓMO INSTALAR
-------------
1. Sube favicon.ico, favicon.svg y site.webmanifest a la RAÍZ de tu proyecto
   (misma carpeta que index.html). Sube la carpeta icons/ tal cual.

2. Pega esto dentro del <head> de tu index.html (ya viene incluido en la
   versión restilizada que te pasé):

   <link rel="icon" href="/favicon.ico" sizes="any"/>
   <link rel="icon" href="/favicon.svg" type="image/svg+xml"/>
   <link rel="apple-touch-icon" href="/icons/apple-touch-icon.png"/>
   <link rel="manifest" href="/site.webmanifest"/>
   <meta name="theme-color" content="#0B0C0E"/>

Nota: si tu app NO está en la raíz del dominio, cambia las rutas "/..." por
rutas relativas ("favicon.ico", "icons/...").

Colores de marca: negro #0B0C0E · verde volt #B8FF2E
