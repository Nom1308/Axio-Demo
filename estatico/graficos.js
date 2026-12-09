// Modo ligero: para equipos que dibujan la página sin aceleración gráfica (muy común en
// computadores de oficina, máquinas virtuales y escritorio remoto). Ahí el desenfoque del
// vidrio y el fondo en movimiento se calculan con el procesador y la página va a saltos.
// En ese caso se pone html.ligero (ver «MODO LIGERO» en estilos.css): el fondo queda quieto
// y el vidrio pasa a un tinte más denso, sin desenfoque en vivo. Se ve casi igual.
//
// Se carga en <head>, antes de pintar nada. Dos señales:
//   1. WebGL dice que no hay aceleración (o no arranca sin «gran penalización»).
//   2. Por si acaso, ya cargada la página se cuentan los cuadros de un segundo: si van
//      por debajo de ~24 por segundo, también se pasa a ligero.
// Lo decidido dura la sesión de la pestaña. ?graficos=normal o ?graficos=ligero lo fuerzan.
(function () {
  "use strict";
  const raiz = document.documentElement;
  const CLAVE = "axio.graficos";
  const guardar = (v) => { try { window.sessionStorage.setItem(CLAVE, v); } catch (_) { /* sin almacenamiento */ } };
  const leer = () => { try { return window.sessionStorage.getItem(CLAVE); } catch (_) { return null; } };

  const pedido = (/[?&]graficos=(normal|ligero)\b/.exec(location.search) || [])[1];
  if (pedido) guardar(pedido + "-fijo");
  const decidido = leer();
  if (decidido && decidido.startsWith("ligero")) { raiz.classList.add("ligero"); return; }
  if (decidido === "normal-fijo") return;

  function sinAceleracion() {
    try {
      const lienzo = document.createElement("canvas");
      const gl = lienzo.getContext("webgl", { failIfMajorPerformanceCaveat: true })
        || lienzo.getContext("experimental-webgl", { failIfMajorPerformanceCaveat: true });
      if (!gl) return true;
      const info = gl.getExtension("WEBGL_debug_renderer_info");
      const nombre = info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL) || "") : "";
      const soltar = gl.getExtension("WEBGL_lose_context");
      if (soltar) soltar.loseContext();
      return /swiftshader|software|basic render|llvmpipe|softpipe|\bwarp\b/i.test(nombre);
    } catch (_) {
      return false;
    }
  }

  function pasarALigero() {
    raiz.classList.add("ligero");
    guardar("ligero");
  }

  if (sinAceleracion()) { pasarALigero(); return; }

  // Segunda señal: los cuadros reales, con la página ya quieta.
  function contarCuadros() {
    if (document.hidden || raiz.classList.contains("ligero")) return;
    let cuadros = 0;
    const inicio = performance.now();
    const paso = (ahora) => {
      cuadros++;
      if (ahora - inicio < 1000) { requestAnimationFrame(paso); return; }
      const porSegundo = cuadros * 1000 / (ahora - inicio);
      if (porSegundo < 24 && !document.hidden) pasarALigero();
    };
    requestAnimationFrame(paso);
  }
  const despues = () => setTimeout(contarCuadros, 2500);
  if (document.readyState === "complete") despues();
  else window.addEventListener("load", despues, { once: true });
})();
