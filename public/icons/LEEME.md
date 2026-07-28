# Iconos de Threshold

La marca es **el medidor**: un arco de disponibilidad con su punto de pivote.
Volt `#B8FF2E` sobre tinta `#0B0C0E`, pista al 20 % de blanco.

## Etiquetas en el `<head>`

```html
<link rel="icon" href="/favicon.svg" type="image/svg+xml"/>
<link rel="icon" href="/icons/icon-32.png" sizes="32x32"/>
<link rel="apple-touch-icon" href="/icons/apple-touch-icon.png"/>
<link rel="manifest" href="/site.webmanifest"/>
<meta name="theme-color" content="#0B0C0E"/>
<meta name="apple-mobile-web-app-title" content="Threshold"/>
```

## Qué es cada archivo

| Archivo | Para qué |
|---|---|
| `favicon.svg` | Favicon vectorial, el que usan los navegadores modernos |
| `favicon.ico` | Respaldo con 16/32/48 dentro. Navegadores viejos, agregadores RSS, algunos lectores de marcadores. Va al final del `<head>` y sin `sizes="any"`, o gana sobre el SVG |
| `icon-16/32/48/64` | Favicons PNG de respaldo (esquinas menos redondeadas para que se lean) |
| `icon-96 … icon-512` | PWA, atajos de escritorio, pestañas |
| `icon-192/512-maskable` | Android adaptativo. Contenido dentro del 72 % central, fondo a sangre |
| `apple-touch-icon.png` (180) | Pantalla de inicio de iOS. Sin esquinas propias: iOS aplica su máscara |
| `apple-touch-icon-152/167` | iPad y iPad Pro |
| `appstore-1024.png` | Ficha de App Store. Cuadrado, sin transparencia |
| `playstore-512.png` | Ficha de Google Play |
| `marca.svg` | Vector con fondo, para material impreso |
| `marca-sin-fondo.svg` | Vector transparente, volt. Sobre fondos oscuros |
| `marca-mono-negro/blanco.svg` | Una sola tinta, para bordados, sellos o fondos con foto |
| `lockup-oscuro.svg` | Marca + palabra sobre tinta. El uso principal en web y redes |
| `lockup-claro.svg` | Marca + palabra sobre papel, para documentos |

## Reglas de uso

**No rellenes el arco completo.** El hueco *es* el dato: comunica que queda
disponibilidad por usar. Un arco lleno deja de ser un medidor.

**Aire mínimo:** la mitad del ancho del arco (5 unidades del lienzo de 72) a
cada lado. En el lockup, la palabra nunca se acerca más que eso.

**Tamaño mínimo:** 20 px en pantalla, 8 mm impreso. Por debajo el punto de
pivote se cierra y el arco pierde lectura.

**Sobre fotografía** usa `marca-mono-blanco.svg` con un velo oscuro debajo, o
el lockup con su cuadro de tinta. Nunca el volt directamente sobre una foto
clara: el contraste se cae.

**No** rotes el arco, no lo inclines, no le añadas sombras ni degradados, y no
sustituyas el volt por otro color de la paleta de zonas — esos colores tienen
significado propio en el producto.

## El lockup en la app es dinámico

En la interfaz el arco se llena según tu disponibilidad real y cambia de color
con ella (verde, volt, ámbar, naranja, gris). Los iconos estáticos de esta
carpeta van fijos al 72 % en volt: es el estado "buen día para calidad", el más
representativo de la marca.
