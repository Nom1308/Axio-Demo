/* Axio demo: service worker. Guarda SOLO el código, para que la página abra al instante
 * desde la segunda visita y aguante una conexión mala:
 *
 *   - Lo que lleva versión (?v=... : estilos, scripts, el código de Python de py/ y motor/,
 *     que pide python.js con la misma versión) y Pyodide en jsDelivr (versión fija en la
 *     dirección) y las ruedas de estatico/ruedas: se sirven del caché y solo se bajan una vez.
 *     Al publicar una versión nueva cambian las direcciones y la copia vieja se borra.
 *   - La página (index.html): siempre de la red; el caché solo si no hay conexión.
 *   - Todo lo demás (Google: inicio de sesión, hojas, Drive; los datos de las personas)
 *     ni se toca: va directo a la red y NUNCA se guarda aquí.
 */
"use strict";

const CACHE = "axio-codigo-v1";
const PYODIDE = "https://cdn.jsdelivr.net/pyodide/";

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (ev) => {
  ev.waitUntil((async () => {
    for (const nombre of await caches.keys()) if (nombre.startsWith("axio-") && nombre !== CACHE) await caches.delete(nombre);
    await self.clients.claim();
  })());
});

function esCodigo(url) {
  if (url.href.startsWith(PYODIDE)) return true;
  if (url.origin !== self.location.origin) return false;
  // Los videos de la guía no: el navegador los pide por pedazos (Range) y el caché responde
  // con el archivo entero, lo que hace que se corten al repetirse. Los guarda su propio caché.
  if (url.pathname.endsWith(".mp4")) return false;
  if (url.pathname.includes("/estatico/ruedas/") && url.pathname.endsWith(".whl")) return true;
  return url.searchParams.has("v") && /\/(estatico|py|motor)\//.test(url.pathname);
}

// Del caché; si no está, de la red (y se guarda, borrando otras versiones del mismo archivo).
async function primeroCache(peticion, url) {
  const cache = await caches.open(CACHE);
  const guardada = await cache.match(peticion, { ignoreVary: true });
  if (guardada) return guardada;
  const resp = await fetch(peticion);
  if (resp.ok && (resp.type === "basic" || resp.type === "cors")) {
    const copia = resp.clone();
    (async () => {
      await cache.put(peticion, copia);
      if (url.origin === self.location.origin) {
        for (const vieja of await cache.keys()) {
          const v = new URL(vieja.url);
          if (v.pathname === url.pathname && v.search !== url.search) await cache.delete(vieja);
        }
      }
    })().catch(() => {});
  }
  return resp;
}

// De la red; sin conexión, la última copia.
async function primeroRed(peticion) {
  const cache = await caches.open(CACHE);
  try {
    const resp = await fetch(peticion);
    if (resp.ok && resp.type === "basic") cache.put(peticion, resp.clone()).catch(() => {});
    return resp;
  } catch (e) {
    const guardada = await cache.match(peticion, { ignoreSearch: true });
    if (guardada) return guardada;
    throw e;
  }
}

self.addEventListener("fetch", (ev) => {
  const peticion = ev.request;
  if (peticion.method !== "GET") return;
  const url = new URL(peticion.url);
  if (peticion.mode === "navigate" && url.origin === self.location.origin) { ev.respondWith(primeroRed(peticion)); return; }
  if (esCodigo(url)) ev.respondWith(primeroCache(peticion, url));
});
