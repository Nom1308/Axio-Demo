/* Axio Web: página del buscador.
 *
 * Todo lo que viene de las hojas se pinta con textContent, nunca con innerHTML: una celda
 * de la Matriz_Nube la escribe cualquiera, y con innerHTML un texto con etiquetas se
 * ejecutaría en el navegador de quien la mira.
 */
(function () {
  "use strict";

  const CSRF = document.querySelector('meta[name="csrf"]').content;
  const ES_ADMIN = document.body.dataset.admin === "1";
  const CLAVE_RECIENTES = "axio_recientes";
  const ESTADOS = {
    ingresado: "Ingresado (RWS)",
    gestion_cartera: "En gestión de Cartera",
    pendiente_recaudo: "Pendiente Recaudo",
    referencia_erronea: "Referencia no encontrada",
  };

  // ------------------------------------------------------------------ tema
  // «Sistema» sigue al equipo (claro u oscuro); «Claro» y «Oscuro» lo fijan. La elección se
  // recuerda en este navegador y se aplica antes de pintar nada.
  const CLAVE_TEMA = "axio.tema";
  function leerTema() {
    try { const t = sessionStorage.getItem(CLAVE_TEMA); return t === "claro" || t === "oscuro" ? t : "sistema"; } catch (_) { return "sistema"; }
  }
  function aplicarTema(tema) {
    const raiz = document.documentElement;
    if (tema === "claro") raiz.dataset.theme = "light";
    else if (tema === "oscuro") raiz.dataset.theme = "dark";
    else delete raiz.dataset.theme;
  }
  function elegirTema(tema) {
    try { tema === "sistema" ? sessionStorage.removeItem(CLAVE_TEMA) : sessionStorage.setItem(CLAVE_TEMA, tema); } catch (_) { /* sin almacenamiento */ }
    aplicarTema(tema);
  }
  aplicarTema(leerTema());

  const $ = (sel) => document.querySelector(sel);
  const form = $("#form-busqueda");
  const campo = $("#q");
  const btnBuscar = $("#btn-buscar");
  const estadoBusqueda = $("#estado-busqueda");
  const contenedor = $("#resultados");
  const barraResultados = $("#barra-resultados");
  const zonaAsociado = $("#asociado-zona");
  const zonaUsuario = $(".usuario");
  const filtro = $("#filtro");
  const ocultarVacias = $("#ocultar-vacias");
  const dialogo = $("#detalle");
  const cuerpoDetalle = $("#detalle-cuerpo");

  let busqueda = null;          // última respuesta de /api/buscar
  let historiaAsociado = null;  // pagos y línea de tiempo de la persona (ver pintarAsociado)
  const orden = {};             // fuente -> {col, asc}
  let sondeo = null;
  let alTerminarCarga = null;   // búsqueda a lanzar apenas se pueda buscar
  let alCompletarCarga = null;  // búsqueda hecha a medias, a repetir cuando termine todo
  // La agenda del equipo: compromisos de pago, notas por asociado y fijados de esta persona
  // (ver «agenda del equipo»). Va aquí arriba porque la usan la ficha y los recientes.
  let agenda = { cargada: false, configurada: true, compartida: true, yo: "", hoja: "", compromisos: [], notas: [], fijados: [], gestiones: [] };

  // ------------------------------------------------------------------ utilidades
  function el(etiqueta, props, ...hijos) {
    const nodo = document.createElement(etiqueta);
    if (props) {
      for (const [k, v] of Object.entries(props)) {
        if (v === undefined || v === null || v === false) continue;
        if (k === "class") nodo.className = v;
        else if (k === "text") nodo.textContent = v;
        // Por CSSOM y no con setAttribute: la política de seguridad (CSP) bloquea los
        // atributos style escritos en línea, pero no los estilos asignados desde script.
        else if (k === "style") nodo.style.cssText = v;
        else if (k.startsWith("on")) nodo.addEventListener(k.slice(2), v);
        else nodo.setAttribute(k, v === true ? "" : v);
      }
    }
    for (const h of hijos) {
      if (h === null || h === undefined || h === false) continue;
      nodo.append(h instanceof Node ? h : document.createTextNode(String(h)));
    }
    return nodo;
  }

  // Si la red se cuelga (wifi que se cae a medias, un proxy que no contesta), la consulta
  // no se queda esperando para siempre con «Buscando…»: a los 45 s (o opciones.tiempo) se
  // corta y sale el aviso de siempre con «Reintentar». En la versión de navegador no hay
  // red de por medio (responde el Python de la misma pestaña) y no se corta.
  async function api(url, opciones = {}) {
    const { tiempo, ...resto } = opciones;
    const limite = window.axioFetch ? 0 : (tiempo || 45000);
    const control = limite && !resto.signal && typeof AbortController === "function" ? new AbortController() : null;
    if (control) setTimeout(() => control.abort(), limite);
    const resp = await window.axioFetch(url, {
      credentials: "same-origin",
      ...resto,
      ...(control ? { signal: control.signal } : {}),
      headers: { "X-CSRF-Token": CSRF, ...(resto.headers || {}) },
    }).catch((e) => {
      throw control && control.signal.aborted ? new Error("Se agotó el tiempo de espera: el servidor no respondió.") : e;
    });
    if (resp.status === 401) {
      window.location.href = "/login";
      throw new Error("La sesión expiró.");
    }
    return resp;
  }

  async function apiJson(url, opciones) {
    const resp = await api(url, opciones);
    let datos = {};
    try { datos = await resp.json(); } catch (_) { /* sin cuerpo JSON */ }
    if (!resp.ok && resp.status !== 202) throw new Error(datos.error || `Error ${resp.status}`);
    return { status: resp.status, datos };
  }

  // ------------------------------------------------------------------ errores que dicen qué hacer
  // Un error técnico («HTTP Error 403», «Failed to fetch») se cuenta en palabras de la gente:
  // qué pasó y qué hacer. donde: "hoja" (una hoja de Google no se pudo leer) o nada (una
  // consulta a Axio). El texto original nunca se pierde: va en «Detalle técnico».
  function explicarError(error, donde) {
    const t = String((error && error.message) || error || "");
    const hoja = donde === "hoja";
    if (/failed to fetch|networkerror|load failed|sin conexi[oó]n|err_internet|network request failed|conexi[oó]n.*(rechaz|perdi)/i.test(t)) {
      return { titulo: "Parece que no hay conexión a internet.", consejo: "Revisa el wifi o el cable de red y vuelve a intentarlo." };
    }
    // Una hoja con 401 es falta de permiso (Google), no una sesión vencida de Axio.
    if (!hoja && /sesi[oó]n expir|vuelve a iniciar sesi[oó]n|\b401\b/i.test(t)) {
      return { titulo: "Tu sesión venció.", consejo: "Vuelve a entrar; lo que tenías en pantalla no se pierde en las hojas." };
    }
    if (/permiso|\b40[13]\b|forbidden|unauthorized|access denied|no tiene acceso|privad/i.test(t)) {
      return { titulo: hoja ? "No tengo permiso para leer esta hoja." : "Tu cuenta no tiene permiso para esto.",
        consejo: hoja ? "Pídele a quien administra la hoja que la comparta con tu cuenta, y luego refresca los datos." : "Si crees que deberías tenerlo, avísale a sistemas." };
    }
    if (/\b404\b|not found|no existe|no se encontr[oó] la hoja/i.test(t)) {
      return { titulo: hoja ? "No encontré la hoja: puede que la hayan movido o borrado." : "Eso ya no está disponible.",
        consejo: hoja ? "Avísale a quien administra la configuración de Axio para que actualice el enlace." : "Vuelve a buscar para traer los datos de ahora." };
    }
    if (/c[eé]dula|encabezado|columna/i.test(t) && hoja) {
      return { titulo: "La hoja cambió de forma y no encuentro sus columnas.", consejo: "Revisa que la fila de títulos tenga la columna de Cédula como antes." };
    }
    if (/timed? ?out|tiempo de espera|\b5\d\d\b|unavailable|bad gateway|google respondi[oó]/i.test(t)) {
      return { titulo: hoja ? "Google tardó demasiado en entregar la hoja." : "El servidor tardó en responder.",
        consejo: "Espera unos segundos y vuelve a intentarlo." };
    }
    if (/filtro|no es una fecha|no es una cifra|columna no existe/i.test(t)) {
      return { titulo: t.replace(/\.$/, "") + ".", consejo: "Revisa el filtro y prueba otra vez." };
    }
    return { titulo: hoja ? "Esta hoja no se pudo leer." : "Algo no salió bien.",
      consejo: "Vuelve a intentarlo; si se repite, avísale a sistemas con el detalle técnico." };
  }

  // El aviso completo: qué pasó, qué hacer, «Reintentar» (si se puede) y el detalle técnico
  // plegado. reintentar: función o null.
  function avisoError(error, reintentar, donde) {
    const x = explicarError(error, donde);
    const tecnico = String((error && error.message) || error || "");
    const caja = el("div", { class: "aviso aviso-error aviso-amable", role: "alert" },
      el("span", { class: "aa-icono", "aria-hidden": "true", text: "!" }),
      el("div", { class: "aa-textos" },
        el("strong", { text: x.titulo }),
        el("span", { text: x.consejo }),
        tecnico && tecnico !== x.titulo ? el("details", { class: "aa-detalle" }, el("summary", { text: "Detalle técnico" }), el("code", { text: tecnico })) : null),
      reintentar ? el("button", { class: "boton boton-chico aa-reintentar", type: "button", text: "↻ Reintentar",
        onclick: (ev) => { ev.currentTarget.disabled = true; ev.currentTarget.textContent = "Intentando…"; reintentar(); } }) : null);
    return caja;
  }

  // Una vibración corta en el celular al confirmar algo (copiar, guardar, chulear). En el
  // computador no hace nada.
  const tactil = window.matchMedia("(pointer: coarse)");
  function vibrar(patron) {
    try { if (tactil.matches && navigator.vibrate) navigator.vibrate(patron || 12); } catch (_) { /* sin vibración */ }
  }

  // Lo que cambia en pantalla, contado a los lectores de pantalla (región viva invisible).
  const anuncio = el("div", { class: "solo-lectores", role: "status", "aria-live": "polite", "aria-atomic": "true" });
  document.body.append(anuncio);
  let temporizadorAnuncio = null;
  function anunciar(texto) {
    clearTimeout(temporizadorAnuncio);
    anuncio.textContent = "";
    // Un instante vacío para que el lector lo lea aunque el texto se repita.
    temporizadorAnuncio = setTimeout(() => { anuncio.textContent = texto; }, 120);
  }

  let temporizadorToast = null;
  // opciones: { accion: "Deshacer", alTocar() } agrega un botón y deja el aviso más tiempo.
  function toast(texto, opciones) {
    const t = $("#toast");
    t.textContent = texto;
    t.classList.toggle("toast-con-accion", Boolean(opciones && opciones.accion));
    if (opciones && opciones.accion) {
      t.append(el("button", { class: "toast-accion", type: "button", text: opciones.accion,
        onclick: () => { t.hidden = true; clearTimeout(temporizadorToast); opciones.alTocar(); } }));
    }
    t.hidden = false;
    clearTimeout(temporizadorToast);
    temporizadorToast = setTimeout(() => { t.hidden = true; }, opciones && opciones.accion ? 7000 : 2200);
  }

  // navigator.clipboard solo existe con HTTPS (o en localhost). En una red interna por
  // HTTP no está, así que se cae al método viejo, que funciona en cualquier navegador.
  // boton: el que se tocó; por un instante se vuelve «✓ Copiado» (ver confirmarCopia).
  async function copiar(texto, mensaje, boton) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(texto);
      } else {
        const area = el("textarea", { readonly: true, style: "position:fixed;opacity:0" });
        area.value = texto;
        ([...document.querySelectorAll("dialog[open]")].pop() || document.body).append(area);
        area.select();
        document.execCommand("copy");
        area.remove();
      }
      toast(mensaje || "Copiado.");
      vibrar();
      if (boton) confirmarCopia(boton, /^Cédula/.test(mensaje || "") ? "Copiada" : "Copiado");
    } catch (_) {
      toast("No se pudo copiar.");
    }
  }

  // Una palomita que se dibuja (el aro y luego la marca).
  function palomita(clase) {
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("class", clase);
    svg.setAttribute("aria-hidden", "true");
    const marca = document.createElementNS(ns, "path");
    marca.setAttribute("d", "M5 12.5l4.2 4.2L19 7");
    marca.setAttribute("pathLength", "1");
    svg.append(marca);
    return svg;
  }

  // El botón de copiar responde él mismo: «✓ Copiado» un momento y vuelve a lo de antes,
  // sin cambiar de ancho. Los de solo ícono (📋) muestran solo la palomita.
  function confirmarCopia(boton, texto) {
    if (boton.classList.contains("boton-copiado")) return;
    const antes = [...boton.childNodes].filter((n) => !(n.classList && n.classList.contains("onda-boton")));
    const soloIcono = boton.textContent.trim().length <= 2;
    boton.style.minWidth = boton.offsetWidth + "px";
    boton.replaceChildren(palomita("palomita"), soloIcono ? "" : texto);
    boton.classList.add("boton-copiado");
    setTimeout(() => {
      boton.replaceChildren(...antes);
      boton.classList.remove("boton-copiado");
      boton.style.minWidth = "";
    }, 1600);
  }

  function normalizar(texto) {
    return String(texto).toUpperCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[.\-,/\s_$#()]/g, "");
  }

  function haceCuanto(iso) {
    if (!iso) return "";
    const momento = new Date(iso.replace(" ", "T"));
    const min = Math.round((Date.now() - momento.getTime()) / 60000);
    if (min < 1) return "hace un momento";
    if (min < 60) return `hace ${min} min`;
    const h = Math.round(min / 60);
    if (h < 24) return `hace ${h} h`;
    const d = Math.round(h / 24);
    return `hace ${d} día${d === 1 ? "" : "s"}`;
  }

  const formatoMiles = new Intl.NumberFormat("es-CO");

  // ------------------------------------------------------------------ movimiento
  // Detalles de animación (ver «MOVIMIENTO» en estilos.css). Con «reducir movimiento» en el
  // sistema no se hace ninguno. Tampoco al repintar por una sincronización (quieto, ver
  // «sincronizar con la Matriz»): lo que cambia de color no debe notarse como una carga.
  let quieto = false;
  // La curva de «resorte» de estilos.css (--resorte), para lo que se anima desde aquí: llega
  // con un rebote apenas visible. Sin linear() en el navegador, una curva parecida.
  const RESORTE = window.CSS && CSS.supports && CSS.supports("animation-timing-function", "linear(0, 1)")
    ? "linear(0, 0.042, 0.142, 0.271, 0.408, 0.54, 0.658, 0.758, 0.839, 0.903, 0.95, 0.983, 1.006, 1.019, 1.026, 1.028, 1.028, 1.025, 1.021, 1.018, 1.014, 1.01, 1.007, 1.005, 1.003, 1.002, 1.001, 1, 1, 0.999, 0.999, 0.999, 1)"
    : "cubic-bezier(.3, 1.25, .5, 1)";
  const sinMovimiento = () => quieto || window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  // Una cifra como "$ 15,328,095" o "$ 17,333,333.33" sube desde cero hasta su valor.
  function contarHasta(nodo, texto) {
    const m = /^(\D*?)(\d[\d,]*(?:\.\d+)?)(\D*)$/.exec(String(texto || ""));
    if (!m || sinMovimiento()) return;
    const decimales = m[2].includes(".") ? m[2].split(".")[1].length : 0;
    const valor = Number(m[2].replace(/,/g, ""));
    if (!isFinite(valor) || valor < 100) return;
    const cifra = new Intl.NumberFormat("en-US", { minimumFractionDigits: decimales, maximumFractionDigits: decimales });
    const inicio = performance.now(), duracion = 950;
    const paso = (t) => {
      const p = Math.min(1, (t - inicio) / duracion);
      nodo.textContent = p < 1 ? m[1] + cifra.format(valor * (1 - Math.pow(1 - p, 3))) + m[3] : texto;
      if (p < 1) requestAnimationFrame(paso);
    };
    requestAnimationFrame(paso);
  }

  // Un entero (pagos, créditos) sube desde cero hasta su valor, con separador de miles.
  function contarEntero(nodo, n, sufijo = "") {
    nodo.textContent = formatoMiles.format(n) + sufijo;
    if (sinMovimiento() || n < 2) return;
    const inicio = performance.now(), duracion = 900;
    const paso = (t) => {
      const p = Math.min(1, (t - inicio) / duracion);
      nodo.textContent = formatoMiles.format(Math.round(n * (1 - Math.pow(1 - p, 3)))) + sufijo;
      if (p < 1) requestAnimationFrame(paso);
    };
    requestAnimationFrame(paso);
  }

  // Gráficos vivos: lo que crece o entra en cascada (columnas, barras, movimientos) espera a
  // estar en pantalla para animarse. Hasta entonces lleva .por-ver, que deja sus animaciones
  // en pausa en el primer cuadro (ver estilos.css). alVer se llama una vez, al aparecer.
  const observadorVista = "IntersectionObserver" in window ? new IntersectionObserver((entradas) => {
    for (const e of entradas) {
      if (!e.isIntersecting) continue;
      observadorVista.unobserve(e.target);
      e.target.classList.remove("por-ver");
      if (e.target.alVer) { e.target.alVer(); e.target.alVer = null; }
    }
  }, { threshold: 0.2 }) : null;
  // Al imprimir (botón o Ctrl+P), lo que no se alcanzó a ver sale completo y no en pausa.
  function soltarPorVer() {
    document.querySelectorAll(".por-ver").forEach((n) => {
      if (observadorVista) observadorVista.unobserve(n);
      n.classList.remove("por-ver");
      if (n.alVer) { n.alVer(); n.alVer = null; }
    });
  }
  window.addEventListener("beforeprint", soltarPorVer);
  function animarAlVer(nodo, alVer) {
    if (!observadorVista || sinMovimiento()) { if (alVer) alVer(); return; }
    nodo.classList.add("por-ver");
    nodo.alVer = alVer || null;
    observadorVista.observe(nodo);
  }

  // Onda al presionar un botón, desde donde se tocó.
  document.addEventListener("pointerdown", (ev) => {
    const boton = ev.target.closest && ev.target.closest(".boton");
    if (!boton || boton.disabled || sinMovimiento()) return;
    const r = boton.getBoundingClientRect();
    const lado = Math.max(r.width, r.height) * 2.2;
    const onda = el("span", { class: "onda-boton", "aria-hidden": "true",
      style: `width:${lado}px;height:${lado}px;left:${ev.clientX - r.left - lado / 2}px;top:${ev.clientY - r.top - lado / 2}px` });
    boton.append(onda);
    setTimeout(() => onda.remove(), 600);
  }, { passive: true });

  // La luz de las tarjetas de crédito sigue al mouse.
  document.addEventListener("pointermove", (ev) => {
    const tarjeta = ev.target.closest && ev.target.closest(".tarjeta-credito");
    if (!tarjeta) return;
    const r = tarjeta.getBoundingClientRect();
    tarjeta.style.setProperty("--mx", `${ev.clientX - r.left}px`);
    tarjeta.style.setProperty("--my", `${ev.clientY - r.top}px`);
  }, { passive: true });

  // Vidrio líquido: un reflejo suave sigue al mouse sobre las superficies chicas (ver
  // «VIDRIO LÍQUIDO» en estilos.css). Las tablas de resultados no: redibujarlas a cada
  // movimiento sí costaría. Un cálculo por cuadro, como mucho.
  const SUPERFICIES_LUZ = ".panel-busqueda, .asociado, .barra-resultados, .tablero, .tarjeta";
  let superficieLuz = null, luzPendiente = null;
  const conMouseLuz = window.matchMedia("(hover: hover) and (pointer: fine)");
  document.addEventListener("pointermove", (ev) => {
    // En modo ligero (sin aceleración gráfica, ver graficos.js) no: redibujaría el panel a cada movimiento.
    if (!conMouseLuz.matches || sinMovimiento() || !ev.target.closest || document.documentElement.classList.contains("ligero")) return;
    const sup = ev.target.closest(SUPERFICIES_LUZ);
    if (sup !== superficieLuz) {
      if (superficieLuz) superficieLuz.classList.remove("con-luz");
      superficieLuz = sup;
      if (sup) sup.classList.add("con-luz");
    }
    if (!sup) return;
    if (!luzPendiente) requestAnimationFrame(() => {
      const { sup: s, x, y } = luzPendiente;
      luzPendiente = null;
      const r = s.getBoundingClientRect();
      s.style.setProperty("--lx", `${Math.round(x - r.left)}px`);
      s.style.setProperty("--ly", `${Math.round(y - r.top)}px`);
    });
    luzPendiente = { sup, x: ev.clientX, y: ev.clientY };
  }, { passive: true });
  document.documentElement.addEventListener("pointerleave", () => {
    if (superficieLuz) superficieLuz.classList.remove("con-luz");
    superficieLuz = null;
  });

  // ------------------------------------------------------------------ logo de la barra
  // Mientras se descargan las hojas, los tres puntos dorados del logo se encienden a medida
  // que cada una queda lista, y al final el logo da un destello: la carga no se ve como
  // carga. La versión de navegador lo hace con sus propios avisos (estatico/espera.js) y
  // lo marca con data-carga-propia.
  const logoBarra = document.querySelector(".barra .logo-barra");
  let logoCargando = false;
  let logoAvance = 0;
  function encenderLogo(avance) {
    logoAvance = avance;
    for (let i = 0; i < 3; i++) logoBarra.style.setProperty(`--p${i + 1}`, Math.max(0, Math.min(1, avance * 3 - i)).toFixed(3));
  }
  // Al terminar, los puntos que faltan se encienden uno tras otro (~0,65 s); después, listo().
  function completarLogo(listo) {
    const desde = logoAvance, t0 = performance.now(), DURACION = sinMovimiento() ? 0 : 650;
    const paso = (ahora) => {
      const k = DURACION ? Math.min(1, (ahora - t0) / DURACION) : 1;
      encenderLogo(desde + (1 - desde) * (1 - Math.pow(1 - k, 3)));
      if (k < 1) requestAnimationFrame(paso); else listo();
    };
    requestAnimationFrame(paso);
  }
  function logoSegunEstado(est) {
    if (!logoBarra || "cargaPropia" in logoBarra.dataset || !est.fuentes || !est.fuentes.length) return;
    if (est.cargando) {
      const hechas = est.fuentes.filter((f) => f.estado !== "pendiente").length;
      logoBarra.classList.add("cargando");
      logoCargando = true;
      encenderLogo(Math.min(0.97, hechas / est.fuentes.length));
    } else if (logoCargando) {
      logoCargando = false;
      completarLogo(() => {
        logoBarra.classList.remove("cargando");
        logoBarra.classList.add("destello");
        setTimeout(() => logoBarra.classList.remove("destello"), 1400);
      });
    }
  }

  // ------------------------------------------------------------------ despedida
  // Al cerrar la sesión (o por inactividad), los tres puntos dorados del logo se sueltan y
  // se dispersan como polvo de luz mientras la página se apaga: la entrada, al revés.
  // Devuelve una promesa que se cumple al terminar (~1 s); sin movimiento, al instante.
  function despedida() {
    if (sinMovimiento() || !logoBarra || document.body.classList.contains("despidiendo")) return Promise.resolve();
    const r = logoBarra.getBoundingClientRect();
    const k = r.width / 64;
    const origenes = [[41, 9, 10], [50, 13, 20], [55.5, 22, 10]];   // x, y del punto y cuántas chispas
    const lienzo = el("canvas", { class: "despedida", "aria-hidden": "true" });
    const escala = Math.min(2, window.devicePixelRatio || 1);
    lienzo.width = Math.round(window.innerWidth * escala);
    lienzo.height = Math.round(window.innerHeight * escala);
    document.body.append(lienzo);
    const ctx = lienzo.getContext("2d");
    ctx.scale(escala, escala);
    const chispas = origenes.flatMap(([x, y, n]) => Array.from({ length: n }, () => {
      const angulo = Math.random() * Math.PI * 2;
      const fuerza = 60 + Math.random() * 260;
      return { x: r.left + x * k, y: r.top + y * k, vx: Math.cos(angulo) * fuerza, vy: Math.sin(angulo) * fuerza * .7 + 40, tam: 1 + Math.random() * 2.2 };
    }));
    logoBarra.classList.add("suelto");
    document.body.classList.add("despidiendo");
    const DURACION = 1000;
    const inicio = performance.now();
    let anterior = inicio;
    return new Promise((listo) => {
      function cuadro(ahora) {
        const t = (ahora - inicio) / DURACION;
        const dt = Math.min(.05, (ahora - anterior) / 1000);
        anterior = ahora;
        ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
        for (const c of chispas) {
          c.x += c.vx * dt;
          c.y += c.vy * dt;
          c.vx *= .965;
          c.vy = c.vy * .965 + 30 * dt;   // caen muy despacio, como polvo
          const radio = c.tam * 4.5;
          const brillo = ctx.createRadialGradient(c.x, c.y, 0, c.x, c.y, radio);
          brillo.addColorStop(0, `rgba(255, 220, 120, ${Math.max(0, 1 - t)})`);
          brillo.addColorStop(1, "rgba(252, 180, 0, 0)");
          ctx.fillStyle = brillo;
          ctx.fillRect(c.x - radio, c.y - radio, radio * 2, radio * 2);
        }
        if (t < 1) requestAnimationFrame(cuadro);
        else listo();
      }
      requestAnimationFrame(cuadro);
    });
  }
  window.axioDespedida = despedida;

  // «Salir» del servidor: primero la despedida, después el formulario de siempre.
  const formularioSalir = document.querySelector('form[action$="logout"]');
  if (formularioSalir) {
    formularioSalir.addEventListener("submit", (ev) => {
      ev.preventDefault();
      despedida().then(() => formularioSalir.submit());
    });
  }

  let animarEntrada = false;   // la próxima pintada de resultados entra en cascada
  let temporizadorEntrada = null;

  // ------------------------------------------------------------------ estado de fuentes
  // Un fallo suelto de red mientras cargan las hojas no deja el sondeo detenido (el logo
  // a medio encender y las búsquedas en espera para siempre): se vuelve a preguntar, cada
  // vez con un poco más de calma (2, 4, 8… hasta 30 s).
  let fallosEstado = 0;
  async function cargarEstado() {
    try {
      const { datos } = await apiJson("/api/estado");
      fallosEstado = 0;
      pintarEstado(datos);
      return datos;
    } catch (e) {
      fallosEstado++;
      if (!ultimoEstado || ultimoEstado.cargando || alTerminarCarga || alCompletarCarga) {
        clearTimeout(sondeo);
        sondeo = setTimeout(cargarEstado, Math.min(30000, 1000 * 2 ** fallosEstado));
      }
      return null;
    }
  }

  // Sin red: un aviso claro en vez de errores sueltos; al volver, todo se pone al día solo.
  window.addEventListener("offline", () => toast("Sin conexión a la red. Axio se pondrá al día cuando vuelva."));
  window.addEventListener("online", () => { toast("Conexión de vuelta."); fallosEstado = 0; cargarEstado(); });

  function pintarEstado(est) {
    ultimoEstado = est;
    if (!est.cargando) verVersion(est.matriz && est.matriz.version);
    if (!menu.hidden) pintarMenu();
    const zona = $("#fuentes");
    zona.replaceChildren();
    const m = est.matriz, l = est.lineas;

    // Mientras se cargan las hojas no hay aviso aquí: lo cuenta el logo de la barra (ver
    // «logo de la barra») y el detalle está en el menú de la cuenta.
    if (!m.configurada) {
      zona.append(el("span", { class: "ambar", text: "⚠️ No hay URL de los Extractos (Matriz_Nube) en config_axio.json del servidor." }));
    } else if (m.error) {
      zona.append(el("span", { class: "error", text: "❌ Los Extractos no se pudieron cargar" }));
    } else if (m.filas) {
      const casilla = el("input", { type: "checkbox", id: "ver-tabla" });
      casilla.checked = !ventanaTabla.hidden;
      casilla.addEventListener("change", () => (casilla.checked ? abrirTabla() : cerrarTabla()));
      const casillaTablero = el("input", { type: "checkbox", id: "ver-tablero" });
      casillaTablero.checked = !ventanaTablero.hidden;
      casillaTablero.addEventListener("change", () => (casillaTablero.checked ? abrirTablero() : cerrarTablero()));
      // El punto vivo: los Extractos se ponen al día solos con la Matriz (ver «sincronizar
      // con la Matriz»). Late una vez cuando llega un cambio; ámbar si no hay conexión.
      const sinConexion = fallosSincronizar >= 2;
      const punto = el("i", { class: "vivo-punto" + (sinConexion ? " vivo-ambar" : latidoVivo ? " vivo-latido" : ""), "aria-hidden": "true" });
      latidoVivo = false;
      zona.append(el("span", { class: "extractos-vivo", title: sinConexion
          ? "No pude consultar la Matriz en los últimos minutos. Sigo intentando; lo que ves es la última copia."
          : "Se pone al día sola con la Matriz cada 2 minutos y justo después de cada gestión" },
        punto, `Extractos: ${formatoMiles.format(m.filas)} filas ·`,
        el("span", { class: "vivo-texto", "data-hace": m.hora || "", "data-sin-conexion": sinConexion ? "1" : null,
          text: sinConexion ? " sin conexión, reintentando" : " al día " + haceCuanto(m.hora) })),
        el("label", { class: "interruptor interruptor-tabla", title: "Muestra debajo los totales de Cartera: pagos por estado, por mes y por distrito, y los créditos en mora" },
          casillaTablero, " Tablero"),
        el("label", { class: "interruptor interruptor-tabla", title: "Muestra debajo los Extractos completos, tal cual la hoja, con filtros en los encabezados" },
          casilla, " Ver todos los pagos"));
      if (ventanaTablero.hidden && preferencia(CLAVE_VER_TABLERO)) abrirTablero();
      else if (!ventanaTablero.hidden) refrescarTableroSiCambio(est);
      if (ventanaTabla.hidden && tablaPreferida()) abrirTabla();
    }
    if (l.configuradas) {
      const errores = Object.keys(l.errores || {});
      zona.append(el("span", {
        class: errores.length ? "ambar" : null,
        text: `💳 Líneas de crédito: ${l.cargadas.length}${l.hora ? " · " + haceCuanto(l.hora) : ""}${errores.length ? ` (${errores.length} con error)` : ""}`,
      }));
    }
    const w = est.whatsapp;
    if (w && w.configurado) {
      zona.append(el("span", {
        class: w.error ? "ambar" : null,
        text: w.error ? "💬 WhatsApp: sin acceso a la hoja" : `💬 WhatsApp: ${formatoMiles.format(w.contactos)} contactos`,
      }));
    }
    if (est.cierres_locales) zona.append(el("span", { text: "📂 Incluye cierres locales" }));
    if (ES_ADMIN) {
      zona.append(el("button", {
        class: "boton", type: "button", text: "↻ Refrescar datos", disabled: est.cargando,
        title: "Vuelve a descargar la Matriz_Nube y las líneas de crédito",
        onclick: refrescar,
      }));
    }

    // Cada error de una hoja dice qué pasó y qué hacer (ver «errores que dicen qué hacer»);
    // el texto técnico queda al pasar el mouse.
    const avisos = [];
    if (m.error) avisos.push(["aviso-error", "Extractos", m.error]);
    if (w && w.error) avisos.push(["aviso-ambar", "WhatsApp", w.error]);
    if (m.aviso) avisos.push(["aviso-info", "", m.aviso]);
    for (const [nombre, err] of Object.entries(l.errores || {})) avisos.push(["aviso-ambar", `Línea «${nombre}»`, err]);
    if (avisos.length) {
      const caja = el("div", { class: "avisos-fuentes" });
      for (const [clase, hoja, texto] of avisos) {
        if (!hoja) { caja.append(el("p", { class: "aviso " + clase, text: texto })); continue; }
        const x = explicarError(texto, "hoja");
        caja.append(el("p", { class: "aviso aviso-amable-linea " + clase, title: texto },
          el("strong", { text: `${hoja}: ` }), `${x.titulo} `, el("span", { class: "aviso-consejo", text: x.consejo })));
      }
      zona.append(caja);
      caja.style.flexBasis = "100%";
    }

    logoSegunEstado(est);
    // El avance también en la pestaña del navegador (ver «avisos en la pestaña»).
    if (est.cargando && est.fuentes && est.fuentes.length) {
      avanceCarga(est.fuentes.filter((f) => f.estado !== "pendiente").length, est.fuentes.length);
    } else if (!est.cargando) {
      finCarga(false);
    }
    quizasRecorrido(est);
    if (est.cargando) programarSondeo();
    if (alTerminarCarga && (!est.cargando || est.parcial)) {
      // Una búsqueda quedó esperando a que cargaran los datos: se lanza apenas se puede
      // buscar (en la primera carga, cuando ya están los Extractos).
      const pendiente = alTerminarCarga;
      alTerminarCarga = null;
      pendiente();
    }
    if (alCompletarCarga && !est.cargando) {
      const pendiente = alCompletarCarga;
      alCompletarCarga = null;
      pendiente();
    }
  }

  function programarSondeo() {
    clearTimeout(sondeo);
    sondeo = setTimeout(cargarEstado, 2000);
  }

  async function refrescar() {
    try {
      const { datos } = await apiJson("/api/refrescar", { method: "POST" });
      toast(datos.mensaje);
      cargarEstado();
    } catch (e) {
      toast(explicarError(e).titulo + " " + explicarError(e).consejo);
    }
  }

  // ------------------------------------------------------------------ recientes
  function leerRecientes() {
    try { return JSON.parse(sessionStorage.getItem(CLAVE_RECIENTES)) || []; } catch (_) { return []; }
  }
  function guardarReciente(t) {
    const lista = [t, ...leerRecientes().filter((x) => x !== t)].slice(0, 8);
    try { sessionStorage.setItem(CLAVE_RECIENTES, JSON.stringify(lista)); } catch (_) { /* sin almacenamiento */ }
    pintarRecientes();
  }
  function pintarRecientes() {
    const zona = $("#recientes");
    const lista = leerRecientes();
    zona.replaceChildren();
    zona.hidden = false;
    // Primero los fijados (★): las personas que se están siguiendo, siempre a mano.
    if (agenda.fijados.length) {
      zona.append(el("div", { class: "fijados-fila" },
        el("span", { text: "Fijados:" }),
        ...agenda.fijados.map((f) => el("button", { type: "button", class: "chip-fijado", title: `CC ${formatoMiles.format(Number(f.cedula))} · clic derecho para quitarlo`,
          onclick: () => { campo.value = f.cedula; buscar(); },
          oncontextmenu: (ev) => { ev.preventDefault(); alternarFijado(f.cedula, f.nombre); } },
        el("span", { class: "chip-estrella", "aria-hidden": "true", text: "★" }), nombrePropio(f.nombre) || "CC " + formatoMiles.format(Number(f.cedula))))));
    }
    if (lista.length) zona.append(el("span", { text: "Recientes:" }));
    for (const t of lista) {
      zona.append(el("button", { type: "button", text: t, onclick: () => { campo.value = t; buscar(); } }));
    }
    zona.append(el("button", { type: "button", class: "recientes-varias", text: "🔎 Buscar varias cédulas…",
      title: "Pega una lista de cédulas y mira el estado de todas a la vez (tecla V)", onclick: () => abrirBuscarVarias() }));
  }

  // ------------------------------------------------------------------ búsqueda
  let turnoBusqueda = 0;
  async function buscar() {
    const termino = campo.value.trim();
    if (!termino) { campo.focus(); return; }
    cerrarSugerencias();
    btnBuscar.disabled = true;
    btnBuscar.textContent = "Buscando…";
    estadoBusqueda.className = "estado-busqueda";
    estadoBusqueda.textContent = "Buscando…";
    // Si se lanza otra búsqueda antes de que llegue esta (un reciente, una sugerencia, la
    // lista), la respuesta vieja se descarta: no puede pintarse encima de la nueva.
    const turno = ++turnoBusqueda;
    const pedido = apiJson("/api/buscar?q=" + encodeURIComponent(termino));
    pedido.catch(() => {});   // el error se atiende abajo, después de la transición
    // La primera búsqueda: la portada se retira y el buscador sube a su lugar arriba,
    // deslizándose desde donde estaba (el ancho lo cambia su propia transición en
    // estilos.css). Se mueve el buscador de verdad, así su vidrio desenfocado no parpadea.
    const panel = $(".panel-busqueda");
    const primera = !document.body.classList.contains("con-busqueda");
    const antes = primera ? panel.getBoundingClientRect().top : 0;
    document.body.classList.add("con-busqueda");
    pintarEsqueleto(termino);
    if (primera && !sinMovimiento() && panel.animate) {
      const salto = antes - panel.getBoundingClientRect().top;
      if (Math.abs(salto) > 2) {
        panel.animate([{ transform: `translateY(${salto}px)` }, { transform: "none" }],
          { duration: 520, easing: RESORTE });
      }
    }
    try {
      const { status, datos } = await pedido;
      if (turno !== turnoBusqueda) return;
      quitarEsqueleto();
      if (status === 202) {
        estadoBusqueda.textContent = "⏳ " + datos.mensaje + " La búsqueda se hará sola cuando terminen de cargar.";
        alTerminarCarga = buscar;
        cargarEstado();
        return;
      }
      const repetida = Boolean(busqueda && busqueda.termino === datos.termino && filtro.value);
      busqueda = datos;
      if (!repetida) filtro.value = "";
      guardarReciente(termino);
      if (datos.asociado) anotarPersona(datos.asociado);
      seguirEnLista(datos, termino);
      animarEntrada = !repetida;
      pintarResultados();
      if (datos.parcial) {
        // Se buscó solo en los Extractos: las líneas de crédito siguen cargando. Al terminar,
        // la misma búsqueda se repite sola (si nadie escribió otra cosa) y suma los créditos.
        estadoBusqueda.append(el("span", { class: "nota-parcial",
          text: "⏳ Las líneas de crédito todavía se están cargando: esta búsqueda se completará sola en un momento." }));
        alCompletarCarga = () => { if (campo.value.trim() === termino) buscar(); };
      }
      cargarEstado();
    } catch (e) {
      if (turno !== turnoBusqueda) return;
      quitarEsqueleto();
      estadoBusqueda.className = "estado-busqueda";
      estadoBusqueda.textContent = "";
      zonaAsociado.replaceChildren();
      barraResultados.hidden = true;
      contenedor.replaceChildren(avisoError(e, () => { if (campo.value.trim() === termino) buscar(); else contenedor.replaceChildren(); }));
      anunciar(explicarError(e).titulo);
    } finally {
      if (turno === turnoBusqueda) {
        btnBuscar.disabled = false;
        btnBuscar.textContent = "Buscar";
      }
    }
  }

  function pintarResultados() {
    contenedor.replaceChildren();
    contenedor.classList.toggle("quieto", quieto);
    zonaAsociado.classList.toggle("quieto", quieto);
    if (!busqueda) return;
    // Cascada solo en la pintada de una búsqueda nueva; al filtrar u ordenar, nada se mueve.
    contenedor.classList.toggle("resultados-nuevos", animarEntrada);
    const animarEntradaAnterior = animarEntrada;
    clearTimeout(temporizadorEntrada);
    if (animarEntrada) temporizadorEntrada = setTimeout(() => contenedor.classList.remove("resultados-nuevos"), 2000);
    animarEntrada = false;

    // Si se buscó una cédula, primero va el resumen de la persona (sus créditos activos en
    // todas las líneas y su WhatsApp), arriba de la barra de resultados. Después, lo de siempre.
    zonaAsociado.replaceChildren();
    historiaAsociado = null;
    let fichaLeida = "";
    if (busqueda.asociado) {
      const ficha = pintarAsociado(busqueda.asociado);
      recordarPestana(busqueda.asociado);
      const tira = tiraPestanas(busqueda.asociado);
      zonaAsociado.append(...[tira, ficha].filter(Boolean));
      const frase = ficha.querySelector(".asociado-frase");
      fichaLeida = `Ficha de ${nombrePropio(busqueda.asociado.nombre) || "la persona"}: ${frase ? frase.textoPlano : ""}. `;
    }
    vigilarPresencia(busqueda.asociado || null, busqueda.asociado && busqueda.asociado.nodoPresencia);
    // A los lectores de pantalla, solo en una búsqueda nueva (no al filtrar ni al sincronizar).
    const contar = animarEntradaAnterior && !quieto;

    if (!busqueda.grupos.length) {
      barraResultados.hidden = true;
      estadoBusqueda.className = "estado-busqueda";
      const sugerencia = busqueda.sugerencia ? el("span", { class: "sugerencia" }, "¿Quisiste decir ",
        el("button", { type: "button", text: busqueda.sugerencia, onclick: () => { campo.value = busqueda.sugerencia; buscar(); } }), "?") : null;
      if (busqueda.asociado) {
        // Se encontró a la persona (su ficha está arriba), solo que sin pagos: basta una línea.
        estadoBusqueda.replaceChildren(`No hay pagos en los Extractos para «${busqueda.termino}».`);
        if (contar) anunciar(fichaLeida + "No hay pagos en los Extractos.");
      } else {
        estadoBusqueda.replaceChildren();
        contenedor.append(sinResultados(busqueda.termino, sugerencia));
        if (contar) anunciar(`Nada encontrado para ${busqueda.termino}.${busqueda.sugerencia ? ` ¿Quisiste decir ${busqueda.sugerencia}?` : ""}`);
      }
      if (historiaAsociado) contenedor.append(historiaAsociado);
      return;
    }

    barraResultados.hidden = false;
    estadoBusqueda.textContent = "";
    if (busqueda.corregido_de) {
      // Se buscó con la palabra corregida (ver corregir_palabras en el servidor).
      estadoBusqueda.append(el("span", { class: "nota-corregida" },
        `✨ No había resultados para «${busqueda.corregido_de}»: se muestran los de «${busqueda.termino}».`));
    }
    const n = busqueda.total;
    $("#resumen").textContent = `${formatoMiles.format(n)} resultado${n === 1 ? "" : "s"} para «${busqueda.termino}» en ${busqueda.grupos.length} fuente${busqueda.grupos.length === 1 ? "" : "s"}`;
    if (contar) anunciar(fichaLeida + $("#resumen").textContent + ".");

    const textoFiltro = normalizar(filtro.value.trim());
    let visibles = 0;
    let historiaPuesta = !historiaAsociado;
    for (const g of busqueda.grupos) {
      const nodo = pintarGrupo(g, textoFiltro);
      if (nodo) { contenedor.append(nodo); visibles++; }
      // Los pagos y la línea de tiempo de la persona, justo después de sus Extractos.
      if (!historiaPuesta && g.fuente === "Extractos") { contenedor.append(historiaAsociado); historiaPuesta = true; }
    }
    if (!historiaPuesta) contenedor.append(historiaAsociado);
    if (!visibles) estadoBusqueda.textContent = "Ningún resultado coincide con el filtro.";
  }

  // Nada encontrado: la lupa del logo buscando de un lado a otro, con sus tres puntos dorados
  // sueltos flotando alrededor, y qué probar.
  function sinResultados(termino, sugerencia) {
    const ns = "http://www.w3.org/2000/svg";
    const svg = (etiqueta, atributos) => {
      const n = document.createElementNS(ns, etiqueta);
      for (const [k, v] of Object.entries(atributos)) n.setAttribute(k, v);
      return n;
    };
    const dibujo = svg("svg", { viewBox: "0 0 120 90", class: "sr-dibujo", "aria-hidden": "true" });
    const lupa = svg("g", { class: "sr-lupa" });
    lupa.append(svg("circle", { cx: "52", cy: "40", r: "18", fill: "none", "stroke-width": "7" }),
      svg("path", { d: "M65 53l15 15", fill: "none", "stroke-width": "8", "stroke-linecap": "round" }));
    dibujo.append(lupa,
      svg("circle", { class: "sr-punto", cx: "90", cy: "18", r: "5" }),
      svg("circle", { class: "sr-punto", cx: "22", cy: "22", r: "3.2" }),
      svg("circle", { class: "sr-punto", cx: "98", cy: "58", r: "3.2" }));
    return el("div", { class: "sin-resultados" }, dibujo,
      el("strong", { text: `Nada por aquí para «${termino}»` }),
      el("p", { text: "Prueba con la cédula sin puntos, solo un apellido, el número de recibo o un monto." }),
      sugerencia);
  }

  // Mientras se busca: siluetas suaves con la forma de lo que va a llegar (la ficha si es
  // una cédula, y una tabla de resultados).
  function pintarEsqueleto(termino) {
    const filas = (n) => Array.from({ length: n }, (_, i) => el("div", { class: "esqueleto-fila", style: `--i:${i}` },
      ...[18, 30, 22, 14].map((w) => el("span", { class: "esqueleto-linea", style: `width:${w}%` }))));
    contenedor.replaceChildren(el("div", { class: "grupo esqueleto", "aria-hidden": "true" },
      el("div", { class: "esqueleto-titulo" }, el("span", { class: "esqueleto-linea", style: "width:120px" })), ...filas(5)));
    contenedor.setAttribute("aria-busy", "true");
    if (/^[\d.\s]{5,}$/.test(termino)) {
      zonaAsociado.replaceChildren(el("div", { class: "asociado esqueleto", "aria-hidden": "true" },
        el("div", { class: "asociado-cabecera" }, el("span", { class: "asociado-avatar esqueleto-bloque" }),
          el("div", { class: "asociado-nombre" }, el("span", { class: "esqueleto-linea", style: "width:220px;height:16px" }),
            el("span", { class: "esqueleto-linea", style: "width:140px" })))));
    }
  }
  function quitarEsqueleto() {
    contenedor.removeAttribute("aria-busy");
    contenedor.querySelectorAll(".esqueleto").forEach((n) => n.remove());
    zonaAsociado.querySelectorAll(".esqueleto").forEach((n) => n.remove());
  }

  function claveOrden(v) {
    if (!v) return [3, 0];
    let m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(v);
    if (m) return [0, Number(m[3] + m[2] + m[1])];
    if (/^-?[\d,]+(\.\d+)?$/.test(v)) return [1, Number(v.replace(/,/g, ""))];
    return [2, v.toUpperCase()];
  }

  function pintarGrupo(g, textoFiltro) {
    let filas = g.filas;
    if (textoFiltro) filas = filas.filter((f) => f.v.some((v) => normalizar(v).includes(textoFiltro)));
    if (!filas.length) return null;

    const o = orden[g.fuente];
    if (o) {
      filas = [...filas].sort((a, b) => {
        const ka = claveOrden(a.v[o.col]), kb = claveOrden(b.v[o.col]);
        if (ka[0] === 3 || kb[0] === 3) return ka[0] - kb[0];   // vacíos siempre al final
        const cmp = ka[0] - kb[0] || (ka[1] < kb[1] ? -1 : ka[1] > kb[1] ? 1 : 0);
        return o.asc ? cmp : -cmp;
      });
    }

    let indicesCols = g.columnas.map((_, j) => j);
    if (ocultarVacias.checked) indicesCols = indicesCols.filter((j) => g.filas.some((f) => f.v[j] !== ""));
    const conEstado = g.filas.some((f) => f.e);

    const cabecera = el("tr", null, conEstado ? el("th", { title: "Estado del pago" }) : null);
    for (const j of indicesCols) {
      cabecera.append(el("th", {
        text: g.columnas[j], scope: "col", title: "Ordenar por " + g.columnas[j],
        "aria-sort": o && o.col === j ? (o.asc ? "ascending" : "descending") : null,
        onclick: () => {
          const actual = orden[g.fuente];
          orden[g.fuente] = { col: j, asc: !(actual && actual.col === j && actual.asc) };
          pintarResultados();
        },
      }));
    }

    const cuerpo = el("tbody");
    filas.forEach((f, n) => cuerpo.append(filaResultado(g, f, indicesCols, conEstado, n)));

    const conteo = textoFiltro
      ? `${formatoMiles.format(filas.length)} de ${formatoMiles.format(g.total)}`
      : formatoMiles.format(g.total);
    return el("details", { class: "grupo", open: true },
      el("summary", null, el("span", { class: "titulo", text: g.fuente }), el("span", { class: "conteo", text: conteo })),
      el("div", { class: "tabla-envoltura" }, el("table", null, el("thead", null, cabecera), cuerpo)),
      g.recortado ? el("p", { class: "recorte", text: `Se muestran ${formatoMiles.format(g.filas.length)} de ${formatoMiles.format(g.total)}. «Exportar a Excel» trae todos.` }) : null,
    );
  }

  // Una fila de los resultados. tr.fila es su dato: la sincronización la encuentra así para
  // ponerla al día sin repintar la tabla.
  function filaResultado(g, f, indicesCols, conEstado, n) {
    const coinciden = new Set(f.m);
    // La fila entera va del color de su estado de pago, igual que en la Matriz_Nube.
    const tr = el("tr", { class: f.e ? "fila-" + f.e : null, tabindex: "0", style: n < 24 ? `--i:${n}` : null, onclick: (ev) => abrirDetalle(f.i, ev.currentTarget), onkeydown: (ev) => { if (ev.key === "Enter") abrirDetalle(f.i, ev.currentTarget); } });
    tr.fila = f;
    tr.columnas = g.columnas;   // para hallar la cédula de la fila (clic derecho, vista previa)
    tr.fuente = g.fuente;       // las de Extractos son pagos: se pueden gestionar en la Matriz
    tr.rehacer = () => filaResultado(g, f, indicesCols, conEstado, n);
    // data-label: en el celular cada fila se ve como una tarjeta, con el nombre de la
    // columna al lado de cada dato (ver «celular» en estilos.css).
    if (conEstado) {
      tr.append(el("td", { class: "estado", "data-label": f.e ? ESTADOS[f.e] || f.e : "Sin gestionar" },
        f.e ? el("span", { class: "punto e-" + f.e, title: ESTADOS[f.e] || f.e }) : null));
    }
    for (const j of indicesCols) {
      const v = f.v[j];
      const clases = [coinciden.has(j) ? "coincide" : "", /^-?[\d,]+(\.\d+)?$/.test(v) ? "num" : "", v === "" ? "vacia" : ""].join(" ").trim();
      tr.append(el("td", { class: clases || null, title: v.length > 30 ? v : null, text: v, "data-label": g.columnas[j] }));
    }
    return tr;
  }

  async function exportar() {
    if (!busqueda) return;
    const boton = $("#btn-exportar");
    boton.disabled = true;
    try {
      const resp = await api("/api/exportar/" + encodeURIComponent(busqueda.id), { tiempo: 180000 });
      if (!resp.ok) {
        let msg = `Error ${resp.status}`;
        try { msg = (await resp.json()).error || msg; } catch (_) { /* nada */ }
        throw new Error(msg);
      }
      const blob = await resp.blob();
      const url = URL.createObjectURL(blob);
      const nombre = "Busqueda_" + busqueda.termino.replace(/[^\w\-]+/g, "_").slice(0, 60) + ".xlsx";
      const a = el("a", { href: url, download: nombre });
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    } catch (e) {
      toast("No se pudo exportar: " + explicarError(e).titulo);
    } finally {
      boton.disabled = false;
    }
  }

  // ------------------------------------------------------------------ detalle
  function abrirDetalle(i, origen) {
    return abrirDetalleDe(`/api/detalle/${encodeURIComponent(busqueda.id)}/${i}`, origen);
  }

  // ------------------------------------------------------------------ la fila se vuelve el detalle
  // Al tocar una fila (o una tarjeta, o un pago de la línea de tiempo), la ventana del
  // detalle crece desde ese elemento hasta su lugar, mientras el fondo se oscurece y se
  // desenfoca poco a poco; el contenido aparece cuando la ventana ya está en su sitio. Al
  // cerrarla hace el camino inverso. Se anima la ventana de verdad (no una foto de la
  // página), así el fondo desenfocado y el contenido nunca parpadean.
  let origenDetalle = null;
  const MS_ABRIR = 520, MS_CERRAR = 230;

  function enPantalla(n) {
    if (!n || !n.isConnected) return false;
    const r = n.getBoundingClientRect();
    return r.width > 0 && r.bottom > 0 && r.top < window.innerHeight;
  }

  // Lo que hay que mover para que la ventana quede centrada sobre el elemento de origen.
  // La escala es pareja (nunca aplasta la ventana ni sus esquinas) y moderada: la ventana
  // sale de la fila ya con su forma, como una lámina que sube, en vez de estirarse.
  function haciaOrigen(origen, ventana = dialogo, cerca = 1) {
    const o = origen.getBoundingClientRect(), f = ventana.getBoundingClientRect();
    const dx = (o.left + o.width / 2) - (f.left + f.width / 2);
    const dy = (o.top + o.height / 2) - (f.top + f.height / 2);
    const escala = Math.min(.92, Math.max(.7, o.width / f.width));
    return `translate(${Math.round(dx * cerca)}px, ${Math.round(dy * cerca)}px) scale(${escala})`;
  }
  // Curvas de las ventanas: llegan rápido y frenan largo (sin rebote, que con el
  // desplazamiento se nota como un tambaleo); se van acelerando.
  const LLEGA = "cubic-bezier(.16, 1, .3, 1)", SE_VA = "cubic-bezier(.5, 0, .75, 0)";

  // Crece desde el origen: el movimiento y la opacidad van por separado (la opacidad
  // termina antes), las dos en el compositor (solo transform y opacity).
  function crecerDesde(ventana, origen, ms) {
    const desde = haciaOrigen(origen, ventana, .85);
    ventana.animate([{ opacity: 0 }, { opacity: 1 }], { duration: ms * .45, easing: "ease-out", fill: "backwards" });
    return ventana.animate([{ transform: desde }, { transform: "none" }], { duration: ms, easing: LLEGA });
  }
  function encogerHacia(ventana, origen, ms) {
    const hacia = enPantalla(origen) ? haciaOrigen(origen, ventana, .6) : "translateY(12px) scale(.96)";
    return ventana.animate([{ transform: "none", opacity: 1 }, { transform: hacia, opacity: 0 }],
      { duration: ms, easing: SE_VA, fill: "forwards" });
  }

  function mostrarDialogo(origen) {
    origenDetalle = origen || null;
    dialogo.classList.remove("cerrando");
    const desdeOrigen = enPantalla(origen) && !sinMovimiento() && Boolean(dialogo.animate);
    dialogo.classList.toggle("desde-origen", desdeOrigen);
    dialogo.showModal();
    dialogo.scrollTop = 0;
    if (!desdeOrigen) return;
    dialogo.classList.add("creciendo");   // el contenido espera, invisible
    crecerDesde(dialogo, origen, MS_ABRIR);
    setTimeout(() => dialogo.classList.remove("creciendo"), MS_ABRIR * .3);
  }

  function cerrarDetalle() {
    if (!dialogo.open || dialogo.classList.contains("cerrando")) return;
    const origen = origenDetalle;
    origenDetalle = null;
    if (sinMovimiento() || !dialogo.animate) { dialogo.close(); return; }
    dialogo.classList.add("cerrando");   // el contenido se apaga y el fondo se aclara
    const a = encogerHacia(dialogo, origen, MS_CERRAR);
    const terminar = () => {
      if (!dialogo.classList.contains("cerrando")) return;
      dialogo.close();
      dialogo.classList.remove("cerrando", "desde-origen");
      a.cancel();
    };
    a.finished.then(terminar, terminar);
  }

  // Primero los datos y después la ventana, que llega ya llena (sin «Cargando…» que se
  // cambia por el contenido). Si tardan más de un cuarto de segundo, se abre con «Cargando…».
  // Dos clics seguidos en filas distintas: solo se pinta el último detalle pedido.
  let turnoDetalle = 0;
  async function abrirDetalleDe(url, origen) {
    const turno = ++turnoDetalle;
    const pedido = pedirDetalle(url).then((r) => ({ datos: r.datos }), (error) => ({ error }));
    const pintar = (r) => turno !== turnoDetalle ? null : (r.error
      ? cuerpoDetalle.replaceChildren(avisoError(r.error, () => abrirDetalleDe(url, origen)))
      : pintarDetalle(r.datos));
    if (dialogo.open && !dialogo.classList.contains("cerrando")) {
      cuerpoDetalle.replaceChildren(el("p", { class: "gris", text: "Cargando…" }));
      pintar(await pedido);
      return;
    }
    const pronto = await Promise.race([pedido, new Promise((r) => setTimeout(() => r(null), 250))]);
    if (turno !== turnoDetalle) return;   // ya se pidió otro: ese abre la ventana
    if (pronto) {
      pintar(pronto);
      mostrarDialogo(origen);
      return;
    }
    $("#detalle-titulo").textContent = "Detalle del resultado";
    cuerpoDetalle.replaceChildren(el("p", { class: "gris", text: "Cargando…" }));
    mostrarDialogo(origen);
    pintar(await pedido);
  }

  // Enlace a una hoja o archivo de Google. La versión de navegador (con sesión de Google)
  // define window.axioMejorarEnlace para agregarle la vista previa al pasar el mouse y
  // abrir la tabla dentro de Axio; en el servidor queda como un enlace normal.
  function enlaceHoja(texto, url, extra) {
    const a = el("a", { class: "boton boton-chico", href: url, target: "_blank", rel: "noopener noreferrer", text: texto, ...(extra || {}) });
    if (typeof window.axioMejorarEnlace === "function") window.axioMejorarEnlace(a, url);
    return a;
  }

  function pintarCampos(lista) {
    const campos = el("div", { class: "campos" });
    for (const c of lista) {
      const entrada = el("input", { readonly: true, "aria-label": c.columna });
      entrada.value = c.valor || "—";
      campos.append(el("div", { class: "campo" },
        el("span", { class: "nombre", text: c.columna }),
        entrada,
        el("div", { class: "campo-acciones" },
          c.enlace ? enlaceHoja("↗", c.enlace, { title: "Abrir enlace" }) : null,
          el("button", { class: "boton boton-chico", type: "button", title: "Copiar", text: "📋", onclick: (ev) => copiar(c.valor, "Copiado.", ev.currentTarget) }))));
    }
    return campos;
  }

  let ultimoDetalle = null;   // el pago abierto, para volver a él desde una obligación

  function pintarDetalle(d) {
    ultimoDetalle = d;
    $("#detalle-titulo").textContent = "Detalle del resultado";
    const partes = [el("p", { class: "fuente-detalle", text: "📂 " + d.fuente })];

    // El estado puede cambiar sin volver a buscar (al gestionar el pago, ver abajo).
    const estado = el("div", { class: "estado-pago" });
    let estadoInicial = true;
    const mostrarEstado = (e) => {
      estado.style.display = e ? "" : "none";
      if (e) { estado.style.background = e.color; estado.textContent = `${e.icono} ${e.etiqueta}`; }
      // Cuando cambia después de abrir (se gestionó el pago), un pulso para que se note, y
      // lo de atrás se pone al día: enseguida la fila de donde se abrió, luego todo lo demás.
      if (!estadoInicial && e) {
        estado.classList.remove("estado-cambio");
        void estado.offsetWidth;   // reinicia la animación
        estado.classList.add("estado-cambio");
      }
      if (!estadoInicial) trasGestionar(origenDetalle, e);
      estadoInicial = false;
    };
    mostrarEstado(d.estado_pago);
    partes.push(estado);

    // La versión de navegador (con sesión de Google) agrega aquí cómo gestionar el pago en
    // la Matriz_Nube: RWS, nota de Cartera, crédito, nota de Recaudo. En el servidor no
    // aparece nada.
    if (typeof window.axioGestionPago === "function") {
      const gestion = window.axioGestionPago(d, mostrarEstado);
      if (gestion) partes.push(gestion);
    }

    // Encargado de Cartera: lo primero que se quiere ver.
    const cartera = el("div", { class: "tarjeta" });
    if (d.distrito === null) {
      cartera.append(el("p", { class: "gris", text: "ℹ️ Esta fuente no trae columna de Distrito; no se puede ubicar un encargado de Cartera." }));
    } else if (d.encargado) {
      cartera.append(
        el("h3", { text: `📇 Encargado de Cartera · Distrito ${d.distrito}` }),
        el("p", null, el("strong", { text: d.encargado.nombre }), d.encargado.cargo ? `  ·  ${d.encargado.cargo}` : ""),
      );
      if (d.encargado.extension) {
        cartera.append(el("div", { class: "fila-flex" },
          el("span", { class: "gris", text: `☎️ Extensión ${d.encargado.extension}` }),
          el("button", { class: "boton boton-chico", type: "button", text: "Copiar", onclick: (ev) => copiar(d.encargado.extension, "Extensión copiada.", ev.currentTarget) })));
      } else {
        cartera.append(el("p", { class: "gris", text: "☎️ Sin extensión registrada" }));
      }
    } else {
      cartera.append(el("p", { class: "aviso aviso-ambar", text: `⚠️ Ningún encargado asignado al distrito «${d.distrito}» en el Directorio de Cartera.` }));
    }
    partes.push(cartera);

    if (d.cedula) {
      partes.push(el("div", { class: "fila-flex" },
        el("strong", { text: "🪪 Cédula:" }),
        el("span", { class: "cedula-valor", text: d.cedula }),
        el("button", { class: "boton boton-principal boton-chico", type: "button", text: "📋 Copiar cédula",
          onclick: (ev) => copiar(d.cedula_limpia || d.cedula, "Cédula copiada, lista para pegar en Siasoft.", ev.currentTarget) }),
        d.whatsapp ? anotarAlTocar(botonWhatsapp(d.whatsapp, mensajePago(d)), { tipo: "whatsapp", plantilla: "Sobre un pago" }, d.cedula_limpia) : null));
    }

    const creditos = el("div", { class: "tarjeta" }, el("h3", { text: "💳 Líneas de crédito" }));
    if (d.lineas === null) {
      creditos.append(el("p", { class: "gris", text: "ℹ️ " + d.motivo_sin_lineas }));
    } else if (!d.lineas.length) {
      creditos.append(el("p", { class: "gris", text: "Sin créditos activos en las líneas cargadas para esta cédula." }));
    } else {
      for (const linea of d.lineas) {
        for (const e of linea.entradas) creditos.append(pintarCredito(linea.linea, e));
      }
    }
    partes.push(creditos);

    partes.push(el("div", null, el("h3", { class: "gris", style: "margin:4px 0 8px;font-size:13px", text: "Todos los campos" }), pintarCampos(d.campos)));

    const textoCompleto = d.campos.map((c) => `${c.columna}: ${c.valor}`).join("\n");
    partes.push(el("div", { class: "pie-detalle" },
      el("button", { class: "boton", type: "button", text: "📋 Copiar todo el detalle", onclick: (ev) => copiar(textoCompleto, "Detalle copiado.", ev.currentTarget) }),
      el("button", { class: "boton boton-principal", type: "button", text: "Cerrar", onclick: cerrarDetalle })));

    cuerpoDetalle.replaceChildren(...partes);
    dialogo.scrollTop = 0;
  }

  // ------------------------------------------------------------------ detalle de una obligación
  // La fila completa del crédito en la hoja de su línea, presentada como el detalle de un
  // pago: estado arriba, resumen, enlaces y todos los campos con su botón de copiar.
  function buscarCampo(campos, ...palabras) {
    const c = (campos || []).find((x) => palabras.every((p) => x.columna.toUpperCase().includes(p)));
    return c ? c.valor : null;
  }

  // ------------------------------------------------------------------ colores de las líneas
  // Los mismos que pone el formato condicional de las hojas de las líneas de crédito.
  // La fila va en rojo o verde según «ESTADO: MORA/DIA»: esa es la columna que manda, no
  // «ESTADO PAGO AUTOMATICO», que en varias hojas dice «al día» con la fila en rojo.
  const sinTildes = (s) => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").trim().toUpperCase();

  function estadoCredito(e) {
    // Seguro de Vida: su columna «ESTADO» (AL DIA / EN MORA) manda.
    const propio = sinTildes(e.estado_seguro);
    if (/MORA/.test(propio)) return { mora: true, texto: "En mora" };
    if (/DIA/.test(propio)) return { mora: false, texto: "Al día" };
    const valor = buscarCampo(e.campos, "MORA/DIA") || buscarCampo(e.campos, "ESTADO PAGO AUTOMATICO") || "";
    const v = sinTildes(valor);
    if (/MORA/.test(v) || (!v && e.en_mora === true)) return { mora: true, texto: "En mora" };
    if (/DIA/.test(v) || (!v && e.en_mora === false)) return { mora: false, texto: "Al día" };
    return { mora: null, texto: "Activo" };
  }

  // Columna «OBSERVACIÓN (Activos/Inactivos)»: cada novedad con su color en la hoja.
  const NOVEDADES_CREDITO = {
    "PAZ Y SALVO": ["#F1C232", "#1f1f1f"],
    "ACUERDO DE PAGO": ["#0B5394", "#fff"],
    "REFINANCIACION": ["#A2C4C9", "#1f1f1f"],
    "RETANQUEO": ["#F9CB9C", "#1f1f1f"],
    "AMPLIACION": ["#8E7CC3", "#1f1f1f"],
    "DESCUENTO DE ANTICIPO": ["#990000", "#fff"],
    "AUXILIO DE RETIRO MINISTERIO": ["#274E13", "#fff"],
  };

  function etiquetasCredito(e) {
    const etiquetas = [];
    const novedad = sinTildes(e.observacion_estado);
    const color = NOVEDADES_CREDITO[novedad];
    if (color) {
      etiquetas.push(el("span", { class: "etiqueta-hoja", style: `background:${color[0]};color:${color[1]}`,
        text: e.observacion_estado, title: "Observación en la hoja de la línea" }));
    }
    // «PENDIENTES AREA CARTERA» = LLAMAR: en la hoja, la celda de al lado va en morado.
    if (sinTildes(buscarCampo(e.campos, "PENDIENTES AREA CARTERA")) === "LLAMAR") {
      etiquetas.push(el("span", { class: "etiqueta-hoja", style: "background:#B4A7D6;color:#1f1f1f",
        text: "📞 Llamar", title: "Pendiente del área de Cartera" }));
    }
    return etiquetas;
  }

  // origen: la tarjeta que se tocó, desde donde crece la ventana (ver mostrarDialogo).
  function abrirObligacion(nombreLinea, e, origen) {
    const desdePago = dialogo.open && ultimoDetalle ? ultimoDetalle : null;
    if (!dialogo.open) {
      pintarObligacion(nombreLinea, e, null);
      mostrarDialogo(origen);
      return;
    }
    pintarObligacion(nombreLinea, e, desdePago);
  }

  function pintarObligacion(nombreLinea, e, desdePago) {
    $("#detalle-titulo").textContent = "Detalle de la obligación";

    const partes = [el("p", { class: "fuente-detalle", text: "💳 " + nombreLinea })];

    // Al día / en mora, como lo marca la hoja de la línea.
    const estado = estadoCredito(e);
    partes.push(el("div", { class: "estado-pago " + (estado.mora ? "estado-mora" : "estado-activo") },
      `${estado.mora ? "🔴" : "🟢"} Crédito activo${estado.mora !== null ? " · " + estado.texto : ""}`));
    const etiquetas = etiquetasCredito(e);
    if (etiquetas.length) partes.push(el("div", { class: "etiquetas-credito" }, ...etiquetas));

    const descripcion = [e.congregacion, e.cco ? "CCO " + e.cco : null, e.distrito ? "Distrito " + e.distrito : null].filter(Boolean);
    const cabecera = el("div", { class: "tarjeta" },
      el("h3", { text: "📄 Obligación" }),
      el("p", null, el("strong", { text: e.tipo_credito || nombreLinea })),
      descripcion.length ? el("p", { class: "gris", text: descripcion.join("  ·  ") }) : null,
      e.nombre ? el("p", { class: "gris", text: "👤 " + e.nombre }) : null);
    const enlaces = el("div", { class: "fila-flex" });
    if (e.link_registro) enlaces.append(enlaceHoja("🔗 Último registro", e.link_registro));
    if (e.link_obligacion && e.link_obligacion !== e.link_registro) enlaces.append(enlaceHoja("🔗 Ver obligación", e.link_obligacion));
    if (enlaces.childElementCount) cabecera.append(enlaces);
    partes.push(cabecera);

    const resumen = [
      [e.saldo_actual ? "Saldo actual" : etiquetaColumna(e.columna_saldo, "Saldo actual"),
        e.saldo_actual ? "$ " + e.saldo_actual : (e.saldo ? "$ " + e.saldo : null)],
      ["Última consignación registrada", e.fecha_ultimo_pago],
      ["Cuota mes cancelado", e.mes_ultimo_pago],
      ["Última cuota paga", buscarCampo(e.campos, "ULTIMA CUOTA PAGA")],
      ["Altura", buscarCampo(e.campos, "ALTURA")],
      ["Observación", e.observacion_estado],
      ["Estado", e.estado_seguro],
      ["Mes que se encuentra", e.mes_encuentra],
      [etiquetaColumna(e.columna_tarifa, "Tarifa"), e.tarifa ? "$ " + e.tarifa : null],
      ["Meses en mora", e.meses_mora],
    ].filter(([, v]) => v);
    if (resumen.length) {
      partes.push(el("dl", { class: "credito-datos obligacion-resumen" },
        ...resumen.map(([etiqueta, valor]) => el("div", null, el("dt", { text: etiqueta }), el("dd", { text: valor })))));
    }

    const campos = e.campos || [];
    partes.push(el("div", null,
      el("h3", { class: "gris", style: "margin:4px 0 8px;font-size:13px", text: `Todos los campos de la hoja · ${campos.length}` }),
      pintarCampos(campos)));

    const textoCompleto = [`${nombreLinea}`, ...campos.map((c) => `${c.columna}: ${c.valor}`)].join("\n");
    partes.push(el("div", { class: "pie-detalle" },
      desdePago ? el("button", { class: "boton", type: "button", text: "← Volver al pago", onclick: () => pintarDetalle(desdePago) }) : null,
      el("button", { class: "boton", type: "button", text: "📋 Copiar todo", onclick: (ev) => copiar(textoCompleto, "Obligación copiada.", ev.currentTarget) }),
      el("button", { class: "boton boton-principal", type: "button", text: "Cerrar", onclick: cerrarDetalle })));

    cuerpoDetalle.replaceChildren(...partes);
    dialogo.scrollTop = 0;
  }

  // El chat de WhatsApp con un mensaje ya escrito: se abre en WhatsApp para revisarlo y
  // enviarlo (o cambiarlo); nada sale solo.
  function botonWhatsapp(enlace, mensaje) {
    const href = mensaje ? `${enlace}?text=${encodeURIComponent(mensaje)}` : enlace;
    return el("a", { class: "boton boton-whatsapp boton-chico", href, target: "_blank", rel: "noopener noreferrer",
      title: mensaje ? "Abre el chat con un mensaje listo para revisar y enviar" : "Abrir el chat de WhatsApp de esta persona", text: "💬 WhatsApp" });
  }

  const anotarAlTocar = (nodo, accion, cedula) => { nodo.addEventListener("click", () => anotarAccion(accion, cedula)); return nodo; };

  // "PÉREZ GÓMEZ ANÍBAL" -> "Pérez Gómez Aníbal".
  const nombrePropio = (texto) => String(texto || "").toLowerCase().replace(/(^|[\s'-])(\p{L})/gu, (_, a, b) => a + b.toUpperCase()).trim();

  function mensajeAsociado(a, creditos) {
    const enMora = creditos.filter((x) => x.estado.mora);
    const partes = [`Hola, ${nombrePropio(a.nombre) || "buen día"}. Le saludamos del área de Cartera.`];
    if (enMora.length) {
      partes.push(enMora.length === 1 ? "Según nuestros registros, tiene una obligación pendiente:" : `Según nuestros registros, tiene ${enMora.length} obligaciones pendientes:`);
      for (const x of enMora) {
        const saldo = x.e.saldo_actual || x.e.saldo;
        const datos = [saldo ? `saldo ${conPesos(saldo)}` : null, x.e.meses_mora ? `${x.e.meses_mora} ${x.e.meses_mora === "1" ? "mes" : "meses"} en mora` : null].filter(Boolean);
        partes.push(`• ${x.e.tipo_credito && x.e.tipo_credito !== x.linea ? x.e.tipo_credito : x.linea}${datos.length ? ": " + datos.join(", ") : ""}`);
      }
      partes.push("Quedamos atentos para ayudarle a ponerse al día.");
    } else {
      partes.push("Quedamos atentos a cualquier inquietud.");
    }
    return partes.join("\n");
  }

  function mensajePago(d) {
    // Exacto: «NOMBRE / TIPO» también contiene la palabra.
    const campoNombre = (d.campos || []).find((c) => c.columna.trim().toUpperCase() === "NOMBRE");
    const nombre = nombrePropio(campoNombre ? campoNombre.valor : "");
    const fecha = buscarCampo(d.campos, "FECHA");
    const valor = buscarCampo(d.campos, "VALOR");
    const sobre = [fecha ? `del ${fecha}` : null, valor ? `por ${conPesos(valor)}` : null].filter(Boolean).join(" ");
    return `Hola${nombre && !/^#/.test(nombre) ? ", " + nombre : ""}. Le saludamos del área de Cartera.\n`
      + `Le escribimos sobre su pago${sobre ? " " + sobre : ""}. Quedamos atentos.`;
  }

  // "Pérez Gómez Aníbal" -> "PG".
  const iniciales = (nombre) => String(nombre || "?").trim().split(/\s+/).slice(0, 2).map((p) => p.charAt(0).toUpperCase()).join("") || "?";

  // '15/07/2026' o '2026-07-15' -> Date (o null).
  function aFecha(texto) {
    let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(texto || "");
    if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(texto || "");
    return m ? new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1])) : null;
  }
  const fechaCorta = (f) => `${String(f.getDate()).padStart(2, "0")} ${MESES_CORTOS[f.getMonth()]} ${f.getFullYear()}`;

  // Pagos de los últimos 12 meses (hasta el mes del último pago): una columna por mes. Tocar
  // un mes con pagos llama alElegir(clave 'aaaa-mm'); el nodo trae marcarMes(clave o null)
  // para resaltar el elegido.
  function graficoPagos(pagos, alElegir) {
    const conFecha = pagos.filter((p) => p.fecha && p.valor !== null);
    if (!conFecha.length) return null;
    const ultimo = aFecha(conFecha[0].fecha);
    const meses = [];
    for (let i = 11; i >= 0; i--) {
      const f = new Date(ultimo.getFullYear(), ultimo.getMonth() - i, 1);
      meses.push({ clave: `${f.getFullYear()}-${String(f.getMonth() + 1).padStart(2, "0")}`, suma: 0, n: 0 });
    }
    const porClave = Object.fromEntries(meses.map((m) => [m.clave, m]));
    for (const p of conFecha) {
      const m = porClave[p.fecha.slice(0, 7)];
      if (m) { m.suma += p.valor; m.n += 1; }
    }
    const tope = topeRedondo(Math.max(1, ...meses.map((m) => m.suma)));
    const total = meses.reduce((s, m) => s + m.suma, 0);
    const marco = el("div", { class: "tb-columnas-marco ficha-columnas" },
      el("div", { class: "tb-eje", "aria-hidden": "true" },
        ...[1, 0.5, 0].map((f) => el("span", { style: `bottom:${f * 100}%` }, el("em", { text: f ? pesosCortos(tope * f) : "0" })))),
      el("div", { class: "tb-columnas", role: "list" }, ...meses.map((m, i) => {
        const tip = `${nombreMes(m.clave, true)}\n${m.n ? `${m.n} pago${m.n === 1 ? "" : "s"} · ${pesos(m.suma)}\nToca para ver sus pagos` : "Sin pagos"}`;
        const anioCambia = i === 0 || meses[i - 1].clave.slice(0, 4) !== m.clave.slice(0, 4);
        const partes = [
          el("span", { class: "tb-pila", style: `height:${(m.suma / tope) * 100}%` }, m.suma ? el("span", { style: "flex:1;background:var(--g-acento)" }) : null),
          el("span", { class: "tb-mes" + ((meses.length - 1 - i) % 3 ? " tb-mes-menor" : ""), text: nombreMes(m.clave) + (anioCambia ? " " + m.clave.slice(2, 4) : "") })];
        // --i: las columnas crecen una tras otra (ver «gráficos vivos» en estilos.css).
        return m.n
          ? el("button", { type: "button", class: "tb-columna", role: "listitem", "data-mes": m.clave, "data-tip": tip,
              "aria-label": tip.replace(/\n/g, ". "), style: `--i:${i}`, onclick: () => alElegir && alElegir(m.clave) }, ...partes)
          : el("span", { class: "tb-columna tb-columna-vacia", role: "listitem", tabindex: "0", "data-tip": tip, "aria-label": tip.replace("\n", ": "), style: `--i:${i}` }, ...partes);
      })));
    const nodo = el("div", { class: "ficha-grafico" },
      el("div", { class: "ficha-subtitulo" }, el("span", { text: "Pagos de los últimos 12 meses" }), el("strong", { text: pesos(total) })),
      marco);
    nodo.marcarMes = (clave) => {
      marco.classList.toggle("con-mes", Boolean(clave));
      for (const c of marco.querySelectorAll("[data-mes]")) {
        c.classList.toggle("tb-columna-activa", c.dataset.mes === clave);
        c.setAttribute("aria-pressed", String(c.dataset.mes === clave));
      }
    };
    return nodo;
  }

  // Línea de tiempo: cada pago (con su estado y las notas de la gestión) y el último pago
  // registrado en cada crédito, del más reciente al más viejo. El nodo trae filtrarMes(clave
  // o null): con un mes, solo los movimientos de ese mes (lo pide el gráfico de pagos);
  // alQuitarMes se llama cuando se quita el filtro desde aquí.
  const MOVIMIENTOS_VISIBLES = 6;
  function lineaDeTiempo(pagos, creditos, alQuitarMes) {
    const eventos = pagos.map((p) => ({ fecha: aFecha(p.fecha), pago: p }));
    for (const x of creditos) {
      const f = aFecha(x.e.fecha_ultimo_pago);
      if (f) eventos.push({ fecha: f, credito: x });
    }
    if (!eventos.length) return null;
    eventos.sort((a, b) => (b.fecha ? b.fecha.getTime() : 0) - (a.fecha ? a.fecha.getTime() : 0));

    const item = (ev) => {
      if (ev.credito) {
        const x = ev.credito;
        return el("li", { class: "tl-item tl-credito" },
          el("span", { class: "tl-punto", "aria-hidden": "true" }),
          el("time", { text: ev.fecha ? fechaCorta(ev.fecha) : "Sin fecha" }),
          el("div", { class: "tl-cuerpo" },
            el("strong", { text: `💳 Último pago registrado en ${x.linea}` }),
            x.e.tipo_credito && x.e.tipo_credito !== x.linea ? el("span", { class: "gris", text: x.e.tipo_credito }) : null));
      }
      const p = ev.pago;
      const notas = [
        p.rws ? ["Recibo (RWS)", p.rws] : null,
        p.nota_cartera ? ["Nota de Cartera", p.nota_cartera] : null,
        p.nota_recaudo ? ["Nota de Recaudo", p.nota_recaudo] : null,
      ].filter(Boolean);
      const li = el("li", { class: "tl-item" + (p.e ? " tl-" + p.e : "") },
        el("span", { class: "tl-punto", "aria-hidden": "true", style: `background:${colorEstado(p.e || "sin")}` }),
        el("time", { text: ev.fecha ? fechaCorta(ev.fecha) : "Sin fecha" }),
        el("button", { type: "button", class: "tl-cuerpo tl-pago", title: "Ver el detalle de este pago",
          onclick: (ev) => abrirDetalleDe(`/api/tabla/detalle/${p.p}`, ev.currentTarget) },
          el("span", { class: "tl-linea1" },
            el("strong", { text: p.valor !== null ? pesos(p.valor) : "Pago" }),
            el("span", { class: "tl-estado", text: NOMBRES_ESTADO[p.e || "sin"] })),
          el("span", { class: "gris", text: [p.detalle, p.banco].filter(Boolean).join(" · ") }),
          ...notas.map(([etiqueta, texto]) => el("span", { class: "tl-nota" }, el("em", { text: etiqueta + ": " }), texto))));
      li.evento = ev;
      return li;
    };

    // --i: los movimientos entran uno tras otro (ver «gráficos vivos» en estilos.css).
    const items = (lista) => lista.map((ev, i) => { const li = item(ev); li.style.setProperty("--i", Math.min(i, 12)); return li; });
    const claveMes = (f) => (f ? `${f.getFullYear()}-${String(f.getMonth() + 1).padStart(2, "0")}` : "");
    const lista = el("ol", { class: "tl-lista" });
    const resumen = el("strong");
    const pie = el("div");
    const nodo = el("div", { class: "ficha-tiempo" },
      el("div", { class: "ficha-subtitulo" }, el("span", { text: "Línea de tiempo" }), resumen), lista, pie);

    nodo.filtrarMes = (clave) => {
      const delMes = clave ? eventos.filter((ev) => claveMes(ev.fecha) === clave) : eventos;
      if (clave) {
        const n = delMes.filter((ev) => ev.pago).length;
        resumen.replaceChildren(el("span", { class: "tl-filtro" },
          `${nombreMes(clave, true)} · ${n} pago${n === 1 ? "" : "s"}`,
          el("button", { type: "button", class: "tl-filtro-quitar", title: "Ver todos los movimientos", "aria-label": "Ver todos los movimientos", text: "✕",
            onclick: () => { nodo.filtrarMes(null); if (alQuitarMes) alQuitarMes(); } })));
        lista.replaceChildren(...items(delMes));
        pie.replaceChildren();
        return;
      }
      resumen.replaceChildren(`${pagos.length} pago${pagos.length === 1 ? "" : "s"} en Extractos`);
      lista.replaceChildren(...items(eventos.slice(0, MOVIMIENTOS_VISIBLES)));
      pie.replaceChildren(eventos.length > MOVIMIENTOS_VISIBLES
        ? el("button", { type: "button", class: "boton boton-chico tl-mas", text: `Ver los ${eventos.length} movimientos`,
            onclick: (ev) => { lista.replaceChildren(...items(eventos)); ev.currentTarget.remove(); } })
        : "");
    };
    // Tras sincronizar: los mismos pagos, con su estado y sus notas al día, en su lugar (el
    // mes elegido y lo desplegado siguen igual). Si llegaron o se fueron pagos devuelve
    // false sin tocar nada: entonces se repinta la ficha entera.
    nodo.ponerAlDia = (nuevos) => {
      const llave = (p) => [p.fecha, p.valor, p.tipo, p.detalle, p.banco].join("\u001f");
      if (nuevos.length !== pagos.length) return false;
      const libres = new Map();
      for (const p of nuevos) {
        if (!libres.has(llave(p))) libres.set(llave(p), []);
        libres.get(llave(p)).push(p);
      }
      const pares = [];
      for (const p of pagos) {
        const n = (libres.get(llave(p)) || []).shift();
        if (!n) return false;
        pares.push([p, n]);
      }
      const cambiados = new Set();
      for (const [p, n] of pares) {
        if (p.e !== n.e || p.rws !== n.rws || p.nota_cartera !== n.nota_cartera || p.nota_recaudo !== n.nota_recaudo) cambiados.add(p);
        Object.assign(p, n);   // el mismo objeto que usan los eventos: lo que se pinte después ya sale al día
      }
      for (const li of lista.querySelectorAll(".tl-item")) {
        if (!li.evento || !cambiados.has(li.evento.pago)) continue;
        const nuevo = item(li.evento);
        nuevo.style.cssText = li.style.cssText;
        nuevo.classList.add("quieto");
        li.replaceWith(nuevo);
      }
      return true;
    };
    // Para imprimir la ficha: todos los movimientos, sin filtro de mes.
    nodo.mostrarTodo = () => {
      nodo.filtrarMes(null);
      if (alQuitarMes) alQuitarMes();
      lista.replaceChildren(...items(eventos));
      pie.replaceChildren();
    };
    nodo.filtrarMes(null);
    return nodo;
  }

  function pintarAsociado(a) {
    const pagos = a.pagos || [];
    // Primero los créditos en mora (lo que hay que gestionar), después los demás; dentro de
    // cada grupo, en el orden de las líneas.
    const todos = creditosDe(a);

    const datosClave = [
      ["🪪", "CC " + a.cedula],
      a.distrito ? ["📍", "Distrito " + a.distrito] : null,
      pagos.length ? ["🧾", `${pagos.length} pago${pagos.length === 1 ? "" : "s"}${pagos[0].fecha ? " · último " + fechaCorta(aFecha(pagos[0].fecha)) : ""}`] : null,
    ].filter(Boolean);
    const cabecera = el("div", { class: "asociado-cabecera" },
      el("span", { class: "asociado-avatar", "aria-hidden": "true", text: iniciales(a.nombre) }),
      el("div", { class: "asociado-nombre" },
        el("strong", { text: a.nombre || "Asociado" }),
        el("div", { class: "asociado-chips" }, ...datosClave.map(([icono, texto]) => el("span", { class: "chip-dato" }, el("span", { class: "chip-icono", "aria-hidden": "true", text: icono }), texto)))),
      // A la vista, lo que se hace con cada persona: la interacción, WhatsApp y llamar. Lo
      // demás (copiar cédula, imprimir, fijar, enlace) va en «⋯», que muestra si está fijada.
      el("div", { class: "asociado-acciones" },
        el("button", { class: "boton boton-principal boton-chico boton-interaccion", type: "button", text: "▶ Iniciar interacción",
          title: "Abre la app de interacciones de Corpentunida al lado, con la cédula ya copiada para pegarla (tecla I)",
          onclick: () => abrirInteraccion(a) }),
        a.whatsapp ? whatsappConPlantillas(a, todos) : null,
        el("button", { class: "boton boton-chico boton-llamar", type: "button", text: "📞 Llamar",
          title: "Modo llamada: nombre, celular y mora a la vista mientras llamas, y el resultado en un toque (tecla L)", onclick: () => abrirLlamada(a) }),
        botonMasAcciones(a)));

    const creditos = el("div", { class: "asociado-creditos" },
      ...todos.map((x) => pintarCredito(x.linea, x.e, true)));

    const enMora = todos.filter((x) => x.estado.mora).length;
    const alDia = todos.filter((x) => x.estado.mora === false).length;
    const titulo = a.total_creditos
      ? `💳 ${a.total_creditos} crédito${a.total_creditos === 1 ? "" : "s"} activo${a.total_creditos === 1 ? "" : "s"}`
      : "💳 Sin créditos activos en las líneas de crédito";
    // Barra de proporción: cuánto de lo que tiene la persona está en mora y cuánto al día.
    const barra = todos.length > 1 && (enMora || alDia)
      ? el("div", { class: "asociado-barra", role: "img", "aria-label": `${enMora} en mora y ${alDia} al día de ${todos.length}` },
          enMora ? el("span", { class: "barra-mora", style: `flex:${enMora}` }) : null,
          alDia ? el("span", { class: "barra-dia", style: `flex:${alDia}` }) : null,
          todos.length - enMora - alDia ? el("span", { class: "barra-otro", style: `flex:${todos.length - enMora - alDia}` }) : null)
      : null;
    // Solo se ven al imprimir la ficha (ver «ficha del asociado» en estilos.css).
    const ahora = new Date();
    const quien = (($(".usuario-nombre") || {}).textContent || "").trim();
    // Membrete: el logo de la empresa (letras blancas, «tu» y puntos dorados) sobre la franja
    // azul. La lupa de Axio, con sus tres puntos dorados, firma el pie.
    const logo = el("span", { class: "fi-logo", "aria-hidden": "true" });
    logo.innerHTML = '<svg viewBox="0 0 64 64"><defs><linearGradient id="fi-logo-g" x1="0" y1="0" x2="1" y2="1">'
      + '<stop offset="0" stop-color="#0B1A5C"/><stop offset=".55" stop-color="#1E3A8A"/><stop offset="1" stop-color="#2F7DF6"/></linearGradient></defs>'
      + '<rect width="64" height="64" rx="14" fill="url(#fi-logo-g)"/><circle cx="28" cy="28" r="13" fill="none" stroke="#fff" stroke-width="6"/>'
      + '<path d="M38 38l12 12" stroke="#fff" stroke-width="7" stroke-linecap="round"/><circle cx="41" cy="9" r="2.6" fill="#FCB400"/>'
      + '<circle cx="50" cy="13" r="4.5" fill="#FCB400"/><circle cx="55.5" cy="22" r="2.6" fill="#FCB400"/></svg>';
    // El logo de la empresa sale de la misma carpeta que el ícono de la página (en el
    // servidor /static/, en la versión de navegador estatico/).
    const icono = document.querySelector('link[rel="icon"]');
    const logoEmpresa = icono ? icono.href.replace(/icono\.svg.*$/, "corpentunida-blanco.png") : "";
    const membrete = el("div", { class: "ficha-impresion" },
      el("div", { class: "fi-marca" },
        logoEmpresa ? el("img", { class: "fi-empresa", src: logoEmpresa, alt: "Corpentunida" }) : el("strong", { text: "Corpentunida" }),
        el("span", { text: "Ficha del asociado" })),
      el("div", { class: "fi-meta" },
        el("span", { text: "Consultada el " + ahora.toLocaleDateString("es-CO", { day: "2-digit", month: "long", year: "numeric" }) }),
        el("span", { text: "a las " + ahora.toLocaleTimeString("es-CO", { hour: "2-digit", minute: "2-digit" }) }),
        quien ? el("span", { class: "fi-quien", text: "Por " + quien }) : null));
    const pie = el("div", { class: "ficha-pie" },
      el("span", { class: "fi-puntos", "aria-hidden": "true" }, el("i"), el("i"), el("i")),
      el("p", { text: "Documento de uso interno con datos personales protegidos por la Ley 1581 de 2012. No compartir fuera de la entidad." }),
      el("span", { class: "fi-firma" }, logo, el("strong", { text: "Axio" })));
    // Pagos por mes y línea de tiempo, lado a lado (uno debajo del otro en el celular). No van
    // en la ficha: pintarResultados los pone debajo de la tabla de los Extractos.
    // Tocar un mes del gráfico deja en la línea de tiempo solo los movimientos de ese mes.
    let mesElegido = null;
    const elegirMes = (clave) => {
      mesElegido = mesElegido === clave ? null : clave;
      if (tiempo) tiempo.filtrarMes(mesElegido);
      grafico.marcarMes(mesElegido);
    };
    const grafico = graficoPagos(pagos, elegirMes);
    const tiempo = lineaDeTiempo(pagos, todos, () => { mesElegido = null; if (grafico) grafico.marcarMes(null); });
    historiaAsociado = grafico || tiempo ? el("div", { class: "ficha-historia" }, grafico, tiempo) : null;
    // Los pagos de la persona tras sincronizar (ver ponerAlDiaResultados).
    a.ponerAlDiaPagos = (nuevos) => (tiempo ? tiempo.ponerAlDia(nuevos) : !nuevos.length);
    if (historiaAsociado) animarAlVer(historiaAsociado);
    // La persona en una frase, arriba de todo (ver fraseAsociado). Tras sincronizar se vuelve
    // a escribir con los pagos al día.
    let frase = fraseAsociado(todos, pagos);
    a.repintarFrase = () => { const nueva = fraseAsociado(todos, pagos); frase.replaceWith(nueva); frase = nueva; };
    // Notas y compromisos del equipo sobre la persona (ver «agenda del equipo»). Se repintan
    // solos cuando la agenda cambia.
    // Las notas, los compromisos y el historial («Qué se hizo») van en una ventana que se abre
    // desde «⋯» (ver «notas e historial de la persona»). En la ficha queda solo una línea de
    // aviso cuando hay algo que saber, y «⋯» lleva la cuenta como una notificación.
    const avisos = avisosPersona(a);
    a.repintarAgenda = () => {
      avisos.repintar();
      cabecera.querySelectorAll(".boton-fijar").forEach((b) => b.repintar());
      if (dialogoPersona.open && personaDialogo === a) pintarDialogoPersona();
    };
    // «Ana también está viendo a esta persona» (ver vigilarPresencia).
    const viendo = el("p", { class: "asociado-viendo", role: "status", hidden: true });
    a.nodoPresencia = viendo;
    return el("section", { class: "asociado" + (enMora ? " asociado-con-mora" : "") }, membrete, cabecera, viendo, frase, avisos,
      el("div", { class: "asociado-resumen" },
        el("h3", { class: "asociado-titulo" }, titulo),
        enMora ? el("span", { class: "asociado-mora", text: `🔴 ${enMora} en mora` }) : null,
        alDia && enMora ? el("span", { class: "asociado-dia", text: `🟢 ${alDia} al día` }) : null,
        barra),
      a.total_creditos ? creditos : null, pie);
  }

  // La persona en una frase, para entenderla de un vistazo antes de leer las tarjetas:
  // «En mora en Libre Inversión (3 meses) · al día en los otros 2 · última consignación hace
  // 12 días ($ 250.000) · 1 pago en gestión de Cartera». Sale de los mismos datos de la ficha.
  function fraseAsociado(todos, pagos) {
    const partes = [];
    const nombreCredito = (x) => (x.e.tipo_credito && x.e.tipo_credito !== x.linea ? nombrePropio(x.e.tipo_credito) : x.linea);
    const mora = todos.filter((x) => x.estado.mora);
    const dia = todos.filter((x) => x.estado.mora === false);
    if (!todos.length) {
      partes.push(["", "Sin créditos activos"]);
    } else if (mora.length) {
      const meses = (x) => { const n = parseInt(x.e.meses_mora, 10); return n > 0 ? ` (${plural(n, "mes", "meses")})` : ""; };
      const nombres = mora.slice(0, 2).map((x) => nombreCredito(x) + meses(x));
      const resto = mora.length - nombres.length;
      partes.push(["af-mora", `En mora en ${nombres.join(resto ? ", " : " y ")}${resto ? ` y ${resto} más` : ""}`]);
      if (dia.length) partes.push(["af-dia", dia.length === 1 ? "al día en el otro" : `al día en los otros ${dia.length}`]);
    } else if (dia.length) {
      partes.push(["af-dia", dia.length === 1 ? "Al día en su crédito" : `Al día en sus ${dia.length} créditos`]);
    } else {
      partes.push(["", plural(todos.length, "crédito activo", "créditos activos")]);
    }
    const ultimo = pagos.find((p) => p.fecha);
    if (ultimo) {
      const f = aFecha(ultimo.fecha);
      const dias = f ? Math.round((new Date().setHours(0, 0, 0, 0) - f.getTime()) / 86400000) : null;
      const cuando = dias === null ? "" : dias <= 0 ? "hoy" : dias === 1 ? "ayer" : dias < 60 ? `hace ${dias} días` : dias < 730 ? `hace ${Math.round(dias / 30.4)} meses` : `hace ${Math.round(dias / 365)} años`;
      partes.push([dias !== null && dias > 90 ? "af-ojo" : "", `última consignación ${cuando}${ultimo.valor ? ` (${pesos(ultimo.valor)})` : ""}`]);
    } else {
      partes.push(["af-ojo", "sin consignaciones en los Extractos"]);
    }
    const contar = (clave) => pagos.filter((p) => p.e === clave).length;
    const cartera = contar("gestion_cartera"), recaudo = contar("pendiente_recaudo"), referencia = contar("referencia_erronea");
    if (cartera) partes.push(["af-ojo", `${plural(cartera, "pago", "pagos")} en gestión de Cartera`]);
    if (recaudo) partes.push(["af-mora", `${plural(recaudo, "pago pendiente", "pagos pendientes")} de Recaudo`]);
    if (referencia) partes.push(["af-ojo", `${plural(referencia, "pago", "pagos")} con referencia no encontrada`]);
    const nodo = el("p", { class: "asociado-frase" },
      el("span", { class: "af-chispa", "aria-hidden": "true" }),
      ...partes.flatMap(([clase, texto], i) => [i ? el("span", { class: "af-sep", "aria-hidden": "true", text: " · " }) : null,
        el("span", { class: clase || null, text: texto })]).filter(Boolean));
    nodo.textoPlano = partes.map(([, t]) => t).join(", ");
    return nodo;
  }

  // ------------------------------------------------------------------ «⋯» de la ficha
  function botonMasAcciones(a) {
    const boton = el("button", { class: "boton boton-chico boton-mas-acciones boton-fijar", type: "button", "aria-haspopup": "menu",
      "aria-label": "Más acciones", title: "Más: notas y compromisos, qué se hizo, copiar cédula, imprimir ficha, fijar, enlace", text: "⋯",
      onclick: (ev) => { ev.stopPropagation(); abrirMasAcciones(boton, a); } });
    // Se llama igual que el botón de fijar de antes: repintarAgenda la marca al fijar o quitar,
    // y pone la cuenta de notas y compromisos pendientes (como una notificación).
    const cuenta = el("span", { class: "ma-cuenta", "aria-hidden": "true", hidden: true });
    boton.append(cuenta);
    boton.repintar = () => {
      boton.classList.toggle("fijada", estaFijado(a.cedula_limpia));
      const n = cuentaPersona(a.cedula_limpia);
      cuenta.hidden = !n;
      cuenta.textContent = n > 9 ? "9+" : String(n);
      boton.classList.toggle("con-cuenta", Boolean(n));
      boton.setAttribute("aria-label", n ? `Más acciones: ${plural(n, "nota o compromiso", "notas o compromisos")}` : "Más acciones");
    };
    boton.repintar();
    return boton;
  }

  function abrirMasAcciones(boton, a) {
    document.querySelectorAll(".menu-acciones").forEach((m) => m.remove());
    const fijada = estaFijado(a.cedula_limpia);
    const item = (icono, texto, atajo, hacer, cuenta) => el("button", { class: "menu-acciones-item", type: "button", role: "menuitem",
      onclick: () => { menu.hidePopover(); hacer(); } },
      el("span", { class: "ma-icono", "aria-hidden": "true", text: icono }), el("span", { text: texto }),
      cuenta ? el("span", { class: "ma-insignia", text: String(cuenta) }) : atajo ? el("kbd", { text: atajo }) : null);
    const notas = notasDe(a.cedula_limpia).length;
    const pendientes = compromisosDe(a.cedula_limpia).filter((c) => c.estado === "pendiente").length;
    const menu = el("div", { class: "menu-whatsapp menu-acciones", popover: "auto", role: "menu", "aria-label": "Más acciones" },
      item("📝", "Notas y compromisos", "", () => abrirDialogoPersona(a, "notas"), notas + pendientes),
      item("🕘", "Qué se hizo", "", () => abrirDialogoPersona(a, "historial")),
      el("hr", { class: "ma-separador", role: "separator" }),
      item("📋", "Copiar cédula", "", () => copiar(a.cedula_limpia, "Cédula copiada, lista para pegar en Siasoft.")),
      item("🖨️", "Imprimir ficha", "", imprimirFicha),
      item(fijada ? "★" : "☆", fijada ? "Quitar de fijados" : "Fijar (tenerla a mano)", "F", () => alternarFijado(a.cedula_limpia, a.nombre)),
      item("🔗", "Copiar enlace a la ficha", "", () => copiar(enlacePersona(a.cedula_limpia), "Enlace copiado: quien lo abra entra con su cuenta y llega a esta ficha.")));
    (boton.closest("dialog") || document.body).append(menu);
    menu.addEventListener("toggle", (e) => { if (e.newState === "closed") menu.remove(); });
    menu.addEventListener("keydown", (e) => {
      const items = [...menu.querySelectorAll(".menu-acciones-item")];
      const k = items.indexOf(document.activeElement);
      if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); items[(k + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length].focus(); }
    });
    menu.showPopover();
    const r = boton.getBoundingClientRect(), m = menu.getBoundingClientRect();
    menu.style.left = Math.max(8, Math.min(window.innerWidth - m.width - 8, r.right - m.width)) + "px";
    menu.style.top = (r.bottom + 6 + m.height > window.innerHeight - 8 ? Math.max(8, r.top - 6 - m.height) : r.bottom + 6) + "px";
    menu.querySelector(".menu-acciones-item").focus();
  }

  // ------------------------------------------------------------------ interacción en la app de Corpentunida
  // La app donde Cartera registra sus interacciones. Al abrirla se copia la cédula de la
  // persona, para pegarla en la app.
  //
  // HOY se abre en una ventana propia, acomodada a la derecha de la pantalla: su servidor
  // marca la sesión con SameSite=Lax y el navegador la bloquea si la app va dentro de otra
  // página (probado en Chrome: «SchemefulSameSiteLax»), así que no se podría iniciar sesión.
  // Cuando sistemas de Corpentunida ponga la sesión en SameSite=None (y limite con
  // frame-ancestors quién puede mostrarla), basta cambiar INTERACCION_DENTRO a true: se abre
  // en una ventana dentro de Axio, como las hojas de Google, que se reutiliza y no se recarga.
  const URL_INTERACCION = "https://app.corpentunida.org.co/interactions/create";   // directo a crear la interacción
  const INTERACCION_DENTRO = false;
  let ventanaInteraccion = null;

  function abrirInteraccionAparte() {
    const ancho = Math.round(Math.min(screen.availWidth * 0.5, 1100)), alto = screen.availHeight;
    const izquierda = (screen.availLeft || 0) + screen.availWidth - ancho;
    const w = window.open(URL_INTERACCION, "axio-interaccion", `popup,width=${ancho},height=${alto},left=${izquierda},top=${screen.availTop || 0}`);
    if (!w) { window.open(URL_INTERACCION, "_blank", "noopener"); return; }
    try { w.focus(); } catch (_) { /* otra página */ }
  }

  function crearVentanaInteraccion() {
    const titulo = el("div", { class: "vi-titulo" });
    const marco = el("iframe", { class: "vi-marco", title: "App de interacciones de Corpentunida", src: "about:blank",
      allow: "clipboard-read; clipboard-write", referrerpolicy: "strict-origin-when-cross-origin" });
    const cargando = el("div", { class: "vi-cargando", text: "⏳ Abriendo la app de interacciones…" });
    marco.addEventListener("load", () => { if (marco.src !== "about:blank") cargando.hidden = true; });
    const d = el("dialog", { class: "ventana-interaccion", "aria-label": "Interacción en la app de Corpentunida" },
      el("div", { class: "vi-cabecera" },
        el("span", { class: "vi-logo", "aria-hidden": "true", text: "🤝" }),
        titulo,
        el("button", { class: "boton boton-chico vi-cedula", type: "button", title: "Copiar la cédula otra vez",
          onclick: (ev) => d.persona && copiar(d.persona.cedula_limpia, "Cédula copiada: pégala en la app (Ctrl+V).", ev.currentTarget) }, "📋 Cédula"),
        el("button", { class: "boton boton-texto boton-icono", type: "button", title: "Recargar la app", "aria-label": "Recargar",
          text: "↻", onclick: () => { cargando.hidden = false; marco.src = URL_INTERACCION; } }),
        el("button", { class: "boton boton-chico", type: "button", title: "Si aquí no te deja entrar o se sale sola, ábrela en una ventana propia",
          text: "Abrir en ventana aparte ↗", onclick: () => { abrirInteraccionAparte(); d.close(); } }),
        el("button", { class: "boton boton-texto boton-icono", type: "button", title: "Maximizar / restaurar", "aria-label": "Maximizar o restaurar",
          text: "⤢", onclick: () => d.classList.toggle("maximizada") }),
        el("button", { class: "boton boton-texto boton-icono", type: "button", "aria-label": "Cerrar", title: "Cerrar (la sesión de la app sigue abierta)",
          text: "✕", onclick: () => d.close() })),
      el("div", { class: "vi-cuerpo" }, marco, cargando),
      el("p", { class: "vi-pie", text: "¿Te pide la clave una y otra vez o sale «Página expirada»? Usa «Abrir en ventana aparte ↗»." }));
    d.titulo = titulo; d.marco = marco; d.cargando = cargando;
    document.body.append(d);
    return d;
  }

  function abrirInteraccion(a) {
    if (!INTERACCION_DENTRO) {
      // Primero copiar (con Axio todavía al frente: el portapapeles lo exige) y luego abrir.
      copiar(a.cedula_limpia, "Cédula copiada: pégala en la app de interacciones (Ctrl+V).");
      abrirInteraccionAparte();
      anotarAccion({ tipo: "interaccion", texto: "🤝 Interacción en la app de Corpentunida" }, a.cedula_limpia);
      return;
    }
    const d = ventanaInteraccion || (ventanaInteraccion = crearVentanaInteraccion());
    d.persona = a;
    d.titulo.replaceChildren(el("strong", { text: "Interacción · " + (nombrePropio(a.nombre) || "Asociado") }), el("span", { text: "CC " + a.cedula }));
    if (d.marco.src === "about:blank" || !d.marco.src) { d.cargando.hidden = false; d.marco.src = URL_INTERACCION; }
    if (!d.open) d.showModal();
    copiar(a.cedula_limpia, "Cédula copiada: pégala en la app de interacciones (Ctrl+V).");
    anotarAccion({ tipo: "interaccion", texto: "🤝 Interacción en la app de Corpentunida" }, a.cedula_limpia);
  }

  // Al papel va solo la ficha: la persona y sus créditos, en una hoja. Los pagos por mes y la
  // línea de tiempo se quedan en pantalla.
  function imprimirFicha() {
    anotarAccion({ tipo: "ficha" });
    document.body.classList.add("imprimir-ficha");
    window.addEventListener("afterprint", () => document.body.classList.remove("imprimir-ficha"), { once: true });
    window.print();
  }

  // "$ 15,328,095" si es una cifra; "PAZ Y SALVO" tal cual (sin el signo de pesos delante).
  const conPesos = (v) => (v === null || v === undefined || v === "" ? null : /\d/.test(String(v)) ? "$ " + v : String(v));

  // Tarjeta de un crédito en el resumen de la persona: línea y estado arriba, el saldo en
  // grande, las demás cifras en casillas y los enlaces abajo. Todas iguales, también la del
  // Seguro de Vida (tarifa y saldo del mes en vez de saldo actual).
  function tarjetaCredito(nombreLinea, e) {
    const estado = estadoCredito(e);
    const etiquetas = etiquetasCredito(e);
    const descripcion = [e.congregacion, e.cco ? "CCO " + e.cco : null, e.distrito ? "Distrito " + e.distrito : null].filter(Boolean);
    const conDetalle = Boolean(e.campos && e.campos.length);
    const nodo = el("article", {
      class: "tarjeta-credito" + (estado.mora ? " credito-mora" : estado.mora === false ? " credito-dia" : "") + (conDetalle ? " credito-clic" : ""),
      role: conDetalle ? "button" : null, tabindex: conDetalle ? "0" : null,
      title: conDetalle ? "Ver la obligación completa" : null,
      onclick: conDetalle ? (ev) => abrirObligacion(nombreLinea, e, ev.currentTarget) : null,
      onkeydown: conDetalle ? (ev) => { if (ev.key === "Enter") abrirObligacion(nombreLinea, e, ev.currentTarget); } : null,
    });

    // filter(Boolean): append() de DOM escribiría «null» por cada parte que falta.
    nodo.append(...[
      el("div", { class: "tc-cabecera" },
        el("span", { class: "tc-linea", text: nombreLinea }),
        el("span", { class: "insignia" + (estado.mora ? " insignia-mora" : ""), text: (estado.mora ? "● " : "") + estado.texto.toUpperCase() })),
      el("strong", { class: "tc-titulo", text: e.tipo_credito && e.tipo_credito !== nombreLinea ? e.tipo_credito : (e.nombre || nombreLinea) }),
      descripcion.length ? el("span", { class: "tc-descripcion", text: descripcion.join("  ·  ") }) : null,
      etiquetas.length ? el("div", { class: "etiquetas-credito" }, ...etiquetas) : null,
    ].filter(Boolean));

    // La cifra principal: el saldo actual de la tabla, o el saldo del mes (Seguro de Vida).
    const saldo = e.saldo_actual ? ["Saldo actual", conPesos(e.saldo_actual)]
      : e.saldo ? [etiquetaColumna(e.columna_saldo, "Saldo"), conPesos(e.saldo)] : null;
    if (saldo) {
      const cifra = el("strong", { text: saldo[1] });
      nodo.append(el("div", { class: "tc-saldo" + (/\d/.test(saldo[1]) ? "" : " tc-saldo-texto") },
        el("span", { text: saldo[0] }), cifra));
      contarHasta(cifra, saldo[1]);
    }

    const datos = [
      ["Observación", e.observacion_estado],
      ["Última consignación registrada", e.fecha_ultimo_pago],
      ["Cuota mes cancelado", e.mes_ultimo_pago],
      ["Última cuota paga", buscarCampo(e.campos, "ULTIMA CUOTA PAGA")],
      ["Estado", e.estado_seguro],
      ["Mes que se encuentra", e.mes_encuentra],
      [etiquetaColumna(e.columna_tarifa, "Tarifa"), conPesos(e.tarifa)],
      ["Meses en mora", e.meses_mora, e.en_mora ? "dato-mora" : null],
    ].filter(([, v]) => v);
    if (datos.length) {
      nodo.append(el("dl", { class: "credito-datos tc-datos" },
        ...datos.map(([etiqueta, valor, clase]) => el("div", { class: clase }, el("dt", { text: etiqueta }), el("dd", { text: valor })))));
    }
    // La hoja la titula «OBSERVACION DIRECTIVOS (NO REPORTAR)»: es de uso interno.
    if (e.observacion_directivos) nodo.append(el("p", { class: "tc-nota", text: "📝 Directivos (no reportar): " + e.observacion_directivos }));
    if (e.observacion_general) nodo.append(el("p", { class: "tc-nota", text: "📝 General: " + e.observacion_general }));

    // Los enlaces no abren el detalle: solo su propia pestaña.
    const sinBurbuja = (ev) => ev.stopPropagation();
    const pie = el("div", { class: "tc-pie" });
    if (e.link_obligacion) pie.append(enlaceHoja("🔗 Ver obligación", e.link_obligacion, { onclick: sinBurbuja }));
    if (e.link_registro && e.link_registro !== e.link_obligacion) pie.append(enlaceHoja("🔗 Último registro", e.link_registro, { onclick: sinBurbuja }));
    if (conDetalle) pie.append(el("span", { class: "credito-ver", text: "Ver completa ›" }));
    if (pie.childElementCount) nodo.append(pie);
    return nodo;
  }

  // 'SALDO A AGOSTO 2026' -> 'Saldo a agosto 2026': el título de la hoja dice de qué mes es.
  function etiquetaColumna(titulo, porDefecto) {
    const t = String(titulo || "").replace(/\s+/g, " ").trim();
    return t ? t.charAt(0).toUpperCase() + t.slice(1).toLowerCase() : porDefecto;
  }

  function pintarCredito(nombreLinea, e, comoTarjeta) {
    if (comoTarjeta) return tarjetaCredito(nombreLinea, e);
    const descripcion = [];
    if (e.congregacion) descripcion.push(e.congregacion);
    if (e.cco) descripcion.push("CCO " + e.cco);
    if (e.distrito) descripcion.push("Distrito " + e.distrito);

    // Los enlaces no abren el detalle: solo su propia pestaña.
    const sinBurbuja = (ev) => ev.stopPropagation();
    const enlaces = el("div", { class: "credito-enlaces" });
    if (e.link_registro) {
      enlaces.append(enlaceHoja("🔗 Último registro", e.link_registro, { onclick: sinBurbuja }));
    }
    if (e.link_obligacion && e.link_obligacion !== e.link_registro) {
      enlaces.append(enlaceHoja("🔗 Ver obligación", e.link_obligacion, { onclick: sinBurbuja }));
    }

    const estado = estadoCredito(e);
    const etiquetas = etiquetasCredito(e);
    const fila = el("div", { class: "credito-cabecera" },
      el("span", { class: "insignia" + (estado.mora ? " insignia-mora" : ""), text: estado.texto.toUpperCase() }),
      el("div", { class: "credito-titulo" },
        el("strong", { text: nombreLinea + (e.tipo_credito && e.tipo_credito !== nombreLinea ? " · " + e.tipo_credito : "") }),
        descripcion.length ? el("span", { text: descripcion.join("  ·  ") }) : null,
        etiquetas.length ? el("div", { class: "etiquetas-credito" }, ...etiquetas) : null),
      enlaces.childElementCount ? enlaces : null);
    const conDetalle = Boolean(e.campos && e.campos.length);
    const nodo = el("div", {
      class: (comoTarjeta ? "credito credito-tarjeta" : "credito") + (estado.mora ? " credito-mora" : "") + (conDetalle ? " credito-clic" : ""),
      role: conDetalle ? "button" : null, tabindex: conDetalle ? "0" : null,
      title: conDetalle ? "Ver la obligación completa" : null,
      onclick: conDetalle ? (ev) => abrirObligacion(nombreLinea, e, ev.currentTarget) : null,
      onkeydown: conDetalle ? (ev) => { if (ev.key === "Enter") abrirObligacion(nombreLinea, e, ev.currentTarget); } : null,
    }, fila);

    // Resumen de la obligación: lo que se mira primero en la hoja de la línea.
    const datos = [
      ["Observación", e.observacion_estado],
      ["Última consignación registrada", e.fecha_ultimo_pago],
      ["Cuota mes cancelado", e.mes_ultimo_pago],
      ["Última cuota paga", buscarCampo(e.campos, "ULTIMA CUOTA PAGA")],
      ["Saldo actual", e.saldo_actual ? "$ " + e.saldo_actual : null],
    ].filter(([, v]) => v);
    if (datos.length) {
      nodo.append(el("dl", { class: "credito-datos" },
        ...datos.map(([etiqueta, valor]) => el("div", null, el("dt", { text: etiqueta }), el("dd", { text: valor })))));
    }

    if (e.tarifa || e.saldo || e.meses_mora || e.observacion_directivos || e.observacion_general) {
      const extra = el("div", { class: "extra" });
      const cifras = el("div", { class: "fila-flex" });
      if (e.tarifa) cifras.append(el("span", { text: `💵 ${etiquetaColumna(e.columna_tarifa, "Tarifa")}: ${e.tarifa}` }));
      if (e.saldo) cifras.append(el("span", { text: `💰 ${etiquetaColumna(e.columna_saldo, "Saldo")}: ${e.saldo}` }));
      if (e.meses_mora) cifras.append(el("span", { class: e.en_mora ? "mora-si" : "mora-no", text: "📅 Meses en mora: " + e.meses_mora }));
      extra.append(cifras);
      // La hoja la titula «OBSERVACION DIRECTIVOS (NO REPORTAR)»: es de uso interno.
      if (e.observacion_directivos) extra.append(el("em", { text: "📝 Directivos (no reportar): " + e.observacion_directivos }));
      if (e.observacion_general) extra.append(el("em", { text: "📝 General: " + e.observacion_general }));
      nodo.append(extra);
    }
    if (conDetalle) nodo.append(el("span", { class: "credito-ver", text: "Ver obligación completa ›" }));
    return nodo;
  }

  // ------------------------------------------------------------------ preferencias
  // Lo que se deja marcado (tablero, tabla, densidad) se recuerda en este navegador.
  function preferencia(clave) {
    try { return sessionStorage.getItem(clave) === "1"; } catch (_) { return false; }
  }
  function recordarPreferencia(clave, si) {
    try { si ? sessionStorage.setItem(clave, "1") : sessionStorage.removeItem(clave); } catch (_) { /* sin almacenamiento */ }
  }

  const unDecimal = new Intl.NumberFormat("es-CO", { maximumFractionDigits: 1 });
  const pesos = (n) => "$ " + formatoMiles.format(Math.round(n || 0));
  // Como se dice aquí: 2.939.700.000 -> "$ 2,9 mil M"; 489.600.000 -> "$ 489,6 M".
  const pesosCortos = (n) => {
    const a = Math.abs(n || 0);
    if (a >= 1e9) return `$ ${unDecimal.format(n / 1e9)} mil M`;
    if (a >= 1e6) return `$ ${unDecimal.format(n / 1e6)} M`;
    return pesos(n);
  };
  const porcentaje = (parte, total) => (total ? `${Math.round((parte / total) * 100)} %` : "0 %");
  const MESES_CORTOS = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];
  const MESES_LARGOS = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
  const nombreMes = (yyyymm, largo) => {
    const [a, m] = yyyymm.split("-").map(Number);
    return largo ? `${MESES_LARGOS[m - 1]} de ${a}` : MESES_CORTOS[m - 1];
  };
  // Un tope "redondo" para el eje: 7 -> 10, 2.340 -> 2.500.
  function topeRedondo(n) {
    if (n <= 0) return 1;
    const base = Math.pow(10, Math.floor(Math.log10(n)));
    for (const m of [1, 2, 2.5, 5, 10]) if (n <= m * base) return m * base;
    return 10 * base;
  }

  // ------------------------------------------------------------------ globo de información
  // Un solo globo para todos los gráficos: lo que diga data-tip (una línea por renglón) del
  // elemento bajo el mouse o con el foco. Los gráficos no se leen solo por color: cada marca
  // trae aquí su nombre y su cifra.
  const globo = el("div", { class: "globo-grafico", role: "tooltip", hidden: true });
  document.body.append(globo);
  function mostrarGlobo(objetivo, x, y) {
    const lineas = objetivo.dataset.tip.split("\n");
    globo.replaceChildren(el("strong", { text: lineas[0] }), ...lineas.slice(1).map((l) => el("span", { text: l })));
    globo.hidden = false;
    const r = globo.getBoundingClientRect();
    const izq = Math.min(window.innerWidth - r.width - 8, Math.max(8, x + 14));
    const arriba = y - r.height - 12 < 8 ? y + 18 : y - r.height - 12;
    globo.style.left = izq + "px";
    globo.style.top = arriba + "px";
  }
  document.addEventListener("pointermove", (ev) => {
    const objetivo = ev.target.closest && ev.target.closest("[data-tip]");
    if (objetivo) mostrarGlobo(objetivo, ev.clientX, ev.clientY);
    else if (!globo.hidden) globo.hidden = true;
  }, { passive: true });
  document.addEventListener("focusin", (ev) => {
    const objetivo = ev.target.closest && ev.target.closest("[data-tip]");
    if (!objetivo) { globo.hidden = true; return; }
    const r = objetivo.getBoundingClientRect();
    mostrarGlobo(objetivo, r.left + r.width / 2, r.top);
  });
  document.addEventListener("scroll", () => { globo.hidden = true; }, { passive: true, capture: true });

  // ------------------------------------------------------------------ tablero de cartera
  // Cómo va Cartera de un vistazo: pagos por estado, por mes y por distrito, y los créditos
  // de cada línea al día o en mora. Opcional, como la tabla: aparece con la casilla
  // «Tablero». Tocar un estado, un mes o un distrito abre la tabla de pagos ya filtrada.
  const CLAVE_VER_TABLERO = "axio.verTablero";
  // El orden en que se apilan: con él los vecinos se distinguen también con daltonismo.
  const ORDEN_ESTADOS = ["pendiente_recaudo", "sin", "gestion_cartera", "referencia_erronea", "ingresado"];
  const NOMBRES_ESTADO = { ...ESTADOS, sin: "Sin gestionar" };
  const colorEstado = (e) => `var(--g-${{ pendiente_recaudo: "pendiente", gestion_cartera: "cartera", referencia_erronea: "referencia", ingresado: "ingresado" }[e] || "sin"})`;
  const ventanaTablero = el("section", { class: "tablero", "aria-labelledby": "tb-titulo", hidden: true });
  $(".panel-busqueda").after(ventanaTablero);
  let firmaTablero = "";

  function marcarCasillaTablero() {
    const casilla = $("#ver-tablero");
    if (casilla) casilla.checked = !ventanaTablero.hidden;
  }

  function cabeceraTablero(hora) {
    return el("div", { class: "tb-barra" },
      el("div", { class: "tc-titulos" },
        el("h2", { id: "tb-titulo", text: "Tablero de cartera" }),
        el("span", { class: "tc-conteo", text: hora ? "Datos de " + haceCuanto(hora) : "" })),
      el("button", { class: "boton boton-texto boton-cerrar", type: "button", "aria-label": "Ocultar el tablero", title: "Ocultar el tablero", text: "✕", onclick: cerrarTablero }));
  }

  async function abrirTablero() {
    if (!ventanaTablero.hidden) return;
    recordarPreferencia(CLAVE_VER_TABLERO, true);
    ventanaTablero.hidden = false;
    marcarCasillaTablero();
    ventanaTablero.replaceChildren(cabeceraTablero(null),
      el("div", { class: "tb-cifras" }, ...[0, 1, 2, 3].map(() => el("div", { class: "tb-cifra esqueleto-bloque" }))),
      el("div", { class: "tb-rejilla" }, el("div", { class: "tb-tarjeta esqueleto-bloque esqueleto-alto" }), el("div", { class: "tb-tarjeta esqueleto-bloque esqueleto-alto" })));
    await cargarTablero();
  }

  // enSilencio: tras una sincronización, sin animaciones y sin mover la página.
  async function cargarTablero(enSilencio) {
    try {
      const { datos } = await apiJson("/api/tablero");
      if (ventanaTablero.hidden) return;
      firmaTablero = `${datos.version}|${datos.hora_lineas}|${datos.parcial}`;
      const y = window.scrollY;
      quieto = Boolean(enSilencio);
      try { pintarTablero(datos); } finally { quieto = false; }
      if (enSilencio) window.scrollTo({ top: y, behavior: "instant" });
    } catch (e) {
      if (!ventanaTablero.hidden) ventanaTablero.replaceChildren(cabeceraTablero(null), el("div", { class: "tc-nota" }, avisoError(e, () => cargarTablero())));
    }
  }

  // Al terminar de cargar las líneas (o tras «Refrescar»), el tablero se pone al día solo. Si
  // solo cambiaron los Extractos (una sincronización), en silencio.
  function refrescarTableroSiCambio(est) {
    const firma = `${est.matriz.version}|${est.lineas.hora}|${est.parcial}`;
    if (!firmaTablero || firma === firmaTablero || est.cargando) return;
    const resto = (f) => f.slice(f.indexOf("|"));
    const soloExtractos = resto(firma) === resto(firmaTablero);
    firmaTablero = firma;
    cargarTablero(soloExtractos);
  }

  function cerrarTablero() {
    if (ventanaTablero.hidden) return;
    ventanaTablero.hidden = true;
    ventanaTablero.replaceChildren();
    firmaTablero = "";
    recordarPreferencia(CLAVE_VER_TABLERO, false);
    marcarCasillaTablero();
  }

  // accion: la cifra es un botón que abre lo que cuenta (la tabla de pagos ya filtrada).
  function cifra(etiqueta, valor, detalle, clase, accion, titulo) {
    return el(accion ? "button" : "div", { class: "tb-cifra" + (clase ? " " + clase : "") + (accion ? " tb-cifra-boton" : ""),
      type: accion ? "button" : null, title: titulo, onclick: accion },
      el("span", { class: "tb-cifra-etiqueta", text: etiqueta }),
      el("strong", { class: "tb-cifra-valor", text: valor }),
      detalle ? el("span", { class: "tb-cifra-detalle", text: detalle }) : null);
  }

  // '2026-10-13' -> 'de hoy', 'de ayer' o 'del 18 sep'.
  function diaRelativo(iso) {
    const f = aFecha(iso);
    const hoy = new Date(); hoy.setHours(0, 0, 0, 0);
    const dias = Math.round((hoy - f) / 86400000);
    return dias === 0 ? "de hoy" : dias === 1 ? "de ayer" : `del ${f.getDate()} ${MESES_CORTOS[f.getMonth()]}`;
  }

  function tarjetaTablero(titulo, nota, ...contenido) {
    return el("article", { class: "tb-tarjeta" },
      el("header", { class: "tb-tarjeta-cabecera" }, el("h3", { text: titulo }), nota ? el("span", { text: nota }) : null),
      ...contenido);
  }

  function leyenda(claves, nombres) {
    return el("ul", { class: "tb-leyenda" },
      ...claves.map((k) => el("li", null, el("span", { class: "tb-muestra", style: `background:${colorEstado(k)}` }), nombres[k])));
  }

  function pintarTablero(d) {
    const x = d.extractos;
    const L = d.lineas || { lineas: [], mora_por_distrito: [] };
    const porEstado = Object.fromEntries(x.estados.map((e) => [e.e || "sin", e]));
    const pendientes = x.estados.filter((e) => e.e !== "ingresado");
    const nPendientes = pendientes.reduce((s, e) => s + e.n, 0);
    const sumaPendientes = pendientes.reduce((s, e) => s + e.suma, 0);
    const creditos = L.lineas.reduce((s, l) => s + l.n, 0);
    const enMora = L.lineas.reduce((s, l) => s + l.mora, 0);

    const u = x.ultimo_dia;
    const conFecha = x.col_fecha !== null && x.col_fecha !== undefined;
    const cifras = el("div", { class: "tb-cifras" },
      cifra("Pagos en Extractos", formatoMiles.format(x.total), pesosCortos(x.suma) + " en total"),
      // El último día con pagos: tocarlo abre esos pagos en la tabla.
      u && conFecha ? cifra(`Pagos ${diaRelativo(u.fecha)}`, formatoMiles.format(u.n), pesosCortos(u.suma), null,
        () => verPagosFiltrados({ [x.col_fecha]: { rango: { desde: u.fecha, hasta: u.fecha } } }), "Ver esos pagos en la tabla") : null,
      cifra("Por gestionar", formatoMiles.format(nPendientes), `${porcentaje(nPendientes, x.total)} de los pagos · ${pesosCortos(sumaPendientes)}`, null,
        () => verPagosFiltrados({ estado: { excluir: ["ingresado"] } }), "Ver los pagos que faltan por gestionar"),
      L.lineas.length ? cifra("Créditos activos", formatoMiles.format(creditos), `en ${L.lineas.length} línea${L.lineas.length === 1 ? "" : "s"} de crédito`) : null,
      L.lineas.length ? cifra("Créditos en mora", formatoMiles.format(enMora), `${porcentaje(enMora, creditos)} de los activos`, enMora ? "tb-cifra-alerta" : null) : null);

    // Pagos por estado: una fila por estado con su barra; tocarla abre esos pagos en la tabla.
    const ordenLista = ["pendiente_recaudo", "gestion_cartera", "referencia_erronea", "sin", "ingresado"];
    const maxEstado = Math.max(1, ...x.estados.map((e) => e.n));
    const estados = tarjetaTablero("Pagos por estado", "Toca uno para verlos en la tabla",
      el("div", { class: "tb-lista" }, ...ordenLista.map((k) => {
        const e = porEstado[k] || { n: 0, suma: 0 };
        return el("button", { type: "button", class: "tb-fila", disabled: !e.n,
          "data-tip": `${NOMBRES_ESTADO[k]}\n${formatoMiles.format(e.n)} pagos (${porcentaje(e.n, x.total)})\n${pesos(e.suma)}`,
          onclick: () => verPagosFiltrados({ estado: { valores: [k === "sin" ? "" : k] } }) },
          el("span", { class: "tb-fila-nombre" }, el("span", { class: "tb-muestra", style: `background:${colorEstado(k)}` }), NOMBRES_ESTADO[k]),
          el("span", { class: "tb-fila-n", text: formatoMiles.format(e.n) }),
          el("span", { class: "tb-fila-suma", text: pesosCortos(e.suma) }),
          el("span", { class: "tb-pista" }, el("span", { class: "tb-barra-h", style: `width:${(e.n / maxEstado) * 100}%;background:${colorEstado(k)}` })));
      })));

    // Pagos por mes: columnas apiladas por estado, con eje de cantidades.
    const meses = x.meses || [];
    const maxMes = topeRedondo(Math.max(1, ...meses.map((m) => Object.values(m.n).reduce((s, v) => s + v, 0))));
    const graficoMeses = meses.length ? el("div", { class: "tb-columnas-marco" },
      el("div", { class: "tb-eje", "aria-hidden": "true" },
        ...[1, 0.5, 0].map((f) => el("span", { style: `bottom:${f * 100}%` }, el("em", { text: formatoMiles.format(maxMes * f) })))),
      el("div", { class: "tb-columnas", role: "list" }, ...meses.map((m, i) => {
        const total = Object.values(m.n).reduce((s, v) => s + v, 0);
        const ultimoDia = new Date(Number(m.mes.slice(0, 4)), Number(m.mes.slice(5, 7)), 0).getDate();
        const tip = [nombreMes(m.mes, true), `${formatoMiles.format(total)} pagos · ${pesos(m.suma)}`,
          ...ORDEN_ESTADOS.slice().reverse().filter((k) => m.n[k]).map((k) => `${NOMBRES_ESTADO[k]}: ${formatoMiles.format(m.n[k])}`)].join("\n");
        const anioCambia = i === 0 || meses[i - 1].mes.slice(0, 4) !== m.mes.slice(0, 4);
        return el("button", { type: "button", class: "tb-columna", role: "listitem", "data-tip": tip,
          "aria-label": tip.replace(/\n/g, ". "), style: `--i:${i}`,
          onclick: () => x.col_fecha !== null && x.col_fecha !== undefined && verPagosFiltrados({ [x.col_fecha]: { rango: { desde: `${m.mes}-01`, hasta: `${m.mes}-${ultimoDia}` } } }) },
          el("span", { class: "tb-pila", style: `height:${(total / maxMes) * 100}%` },
            ...ORDEN_ESTADOS.filter((k) => m.n[k]).map((k) => el("span", { style: `flex:${m.n[k]};background:${colorEstado(k)}` }))),
          el("span", { class: "tb-mes" + (meses.length > 6 && (meses.length - 1 - i) % 3 ? " tb-mes-menor" : ""), text: nombreMes(m.mes) + (anioCambia ? " " + m.mes.slice(2, 4) : "") }));
      }))) : el("p", { class: "gris", text: "Los Extractos no traen una columna de fecha que se pueda leer." });
    const porMes = tarjetaTablero("Pagos por mes", meses.length ? `Últimos ${meses.length} meses · toca uno para verlo` : null,
      leyenda(ORDEN_ESTADOS.slice().reverse(), NOMBRES_ESTADO), graficoMeses);

    // Distritos con más pagos por gestionar.
    const maxDistrito = Math.max(1, ...(x.distritos || []).map((r) => r.pendientes));
    const distritos = tarjetaTablero("Distritos con más pagos por gestionar", "Toca uno para verlos",
      (x.distritos || []).length ? el("div", { class: "tb-lista" }, ...x.distritos.map((r) => el("button", {
        type: "button", class: "tb-fila tb-fila-barra",
        "data-tip": `Distrito ${r.distrito}\n${formatoMiles.format(r.pendientes)} por gestionar de ${formatoMiles.format(r.n)} pagos\n${pesos(r.suma)} en total`,
        onclick: () => verPagosFiltrados({ [x.col_distrito]: { valores: [r.distrito] }, estado: { excluir: ["ingresado"] } }) },
        el("span", { class: "tb-fila-nombre", text: "Distrito " + r.distrito }),
        el("span", { class: "tb-pista" }, el("span", { class: "tb-barra-h", style: `width:${(r.pendientes / maxDistrito) * 100}%;background:var(--g-acento)` })),
        el("span", { class: "tb-fila-n", text: `${formatoMiles.format(r.pendientes)} de ${formatoMiles.format(r.n)}` }))))
        : el("p", { class: "gris", text: "Los Extractos no traen columna de distrito." }));

    const tarjetas = [estados, porMes, distritos];

    // Líneas de crédito: al día / en mora / sin dato, y el saldo que suman.
    if (L.lineas.length) {
      const nombresCredito = { pendiente_recaudo: "En mora", ingresado: "Al día", sin: "Sin dato de mora" };
      tarjetas.push(tarjetaTablero("Líneas de crédito", d.parcial ? "⏳ Todavía se están cargando" : "Créditos activos",
        leyenda(["pendiente_recaudo", "ingresado", "sin"], nombresCredito),
        el("div", { class: "tb-lista" }, ...L.lineas.map((l) => {
          const sinDato = l.n - l.mora - l.dia;
          return el("div", { class: "tb-linea", tabindex: "0",
            "data-tip": `${l.linea}\n${formatoMiles.format(l.n)} créditos activos\nEn mora: ${formatoMiles.format(l.mora)} · Al día: ${formatoMiles.format(l.dia)}${sinDato ? ` · Sin dato: ${formatoMiles.format(sinDato)}` : ""}\nSaldo: ${pesos(l.saldo)}` },
            el("div", { class: "tb-linea-cabecera" },
              el("strong", { text: l.linea }),
              el("span", { text: `${formatoMiles.format(l.n)} activos${l.saldo ? " · " + pesosCortos(l.saldo) : ""}` })),
            el("div", { class: "tb-apilada", "aria-hidden": "true" },
              l.mora ? el("span", { style: `flex:${l.mora};background:var(--g-pendiente)` }) : null,
              l.dia ? el("span", { style: `flex:${l.dia};background:var(--g-ingresado)` }) : null,
              sinDato ? el("span", { style: `flex:${sinDato};background:var(--g-sin)` }) : null),
            el("span", { class: "tb-linea-pie", text: `${formatoMiles.format(l.mora)} en mora (${porcentaje(l.mora, l.n)}) · ${formatoMiles.format(l.dia)} al día` }));
        }))));
      if (L.mora_por_distrito.length) {
        const maxMora = Math.max(1, ...L.mora_por_distrito.map((r) => r.n));
        tarjetas.push(tarjetaTablero("Distritos con más créditos en mora", "Sumando todas las líneas",
          el("div", { class: "tb-lista" }, ...L.mora_por_distrito.map((r) => el("div", { class: "tb-fila tb-fila-barra", tabindex: "0",
            "data-tip": `Distrito ${r.distrito}\n${formatoMiles.format(r.n)} créditos en mora` },
            el("span", { class: "tb-fila-nombre", text: "Distrito " + r.distrito }),
            el("span", { class: "tb-pista" }, el("span", { class: "tb-barra-h", style: `width:${(r.n / maxMora) * 100}%;background:var(--g-pendiente)` })),
            el("span", { class: "tb-fila-n", text: formatoMiles.format(r.n) }))))));
      }
    }

    ventanaTablero.classList.toggle("quieto", quieto);
    ventanaTablero.replaceChildren(cabeceraTablero(d.hora), cifras, el("div", { class: "tb-rejilla" }, ...tarjetas));
    // Las cifras cuentan desde cero y los gráficos crecen al llegar a la pantalla.
    animarAlVer(cifras, () => {
      for (const v of cifras.querySelectorAll(".tb-cifra-valor")) {
        const n = Number(v.textContent.replace(/\D/g, ""));
        if (/^[\d.]+$/.test(v.textContent)) contarEntero(v, n);
      }
    });
    tarjetas.forEach((t) => animarAlVer(t));
  }

  // Abre la tabla de pagos con esos filtros (desde el tablero) y la trae a la vista.
  async function verPagosFiltrados(filtros) {
    if (ventanaTabla.hidden) await abrirTabla({ filtros });
    else { tc.filtros = filtros; tc.orden = null; await recargarTabla(); }
    ventanaTabla.scrollIntoView({ behavior: sinMovimiento() ? "auto" : "smooth", block: "start" });
  }

  // ------------------------------------------------------------------ tabla completa
  // Los Extractos enteros, tal cual la hoja, con un filtro en cada encabezado como en Google
  // Sheets o Excel: valores con casillas, buscar entre ellos y ordenar. Filtrar y ordenar lo
  // hace el servidor (/api/tabla); la página pide las filas por tramos a medida que se
  // desplaza y solo dibuja las que se ven, así que miles de pagos se recorren sin trabarse.
  // Es opcional: aparece debajo del buscador solo si se marca «Ver todos los pagos», y la
  // página recuerda (en este equipo) si se dejó marcada.
  const TRAMO_TABLA = 200;
  const SIN_ESTADO = "Sin gestionar";
  const CLAVE_VER_TABLA = "axio.verTabla";
  const CLAVE_COMPACTA = "axio.tablaCompacta";
  const CLAVE_VISTAS = "axio.vistasTabla";
  const ventanaTabla = el("section", { class: "tabla-completa", "aria-labelledby": "tc-titulo", hidden: true });
  ventanaTablero.after(ventanaTabla);
  const tc = {
    columnas: [], tipos: [], anchos: [], filtros: {}, orden: null, total: 0, filtradas: 0, hora: null,
    tramos: new Map(), pidiendo: new Set(), version: 0, altoFila: 34, pintada: "", menu: null,
  };

  const nombreColumna = (col) => (col === "estado" ? "Estado" : tc.columnas[col]);
  const textoValor = (col, v) => (col === "estado" ? (v ? ESTADOS[v] || v : SIN_ESTADO) : v === "" ? "(Vacías)" : v);

  function urlTabla(base, extra) {
    const p = new URLSearchParams(extra || {});
    if (Object.keys(tc.filtros).length) p.set("f", JSON.stringify(tc.filtros));
    if (tc.orden) p.set("orden", `${tc.orden.col}:${tc.orden.asc ? "asc" : "desc"}`);
    const q = p.toString();
    return q ? `${base}?${q}` : base;
  }

  function tablaPreferida() {
    try { return sessionStorage.getItem(CLAVE_VER_TABLA) === "1"; } catch (_) { return false; }
  }
  function recordarTabla(si) {
    try { si ? sessionStorage.setItem(CLAVE_VER_TABLA, "1") : sessionStorage.removeItem(CLAVE_VER_TABLA); } catch (_) { /* sin almacenamiento */ }
  }
  function marcarCasillaTabla() {
    const casilla = $("#ver-tabla");
    if (casilla) casilla.checked = !ventanaTabla.hidden;
  }

  function cerrarTabla() {
    if (ventanaTabla.hidden) return;
    cerrarMenuFiltro();
    tc.version++;
    tc.tramos.clear();
    ventanaTabla.hidden = true;
    ventanaTabla.replaceChildren();
    recordarTabla(false);
    marcarCasillaTabla();
  }

  // inicial: {filtros, orden} con que abre (desde el tablero o una vista guardada).
  async function abrirTabla(inicial) {
    if (!ventanaTabla.hidden) return;
    recordarTabla(true);
    tc.filtros = (inicial && inicial.filtros) || {};
    tc.orden = (inicial && inicial.orden) || null;
    tc.columnas = [];
    const compacta = preferencia(CLAVE_COMPACTA);
    ventanaTabla.classList.toggle("tc-compacta", compacta);
    ventanaTabla.replaceChildren(
      el("div", { class: "tc-barra" },
        el("div", { class: "tc-titulos" },
          el("h2", { id: "tc-titulo", text: "Extractos · todos los pagos" }),
          el("span", { class: "tc-conteo", "aria-live": "polite" })),
        el("button", { class: "boton boton-chico tc-quitar", type: "button", text: "Quitar filtros", hidden: true, onclick: quitarFiltros }),
        el("button", { class: "boton boton-chico tc-vistas", type: "button", text: "★ Vistas", "aria-haspopup": "true",
          title: "Guarda los filtros que usas seguido y vuelve a ellos con un clic", onclick: (ev) => { ev.stopPropagation(); abrirMenuVistas(ev.currentTarget); } }),
        el("button", { class: "boton boton-chico tc-densidad", type: "button", "aria-pressed": String(compacta),
          text: compacta ? "☰ Compacta" : "☰ Cómoda", title: "Cambia el alto de las filas: compacta muestra más pagos a la vez", onclick: cambiarDensidad }),
        el("button", { class: "boton boton-chico boton-exportar tc-exportar", type: "button", text: "Exportar a Excel",
          title: "Descarga lo que se ve: todas las filas filtradas, en este orden", onclick: exportarTabla }),
        el("button", { class: "boton boton-texto boton-cerrar", type: "button", "aria-label": "Ocultar la tabla", title: "Ocultar la tabla", text: "✕", onclick: cerrarTabla })),
      el("div", { class: "tc-chips", hidden: true }),
      el("div", { class: "tc-cuerpo", tabindex: "0" }, el("p", { class: "tc-nota", text: "Cargando los Extractos…" })));
    ventanaTabla.querySelector(".tc-cuerpo").addEventListener("scroll", programarPintado, { passive: true });
    ventanaTabla.hidden = false;
    marcarCasillaTabla();
    await recargarTabla(true);
  }

  // Escape cierra el menú del filtro abierto; un clic fuera de él, también.
  ventanaTabla.addEventListener("keydown", (ev) => { if (ev.key === "Escape" && tc.menu) { ev.preventDefault(); cerrarMenuFiltro(); } });
  document.addEventListener("pointerdown", (ev) => {
    if (tc.menu && !tc.menu.contains(ev.target) && !(ev.target instanceof Element && ev.target.closest(".tc-th, .tc-vistas"))) cerrarMenuFiltro();
  });
  window.addEventListener("resize", () => { if (!ventanaTabla.hidden) { cerrarMenuFiltro(); programarPintado(); } });

  // Con filtros u orden nuevos: se vuelve a pedir desde la primera fila.
  async function recargarTabla(primeraVez) {
    const version = ++tc.version;
    tc.tramos.clear();
    tc.pidiendo.clear();
    tc.pintada = "";
    const cuerpo = ventanaTabla.querySelector(".tc-cuerpo");
    try {
      const { datos } = await apiJson(urlTabla("/api/tabla", { desde: 0, cuantas: TRAMO_TABLA }));
      if (version !== tc.version) return;
      if (primeraVez) {
        tc.columnas = datos.columnas;
        tc.tipos = datos.tipos || [];
        tc.anchos = calcularAnchos(datos);
      }
      tc.total = datos.total;
      tc.filtradas = datos.filtradas;
      tc.hora = datos.hora;
      tc.tramos.set(0, datos.filas);
      if (primeraVez || !cuerpo.querySelector("table")) armarTabla();
      cuerpo.scrollTop = 0;
      pintarBarraTabla();
      pintarFilasTabla();
    } catch (e) {
      if (version !== tc.version) return;
      cuerpo.replaceChildren(el("div", { class: "tc-nota" }, avisoError(e, () => recargarTabla(primeraVez || !tc.columnas.length))));
    }
  }

  // Ancho de cada columna según su encabezado y las primeras filas, entre un mínimo y un
  // máximo; el texto más largo se ve completo al pasar el mouse. Se fija una vez, para que
  // las columnas no salten al filtrar o desplazarse.
  function calcularAnchos(datos) {
    return datos.columnas.map((nombre, j) => {
      let largo = Math.max(6, String(nombre).length * 0.92 + 3);
      for (const f of datos.filas.slice(0, 120)) largo = Math.max(largo, String(f.v[j] || "").length);
      return Math.round(Math.min(340, Math.max(76, largo * 7.4 + 30)));
    });
  }

  function armarTabla() {
    const cols = el("colgroup", null, el("col", { style: "width:46px" }), ...tc.anchos.map((a) => el("col", { style: `width:${a}px` })));
    const fila = el("tr", null, cabeceraFiltro("estado", ""));
    tc.columnas.forEach((nombre, j) => fila.append(cabeceraFiltro(j, nombre)));
    const ancho = tc.anchos.reduce((s, a) => s + a, 46);
    const tabla = el("table", { class: "tc-tabla", style: `width:${ancho}px` }, cols, el("thead", null, fila), el("tbody"));
    tabla.addEventListener("click", (ev) => {
      const tr = ev.target.closest("tbody tr[data-p]");
      if (tr) abrirDetalleDe(`/api/tabla/detalle/${tr.dataset.p}`, tr);
    });
    tabla.addEventListener("keydown", (ev) => {
      const tr = ev.target.closest("tbody tr[data-p]");
      if (tr && ev.key === "Enter") abrirDetalleDe(`/api/tabla/detalle/${tr.dataset.p}`, tr);
    });
    // El detalle se pide al pasar el mouse (ver «el detalle, pedido antes del clic»).
    tabla.addEventListener("pointerover", (ev) => {
      const tr = ev.target.closest("tbody tr[data-p]");
      if (tr && ev.pointerType === "mouse") precargarDetalle(`/api/tabla/detalle/${tr.dataset.p}`);
    });
    tabla.addEventListener("pointerdown", (ev) => {
      const tr = ev.target.closest("tbody tr[data-p]");
      if (tr) precargarDetalle(`/api/tabla/detalle/${tr.dataset.p}`, true);
    });
    ventanaTabla.querySelector(".tc-cuerpo").replaceChildren(tabla, el("p", { class: "tc-vacio", hidden: true }));
  }

  function cabeceraFiltro(col, nombre) {
    return el("th", { class: "tc-th", scope: "col", "data-col": String(col), title: col === "estado" ? "Filtrar por estado (color de la fila)" : `Filtrar u ordenar «${nombre}»`,
      onclick: (ev) => { ev.stopPropagation(); abrirMenuFiltro(col, ev.currentTarget); } },
      el("span", { class: "tc-th-nombre", text: col === "estado" ? "" : nombre }),
      el("span", { class: "tc-th-filtro", "aria-hidden": "true" }));
  }

  // Encabezados con filtro u orden marcados, conteo, chips de filtros y «Quitar filtros».
  function pintarBarraTabla() {
    const hay = Object.keys(tc.filtros).length;
    ventanaTabla.querySelector(".tc-conteo").textContent = hay
      ? `${formatoMiles.format(tc.filtradas)} de ${formatoMiles.format(tc.total)} pagos`
      : `${formatoMiles.format(tc.total)} pagos${tc.hora ? " · " + haceCuanto(tc.hora) : ""}`;
    ventanaTabla.querySelector(".tc-quitar").hidden = !hay;
    ventanaTabla.querySelectorAll(".tc-th").forEach((th) => {
      const col = th.dataset.col === "estado" ? "estado" : Number(th.dataset.col);
      th.classList.toggle("tc-filtrada", col in tc.filtros);
      const ordenada = tc.orden && tc.orden.col === col;
      if (ordenada) th.setAttribute("aria-sort", tc.orden.asc ? "ascending" : "descending");
      else th.removeAttribute("aria-sort");
    });
    const chips = ventanaTabla.querySelector(".tc-chips");
    chips.replaceChildren(...Object.entries(tc.filtros).map(([clave, f]) => {
      const col = clave === "estado" ? "estado" : Number(clave);
      const lista = f.valores || f.excluir || [];
      const que = f.rango ? textoRango(col, f.rango)
        : f.texto !== undefined ? `contiene «${f.texto}»`
        : f.valores ? (lista.length === 1 ? textoValor(col, lista[0]) : `${lista.length} valores`)
        : `sin ${lista.length === 1 ? "«" + textoValor(col, lista[0]) + "»" : lista.length + " valores"}`;
      return el("span", { class: "tc-chip" },
        el("button", { type: "button", class: "tc-chip-texto", title: "Cambiar este filtro", onclick: () => {
          const th = ventanaTabla.querySelector(`.tc-th[data-col="${clave}"]`);
          if (th) { th.scrollIntoView({ block: "nearest", inline: "nearest" }); abrirMenuFiltro(col, th); }
        } }, el("strong", { text: nombreColumna(col) + ": " }), que),
        el("button", { type: "button", class: "tc-chip-quitar", "aria-label": "Quitar el filtro de " + nombreColumna(col), text: "✕",
          onclick: () => { delete tc.filtros[clave]; recargarTabla(); } }));
    }));
    chips.hidden = !hay;
    const vacio = ventanaTabla.querySelector(".tc-vacio");
    if (vacio) {
      vacio.hidden = tc.filtradas > 0;
      vacio.replaceChildren("Ningún pago coincide con estos filtros. ",
        el("button", { type: "button", class: "boton boton-chico", text: "Quitar filtros", onclick: quitarFiltros }));
    }
  }

  function quitarFiltros() {
    tc.filtros = {};
    recargarTabla();
  }

  // '2026-07-01' -> '01/07/2026'; '500000' -> '$ 500.000' (en las columnas de plata).
  function textoRango(col, r) {
    const ver = (v) => {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
      if (m) return `${m[3]}/${m[2]}/${m[1]}`;
      const n = Number(String(v).replace(/[^\d-]/g, ""));
      return tc.tipos[col] === "numero" && String(v).trim() && isFinite(n) ? pesos(n) : v;
    };
    if (r.desde && r.hasta) return `de ${ver(r.desde)} a ${ver(r.hasta)}`;
    return r.desde ? `desde ${ver(r.desde)}` : `hasta ${ver(r.hasta)}`;
  }

  // ---- densidad: cómoda (34 px por fila) o compacta (26 px), recordada en este navegador
  function cambiarDensidad(ev) {
    const compacta = !ventanaTabla.classList.contains("tc-compacta");
    ventanaTabla.classList.toggle("tc-compacta", compacta);
    recordarPreferencia(CLAVE_COMPACTA, compacta);
    ev.currentTarget.textContent = compacta ? "☰ Compacta" : "☰ Cómoda";
    ev.currentTarget.setAttribute("aria-pressed", String(compacta));
    tc.pintada = "";
    programarPintado();
  }

  // ---- vistas guardadas: filtros y orden con un nombre, en este navegador (solo los
  // filtros, nunca datos de los pagos)
  function leerVistas() {
    try { const v = JSON.parse(sessionStorage.getItem(CLAVE_VISTAS)); return Array.isArray(v) ? v : []; } catch (_) { return []; }
  }
  function guardarVistas(lista) {
    try { sessionStorage.setItem(CLAVE_VISTAS, JSON.stringify(lista)); return true; } catch (_) { return false; }
  }

  function abrirMenuVistas(boton) {
    const yaAbierto = tc.menu && tc.menu.dataset.col === "vistas";
    cerrarMenuFiltro();
    if (yaAbierto) return;
    const vistas = leerVistas();
    const hayAlgo = Object.keys(tc.filtros).length || tc.orden;
    const nombre = el("input", { type: "text", class: "tc-busca", maxlength: "60", placeholder: "Nombre, p. ej. «Sin gestionar de julio»", "aria-label": "Nombre de la vista" });
    const guardar = el("button", { type: "button", class: "boton boton-principal boton-chico", text: "Guardar", disabled: !hayAlgo, onclick: () => {
      const n = nombre.value.trim() || `Vista ${vistas.length + 1}`;
      const lista = [{ nombre: n, filtros: tc.filtros, orden: tc.orden }, ...leerVistas().filter((v) => v.nombre !== n)].slice(0, 20);
      toast(guardarVistas(lista) ? `★ Vista «${n}» guardada.` : "Este navegador no deja guardar vistas.");
      cerrarMenuFiltro();
    } });
    nombre.addEventListener("keydown", (ev) => { if (ev.key === "Enter" && !guardar.disabled) { ev.preventDefault(); guardar.click(); } });
    const lista = el("div", { class: "tc-valores tc-vistas-lista" }, ...vistas.map((v) => el("div", { class: "tc-vista" },
      el("button", { type: "button", class: "tc-vista-abrir", title: "Aplicar esta vista", onclick: () => {
        tc.filtros = v.filtros || {}; tc.orden = v.orden || null; cerrarMenuFiltro(); recargarTabla();
      } }, el("strong", { text: v.nombre }), el("span", { text: `${Object.keys(v.filtros || {}).length} filtro${Object.keys(v.filtros || {}).length === 1 ? "" : "s"}${v.orden ? " · con orden" : ""}` })),
      el("button", { type: "button", class: "tc-chip-quitar", "aria-label": "Borrar la vista " + v.nombre, title: "Borrar", text: "✕", onclick: () => {
        guardarVistas(leerVistas().filter((x) => x.nombre !== v.nombre)); cerrarMenuFiltro(); abrirMenuVistas(boton);
      } }))));
    const menu = el("div", { class: "tc-menu tc-menu-vistas", "data-col": "vistas", role: "dialog", "aria-label": "Vistas guardadas" },
      el("strong", { class: "tc-menu-titulo", text: "Vistas guardadas" }),
      vistas.length ? lista : el("p", { class: "tc-menu-nota gris", text: "Todavía no hay vistas. Pon los filtros que usas seguido y guárdalos aquí para volver a ellos con un clic." }),
      el("div", { class: "tc-menu-pie tc-vistas-guardar" }, nombre, guardar),
      hayAlgo ? null : el("p", { class: "tc-menu-nota gris", text: "Para guardar, primero filtra u ordena la tabla." }));
    tc.menu = menu;
    ventanaTabla.append(menu);
    ubicarMenu(menu, boton);
    const foco = hayAlgo ? nombre : menu.querySelector(".tc-vista-abrir");
    if (foco) foco.focus({ preventScroll: true });
  }

  let cuadroTabla = 0;
  function programarPintado() {
    if (!cuadroTabla) cuadroTabla = requestAnimationFrame(() => { cuadroTabla = 0; pintarFilasTabla(); });
  }

  // Solo las filas que se ven (y unas pocas de margen); arriba y abajo, un relleno con el
  // alto de las demás para que la barra de desplazamiento sea la de la tabla entera.
  function pintarFilasTabla() {
    const cuerpo = ventanaTabla.querySelector(".tc-cuerpo");
    const tbody = cuerpo && cuerpo.querySelector(".tc-tabla tbody");
    if (!tbody) return;
    const alto = tc.altoFila;
    const desde = Math.max(0, Math.floor(cuerpo.scrollTop / alto) - 10);
    const hasta = Math.min(tc.filtradas, Math.ceil((cuerpo.scrollTop + cuerpo.clientHeight) / alto) + 10);
    for (let t = Math.floor(desde / TRAMO_TABLA); t <= Math.floor(Math.max(desde, hasta - 1) / TRAMO_TABLA); t++) pedirTramo(t);
    const clave = `${tc.version}:${desde}:${hasta}:${[...tc.tramos.keys()].join(",")}`;
    if (clave === tc.pintada) return;
    tc.pintada = clave;

    const filas = [];
    const columnas = tc.columnas.length + 1;
    for (let k = desde; k < hasta; k++) {
      const tramo = tc.tramos.get(Math.floor(k / TRAMO_TABLA));
      const f = tramo && tramo[k % TRAMO_TABLA];
      if (!f) { filas.push(el("tr", { class: "tc-cargando" }, el("td", { colspan: String(columnas) }))); continue; }
      const tr = el("tr", { class: f.e ? "fila-" + f.e : null, "data-p": String(f.p), tabindex: "0" },
        el("td", { class: "estado" }, f.e ? el("span", { class: "punto e-" + f.e, title: ESTADOS[f.e] || f.e }) : null));
      for (const v of f.v) {
        tr.append(el("td", { class: /^-?[\d,]+(\.\d+)?$/.test(v) ? "num" : null, title: v.length > 24 ? v : null, text: v }));
      }
      filas.push(tr);
    }
    const relleno = (n) => el("tr", { class: "tc-relleno", "aria-hidden": "true" }, el("td", { colspan: String(columnas), style: `height:${n * alto}px` }));
    tbody.replaceChildren(relleno(desde), ...filas, relleno(tc.filtradas - hasta));
    // El alto real de una fila (depende de la fuente del equipo): con él se calcula todo.
    const muestra = tbody.querySelector("tr[data-p]");
    if (muestra) {
      const real = muestra.getBoundingClientRect().height;
      if (real > 10 && Math.abs(real - tc.altoFila) > 0.5) { tc.altoFila = real; tc.pintada = ""; programarPintado(); }
    }
  }

  async function pedirTramo(n) {
    if (tc.tramos.has(n) || tc.pidiendo.has(n) || n * TRAMO_TABLA >= tc.filtradas) return;
    const version = tc.version;
    tc.pidiendo.add(n);
    try {
      const { datos } = await apiJson(urlTabla("/api/tabla", { desde: n * TRAMO_TABLA, cuantas: TRAMO_TABLA }));
      if (version !== tc.version) return;
      tc.tramos.set(n, datos.filas);
      programarPintado();
    } catch (e) {
      if (version === tc.version) toast("No se pudieron traer más filas. " + explicarError(e).consejo);
    } finally {
      if (version === tc.version) tc.pidiendo.delete(n);
    }
  }

  // ---- el menú del filtro de un encabezado
  function cerrarMenuFiltro() {
    if (tc.menu) tc.menu.remove();
    tc.menu = null;
    ventanaTabla.querySelectorAll(".tc-th.tc-abierta").forEach((th) => th.classList.remove("tc-abierta"));
  }

  function abrirMenuFiltro(col, th) {
    const yaAbierto = tc.menu && tc.menu.dataset.col === String(col);
    cerrarMenuFiltro();
    if (yaAbierto) return;
    th.classList.add("tc-abierta");
    const actual = tc.filtros[col] || null;
    let lista = [];          // [{v, n}] que se están mostrando
    let recortado = false;
    let marcados = new Set();
    let tocado = false;      // si se marcó o desmarcó algo a mano

    // Columnas de fecha y de plata: además de los valores, un rango «desde / hasta».
    const tipo = col === "estado" ? "texto" : tc.tipos[col] || "texto";
    const conRango = tipo === "fecha" || tipo === "numero";
    const rangoActual = (actual && actual.rango) || {};
    const campoRango = (clave, etiqueta) => {
      const campo = el("input", { type: tipo === "fecha" ? "date" : "text", class: "tc-busca tc-rango-campo", "aria-label": etiqueta,
        inputmode: tipo === "numero" ? "numeric" : null, placeholder: tipo === "numero" ? etiqueta + " $" : null });
      campo.value = rangoActual[clave] || "";
      campo.addEventListener("keydown", (ev) => { if (ev.key === "Enter") { ev.preventDefault(); aplicar(); } });
      return campo;
    };
    const desde = conRango ? campoRango("desde", "Desde") : null;
    const hasta = conRango ? campoRango("hasta", "Hasta") : null;
    const bloqueRango = conRango ? el("div", { class: "tc-rango" },
      el("span", { class: "tc-menu-subtitulo", text: tipo === "fecha" ? "Entre fechas" : "Entre valores" }),
      el("div", { class: "tc-rango-campos" }, desde, el("span", { class: "gris", text: "a" }), hasta)) : null;

    const busca = el("input", { type: "search", class: "tc-busca", placeholder: col === "estado" ? "" : "Buscar valores…",
      "aria-label": "Buscar valores", hidden: col === "estado" });
    if (actual && actual.texto !== undefined) busca.value = actual.texto;
    const todos = el("input", { type: "checkbox" });
    const listaNodo = el("div", { class: "tc-valores", role: "group", "aria-label": "Valores" });
    const nota = el("p", { class: "tc-menu-nota", hidden: true });
    const aceptar = el("button", { type: "button", class: "boton boton-principal boton-chico", text: "Aceptar", onclick: aplicar });

    const ordenar = (asc) => { tc.orden = { col, asc }; cerrarMenuFiltro(); recargarTabla(); };
    const esOrden = (asc) => tc.orden && tc.orden.col === col && tc.orden.asc === asc;
    const menu = el("div", { class: "tc-menu", "data-col": String(col), role: "dialog", "aria-label": "Filtro de " + nombreColumna(col) },
      el("strong", { class: "tc-menu-titulo", text: nombreColumna(col) }),
      el("div", { class: "tc-menu-orden" },
        el("button", { type: "button", class: "tc-orden" + (esOrden(true) ? " activa" : ""), text: col === "estado" ? "↑ Rojos primero" : "↑ Ordenar A → Z", onclick: () => ordenar(true) }),
        el("button", { type: "button", class: "tc-orden" + (esOrden(false) ? " activa" : ""), text: col === "estado" ? "↓ Sin gestionar primero" : "↓ Ordenar Z → A", onclick: () => ordenar(false) })),
      bloqueRango,
      busca,
      el("label", { class: "tc-valor tc-todos" }, todos, el("span", { text: "(Seleccionar todo)" })),
      listaNodo, nota,
      el("div", { class: "tc-menu-pie" },
        actual ? el("button", { type: "button", class: "boton boton-texto boton-chico", text: "Borrar filtro",
          onclick: () => { delete tc.filtros[col]; cerrarMenuFiltro(); recargarTabla(); } }) : null,
        el("span", { class: "tc-espacio" }),
        el("button", { type: "button", class: "boton boton-chico", text: "Cancelar", onclick: cerrarMenuFiltro }),
        aceptar));
    tc.menu = menu;
    ventanaTabla.append(menu);
    ubicarMenu(menu, th);

    function pintarLista() {
      listaNodo.replaceChildren(...lista.map((x) => {
        const caja = el("input", { type: "checkbox" });
        caja.checked = marcados.has(x.v);
        caja.addEventListener("change", () => { tocado = true; caja.checked ? marcados.add(x.v) : marcados.delete(x.v); estadoTodos(); });
        return el("label", { class: "tc-valor" + (x.v === "" ? " tc-vacias" : "") }, caja,
          col === "estado" && x.v ? el("span", { class: "punto e-" + x.v }) : null,
          el("span", { class: "tc-valor-texto", text: textoValor(col, x.v), title: x.v.length > 30 ? x.v : null }),
          el("span", { class: "tc-valor-n", text: formatoMiles.format(x.n) }));
      }));
      if (!lista.length) listaNodo.append(el("p", { class: "tc-menu-nota", text: "Ningún valor coincide." }));
      estadoTodos();
    }
    function estadoTodos() {
      const n = lista.filter((x) => marcados.has(x.v)).length;
      todos.checked = lista.length > 0 && n === lista.length;
      todos.indeterminate = n > 0 && n < lista.length;
      aceptar.disabled = n === 0;
    }
    todos.addEventListener("change", () => {
      tocado = true;
      for (const x of lista) todos.checked ? marcados.add(x.v) : marcados.delete(x.v);
      pintarLista();
    });

    let pedido = 0;
    async function cargarValores() {
      const n = ++pedido;
      listaNodo.classList.add("tc-cargando-valores");
      try {
        const extra = { col: String(col) };
        if (busca.value.trim()) extra.q = busca.value.trim();
        const { datos } = await apiJson(urlTabla("/api/tabla/valores", extra));
        if (n !== pedido || tc.menu !== menu) return;
        lista = datos.valores;
        recortado = datos.recortado;
        // Casillas como estaban en el filtro (si no se ha tocado nada en esta lista).
        if (!tocado || busca.value.trim()) {
          marcados = new Set(lista.filter((x) => !actual || actual.texto !== undefined || actual.rango
            || (actual.valores ? actual.valores.includes(x.v) : !actual.excluir.includes(x.v))).map((x) => x.v));
          tocado = false;
        }
        nota.hidden = !recortado;
        nota.textContent = recortado ? `Hay ${formatoMiles.format(datos.distintos)} valores distintos: se muestran ${formatoMiles.format(lista.length)}. Escribe arriba para encontrar el tuyo.` : "";
        pintarLista();
      } catch (e) {
        if (n === pedido) listaNodo.replaceChildren(el("p", { class: "tc-menu-nota error", text: "❌ " + e.message }));
      } finally {
        if (n === pedido) listaNodo.classList.remove("tc-cargando-valores");
      }
    }
    let espera = 0;
    busca.addEventListener("input", () => { clearTimeout(espera); espera = setTimeout(cargarValores, 220); });
    busca.addEventListener("keydown", (ev) => { if (ev.key === "Enter") { ev.preventDefault(); clearTimeout(espera); aplicar(); } });

    function aplicar() {
      if (conRango && (desde.value.trim() || hasta.value.trim())) {
        const rango = {};
        if (desde.value.trim()) rango.desde = desde.value.trim();
        if (hasta.value.trim()) rango.hasta = hasta.value.trim();
        tc.filtros[col] = { rango };
        cerrarMenuFiltro();
        recargarTabla();
        return;
      }
      const q = busca.value.trim();
      const elegidos = lista.filter((x) => marcados.has(x.v)).map((x) => x.v);
      const quitados = lista.filter((x) => !marcados.has(x.v)).map((x) => x.v);
      let nuevo = null;
      if (q) nuevo = quitados.length ? { valores: elegidos } : { texto: q };
      else if (!quitados.length) nuevo = null;
      else if (!recortado && elegidos.length <= quitados.length) nuevo = { valores: elegidos };
      else nuevo = { excluir: quitados };
      if (nuevo) tc.filtros[col] = nuevo;
      else delete tc.filtros[col];
      cerrarMenuFiltro();
      recargarTabla();
    }

    cargarValores();
    (col === "estado" ? todos : busca).focus({ preventScroll: true });
  }

  function ubicarMenu(menu, th) {
    const caja = ventanaTabla.getBoundingClientRect();
    const r = th.getBoundingClientRect();
    const ancho = Math.min(300, caja.width - 16);
    menu.style.width = ancho + "px";
    menu.style.left = Math.max(8, Math.min(caja.width - ancho - 8, r.left - caja.left)) + "px";
    menu.style.top = (r.bottom - caja.top + 4) + "px";
    menu.style.maxHeight = Math.max(220, caja.height - (r.bottom - caja.top) - 16) + "px";
  }

  async function exportarTabla() {
    const boton = ventanaTabla.querySelector(".tc-exportar");
    boton.disabled = true;
    boton.textContent = "Exportando…";
    try {
      const resp = await api(urlTabla("/api/tabla/exportar"), { tiempo: 180000 });
      if (!resp.ok) {
        let msg = `Error ${resp.status}`;
        try { msg = (await resp.json()).error || msg; } catch (_) { /* nada */ }
        throw new Error(msg);
      }
      const url = URL.createObjectURL(await resp.blob());
      const a = el("a", { href: url, download: Object.keys(tc.filtros).length ? "Extractos_filtrados.xlsx" : "Extractos.xlsx" });
      ventanaTabla.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    } catch (e) {
      toast("No se pudo exportar: " + explicarError(e).titulo);
    } finally {
      boton.disabled = false;
      boton.textContent = "Exportar a Excel";
    }
  }

  // ------------------------------------------------------------------ sincronizar con la Matriz
  // Cuando alguien gestiona un pago en la Matriz (o José sube pagos nuevos), el color cambia
  // en la hoja. Cada pocos minutos, sin que se note, el servidor vuelve a bajar solo los
  // Extractos (ver sincronizar_extractos en web/servicio.py) y, si cambiaron, lo que está en
  // pantalla se pone al día en su lugar: el color de las filas, la línea de tiempo, la tabla
  // de todos los pagos y el tablero. Sin avisos ni animaciones: la ventana abierta, el
  // filtro, el orden y el lugar de la página siguen igual.
  const MS_SINCRONIZAR = 2 * 60000;
  const MS_TRAS_GESTIONAR = 3000;   // lo que se espera para que Google tenga la hoja al día
  let versionExtractos = null;
  let ultimaSincronizacion = Date.now();
  let sincronizando = false;
  let otraVez = false;              // se pidió una forzada mientras había otra en curso
  let ultimaTecla = 0;
  let fallosSincronizar = 0;        // seguidos; con 2 o más el punto vivo se pone ámbar
  let latidoVivo = false;           // llegó un cambio: el punto vivo late una vez

  async function sincronizar(forzar) {
    if (sincronizando) { otraVez = otraVez || forzar; return; }
    if (!ultimoEstado || !ultimoEstado.listo || ultimoEstado.cargando || !ultimoEstado.matriz.filas) return;
    sincronizando = true;
    ultimaSincronizacion = Date.now();
    try {
      const { datos } = await apiJson("/api/sincronizar" + (forzar ? "?forzar=1" : ""), { method: "POST" });
      const habiaFallos = fallosSincronizar >= 2;
      fallosSincronizar = 0;
      // El estado trae la versión nueva (y el «hace X min» de los Extractos): pintarEstado
      // llama a verVersion.
      if (datos.version !== null && datos.version !== undefined) await cargarEstado();
      else if (habiaFallos && ultimoEstado) pintarEstado(ultimoEstado);
    } catch (_) {
      // Sin conexión o Google no respondió: se intenta en la próxima vuelta. Tras dos
      // fallos seguidos el punto vivo se pone ámbar (ver pintarEstado).
      fallosSincronizar++;
      if (fallosSincronizar === 2 && ultimoEstado) pintarEstado(ultimoEstado);
    } finally {
      sincronizando = false;
      if (otraVez) { otraVez = false; sincronizar(true); }
    }
  }

  function verVersion(v) {
    if (v === null || v === undefined) return;
    if (versionExtractos === null) { versionExtractos = v; return; }
    if (v === versionExtractos) return;
    versionExtractos = v;
    latidoVivo = true;
    ponerAlDia();
  }

  // «al día hace 3 min» se va contando solo, sin repintar la zona.
  setInterval(() => {
    for (const n of document.querySelectorAll(".vivo-texto[data-hace]")) {
      if (!n.dataset.sinConexion && n.dataset.hace) n.textContent = " al día " + haceCuanto(n.dataset.hace);   // el espacio: ver pintarEstado
    }
  }, 30000);

  // Cada 15 s se mira si ya toca. No con la pestaña oculta (al volver a ella, sí) ni
  // mientras se escribe.
  document.addEventListener("keydown", () => { ultimaTecla = Date.now(); }, true);
  const tocaSincronizar = () => !document.hidden && Date.now() - ultimaSincronizacion >= MS_SINCRONIZAR && Date.now() - ultimaTecla > 4000;
  setInterval(() => { if (tocaSincronizar()) sincronizar(false); }, 15000);
  document.addEventListener("visibilitychange", () => { if (tocaSincronizar()) sincronizar(false); });

  // Se acaba de gestionar un pago desde su detalle: la fila (o el movimiento) de donde se
  // abrió toma el color nuevo enseguida, y unos segundos después se sincroniza todo lo demás.
  // Devuelve la fila nueva (la vieja se reemplaza), para quien la siga necesitando.
  function trasGestionar(origen, e) {
    const clave = e ? e.clave : null;
    const tr = origen && origen.closest ? origen.closest("tr") : null;
    let nueva = null;
    if (tr && tr.fila) {
      tr.fila.e = clave;
      nueva = rehacerQuieto(tr);
      tr.replaceWith(nueva);
    } else if (tr && tr.dataset.p) {
      for (const filas of tc.tramos.values()) for (const f of filas) if (String(f.p) === tr.dataset.p) f.e = clave;
      tc.pintada = "";
      pintarFilasTabla();
      nueva = document.querySelector(`.tc-tabla tbody tr[data-p="${CSS.escape(tr.dataset.p)}"]`);
    }
    setTimeout(() => sincronizar(true), MS_TRAS_GESTIONAR);
    return nueva;
  }

  function rehacerQuieto(tr) {
    const nuevo = tr.rehacer();
    nuevo.classList.add("quieto");
    nuevo.removeAttribute("style");
    return nuevo;
  }

  async function ponerAlDia() {
    ponerAlDiaTabla();
    if (!busqueda) return;
    const actual = busqueda;
    let nuevo;
    try {
      const { status, datos } = await apiJson("/api/buscar?q=" + encodeURIComponent(actual.termino));
      if (status !== 200) return;
      nuevo = datos;
    } catch (_) {
      return;
    }
    // Mientras tanto se hizo otra búsqueda: esa ya trae los datos nuevos.
    if (busqueda !== actual || btnBuscar.disabled) return;
    if (ponerAlDiaResultados(actual, nuevo)) return;
    // Llegaron o se fueron filas: se repinta todo, en silencio y sin mover la página.
    const y = window.scrollY;
    busqueda = nuevo;
    quieto = true;
    try { pintarResultados(); } finally { quieto = false; }
    window.scrollTo({ top: y, behavior: "instant" });
  }

  // Los mismos resultados con sus datos al día, cada fila en su lugar (por su llave 'k',
  // que no cambia al gestionar el pago). Devuelve false sin tocar nada si no son los mismos.
  function ponerAlDiaResultados(viejo, nuevo) {
    if (viejo.grupos.length !== nuevo.grupos.length || Boolean(viejo.asociado) !== Boolean(nuevo.asociado)) return false;
    const pares = [];
    for (let g = 0; g < viejo.grupos.length; g++) {
      const a = viejo.grupos[g], b = nuevo.grupos[g];
      if (a.fuente !== b.fuente || a.total !== b.total || a.filas.length !== b.filas.length
        || a.columnas.join("\u001f") !== b.columnas.join("\u001f")) return false;
      // Aparece o se va la columna del estado, o cambian las columnas vacías que se ocultan.
      if (a.filas.some((f) => f.e) !== b.filas.some((f) => f.e)) return false;
      const vacias = (filas) => a.columnas.map((_, j) => filas.every((f) => f.v[j] === "")).join();
      if (ocultarVacias.checked && vacias(a.filas) !== vacias(b.filas)) return false;
      const libres = new Map();
      for (const f of b.filas) {
        if (!libres.has(f.k)) libres.set(f.k, []);
        libres.get(f.k).push(f);
      }
      for (const f of a.filas) {
        const n = (libres.get(f.k) || []).shift();
        if (!n) return false;
        pares.push([f, n]);
      }
    }
    if (nuevo.asociado && viejo.asociado.ponerAlDiaPagos && !viejo.asociado.ponerAlDiaPagos(nuevo.asociado.pagos || [])) return false;
    if (viejo.asociado && viejo.asociado.repintarFrase) viejo.asociado.repintarFrase();

    const cambiadas = new Set();
    for (const [f, n] of pares) {
      if (f.e !== n.e || f.v.join("\u001f") !== n.v.join("\u001f")) cambiadas.add(f);
      Object.assign(f, n);   // también su posición 'i' en la búsqueda nueva
    }
    viejo.id = nuevo.id;     // el detalle se abre ya de la búsqueda nueva
    for (const tr of contenedor.querySelectorAll("tbody tr")) {
      if (tr.fila && cambiadas.has(tr.fila)) tr.replaceWith(rehacerQuieto(tr));
    }
    return true;
  }

  // La tabla de todos los pagos: los mismos tramos que ya estaban, traídos otra vez, sin
  // mover el desplazamiento.
  async function ponerAlDiaTabla() {
    if (ventanaTabla.hidden || !tc.columnas.length || tc.menu) return;
    const version = ++tc.version;
    const tramos = tc.tramos.size ? [...tc.tramos.keys()] : [0];
    try {
      const respuestas = await Promise.all(tramos.map((n) =>
        apiJson(urlTabla("/api/tabla", { desde: n * TRAMO_TABLA, cuantas: TRAMO_TABLA })).then((r) => [n, r.datos])));
      if (version !== tc.version) return;
      tc.tramos.clear();
      tc.pidiendo.clear();
      for (const [n, d] of respuestas) {
        tc.tramos.set(n, d.filas);
        tc.total = d.total;
        tc.filtradas = d.filtradas;
        tc.hora = d.hora;
      }
      tc.pintada = "";
      pintarBarraTabla();
      pintarFilasTabla();
    } catch (_) {
      /* la próxima vuelta */
    }
  }

  // ------------------------------------------------------------------ menú del usuario
  // Un clic en la foto o el nombre abre la cuenta y la lista de hojas: cuáles se
  // conectaron, cuáles no y por qué. Donde el estado trae la URL (la versión de navegador),
  // cada hoja se puede abrir en Google Sheets.
  let ultimoEstado = null;
  const menu = el("div", { class: "menu-usuario", id: "menu-usuario", hidden: true });
  zonaUsuario.parentElement.append(menu);
  zonaUsuario.classList.add("usuario-boton");
  zonaUsuario.setAttribute("role", "button");
  zonaUsuario.setAttribute("tabindex", "0");
  zonaUsuario.setAttribute("aria-haspopup", "true");
  zonaUsuario.setAttribute("aria-controls", "menu-usuario");
  zonaUsuario.setAttribute("aria-expanded", "false");
  zonaUsuario.title = "Tu cuenta y las hojas conectadas";

  const ICONOS_FUENTE = { ok: "✓", error: "✕", pendiente: "…" };
  const TEXTOS_FUENTE = { ok: "Conectada", error: "Sin conexión", pendiente: "Pendiente" };

  // "No se pudo descargar... Detalle: HTTP Error 401: tu cuenta no tiene permiso..." ->
  // "Tu cuenta no tiene permiso...". El texto completo queda en el title.
  function motivoCorto(texto) {
    const corto = String(texto || "").replace(/^[\s\S]*HTTP Error \d+:\s*/, "").trim();
    return corto ? corto.charAt(0).toUpperCase() + corto.slice(1) : "";
  }

  function pintarMenu() {
    const nombre = ($(".usuario-nombre") || {}).textContent || "";
    const correo = zonaUsuario.dataset.correo || "";
    const est = ultimoEstado || {};
    const fuentes = est.fuentes || [];
    const conectadas = fuentes.filter((f) => f.estado === "ok").length;

    const lista = el("ul", { class: "menu-fuentes" });
    if (est.cargando) lista.append(el("li", { class: "menu-nota", text: "⏳ " + (est.mensaje_carga || "Cargando datos…") }));
    for (const f of fuentes) {
      lista.append(el("li", { class: "fuente-" + f.estado },
        el("span", { class: "menu-icono", title: TEXTOS_FUENTE[f.estado], text: ICONOS_FUENTE[f.estado] || "?" }),
        el("div", { class: "menu-fuente" },
          el("strong", { text: f.nombre }),
          el("span", { text: (f.estado === "error" ? motivoCorto(f.detalle) : f.detalle) || TEXTOS_FUENTE[f.estado],
            title: f.detalle || null })),
        f.url ? el("a", { class: "boton boton-chico", href: f.url, target: "_blank", rel: "noopener noreferrer",
          title: "Abrir la hoja en Google Sheets", text: "Abrir ↗" }) : null));
    }
    if (!fuentes.length && !est.cargando) lista.append(el("li", { class: "menu-nota", text: "No hay hojas configuradas." }));

    const avatar = el("span", { class: "avatar", "aria-hidden": "true", text: (nombre || "?").trim().charAt(0).toUpperCase() });
    ponerFoto(avatar);
    menu.replaceChildren(
      el("div", { class: "menu-cabecera" },
        avatar,
        el("div", { class: "menu-quien" }, el("strong", { text: nombre }), correo ? el("span", { text: correo }) : null)),
      el("button", { class: "menu-guia", type: "button", onclick: () => { abrirMenu(false); setTimeout(abrirRecorrido, 120); } },
        el("span", { class: "pg-play", "aria-hidden": "true" }),
        el("span", { class: "menu-guia-textos" }, el("strong", { text: "¿Cómo funciona Axio?" }), el("span", { text: "El recorrido, con videos cortos" }))),
      el("p", { class: "menu-titulo", text: fuentes.length
        ? `Hojas conectadas · ${conectadas} de ${fuentes.length}` : "Hojas conectadas" }),
      lista,
      selectorTema(),
      selectorLetra(),
      opcionPortapapeles(),
      el("div", { class: "menu-pie menu-atajos" },
        el("button", { class: "boton boton-chico", type: "button", text: "🗓 Tu día", onclick: () => { abrirMenu(false); mostrarTuDia(); } }),
        el("button", { class: "boton boton-chico", type: "button", text: "🤝 Agenda", onclick: () => { abrirMenu(false); mostrarAgenda(); } }),
        el("button", { class: "boton boton-chico", type: "button", text: "⌨ Atajos", onclick: () => { abrirMenu(false); mostrarAtajos(); } }),

        ES_ADMIN ? el("button", { class: "boton boton-chico", type: "button", text: "↻ Refrescar datos", disabled: Boolean(est.cargando),
          onclick: refrescar }) : null));
  }

  function selectorTema() {
    const actual = leerTema();
    const opciones = [["sistema", "◐ Sistema"], ["claro", "☀ Claro"], ["oscuro", "☾ Oscuro"]];
    return el("div", { class: "menu-tema" },
      el("span", { class: "menu-titulo", text: "Apariencia" }),
      el("div", { class: "segmentado", role: "radiogroup", "aria-label": "Apariencia" },
        ...opciones.map(([valor, texto]) => el("button", {
          type: "button", role: "radio", "aria-checked": String(valor === actual), class: valor === actual ? "activo" : null, text: texto,
          onclick: (ev) => { ev.stopPropagation(); elegirTema(valor); pintarMenu(); },
        }))));
  }

  function abrirMenu(abrir) {
    menu.hidden = !abrir;
    zonaUsuario.setAttribute("aria-expanded", String(abrir));
    if (abrir) {
      pintarMenu();
      cargarEstado();
    }
  }

  zonaUsuario.addEventListener("click", (ev) => { ev.stopPropagation(); abrirMenu(menu.hidden); });
  zonaUsuario.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); abrirMenu(menu.hidden); }
  });
  document.addEventListener("click", (ev) => {
    if (!menu.hidden && !menu.contains(ev.target)) abrirMenu(false);
  });
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && !menu.hidden) { abrirMenu(false); zonaUsuario.focus(); }
  });

  // ------------------------------------------------------------------ quién usa la página
  // En la versión de navegador, puente.js deja en .usuario el nombre de pila y la foto de la
  // cuenta de Google (data-nombre, data-foto). En el servidor está el nombre de usuario:
  // 'brandon.lopez' -> 'Brandon'.
  function nombrePila() {
    if (zonaUsuario.dataset.nombre) return zonaUsuario.dataset.nombre;
    const usuario = (($(".usuario-nombre") || {}).textContent || "").trim();
    const primero = usuario.split(/[.\s_@-]/)[0] || usuario;
    return primero ? primero.charAt(0).toUpperCase() + primero.slice(1).toLowerCase() : "";
  }
  // La foto encima de la inicial; si no carga, queda la inicial.
  function ponerFoto(avatar) {
    const foto = zonaUsuario.dataset.foto;
    if (!foto || !avatar || avatar.querySelector("img")) return;
    const img = el("img", { src: foto, alt: "", referrerpolicy: "no-referrer" });
    img.addEventListener("error", () => img.remove());
    avatar.append(img);
  }
  ponerFoto(zonaUsuario.querySelector(".avatar"));

  // ------------------------------------------------------------------ saludo
  // Arriba del buscador, mientras no se ha buscado nada: «Buenos días, Brandon» y la fecha.
  // (Las cifras del día están en el tablero.)
  const portada = $(".portada");
  const saludo = el("div", { class: "saludo" });
  portada.prepend(saludo);

  function pintarSaludo() {
    const hora = new Date().getHours();
    const parte = hora < 12 ? "Buenos días" : hora < 19 ? "Buenas tardes" : "Buenas noches";
    const nombre = nombrePila();
    const avatar = el("span", { class: "avatar saludo-avatar", "aria-hidden": "true", text: (nombre || "?").charAt(0).toUpperCase() });
    ponerFoto(avatar);
    const hoy = new Date().toLocaleDateString("es-CO", { weekday: "long", day: "numeric", month: "long" });
    saludo.replaceChildren(avatar, el("div", { class: "saludo-texto" },
      el("strong", { text: parte + (nombre ? ", " + nombre : "") }),
      el("span", { text: hoy.charAt(0).toUpperCase() + hoy.slice(1) })));
  }
  pintarSaludo();

  // ------------------------------------------------------------------ sugerencias
  // Mientras se escribe un nombre o una cédula, debajo salen las personas que coinciden
  // (/api/sugerencias). Flechas para moverse, Enter para abrir su ficha, Esc para cerrar.
  // Enter sin elegir ninguna busca lo escrito, como siempre.
  const listaSugerencias = el("div", { class: "sugerencias", id: "sugerencias", role: "listbox", "aria-label": "Personas que coinciden", hidden: true });
  form.append(listaSugerencias);   // justo debajo del campo, encima de los chips de fuentes
  campo.setAttribute("role", "combobox");
  campo.setAttribute("aria-autocomplete", "list");
  campo.setAttribute("aria-controls", "sugerencias");
  campo.setAttribute("aria-expanded", "false");
  let sugeridas = [];
  let indiceSugerencia = -1;
  let temporizadorSugerencias = null;
  let pedidoSugerencias = 0;

  // Lo que no es un nombre ni una cédula (rangos, montos con signo, recibos) no sugiere nada.
  const sinSugerencias = (texto) => texto.length < 2 || /[<>$=]|\d\s*-\s*\d/.test(texto);

  async function personasPara(texto) {
    const { datos } = await apiJson("/api/sugerencias?q=" + encodeURIComponent(texto));
    return datos.personas || [];
  }

  async function pedirSugerencias() {
    const texto = campo.value.trim();
    const n = ++pedidoSugerencias;
    if (sinSugerencias(texto)) { cerrarSugerencias(); return; }
    try {
      const personas = await personasPara(texto);
      if (n !== pedidoSugerencias || campo.value.trim() !== texto || document.activeElement !== campo) return;
      pintarSugerencias(personas, texto);
    } catch (_) {
      cerrarSugerencias();
    }
  }

  // El nombre con lo escrito resaltado: el comienzo de cada palabra que coincide.
  const sinMarcas = (s) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toUpperCase();
  function resaltar(nombre, texto) {
    const buscadas = sinMarcas(texto).match(/[A-Z0-9Ñ]+/g) || [];
    const nodo = el("span", { class: "sug-nombre" });
    for (const trozo of String(nombre).split(/(\s+)/)) {
      const largo = Math.max(0, ...buscadas.filter((b) => sinMarcas(trozo).startsWith(b)).map((b) => b.length));
      if (largo) nodo.append(el("mark", { text: trozo.slice(0, largo) }), trozo.slice(largo));
      else nodo.append(trozo);
    }
    return nodo;
  }

  function detallePersona(p) {
    return [`CC ${p.cedula}`, p.distrito ? `Distrito ${p.distrito}` : null,
      p.creditos ? `${p.creditos} crédito${p.creditos === 1 ? "" : "s"}` : null,
      p.pagos ? `${p.pagos} pago${p.pagos === 1 ? "" : "s"}` : null].filter(Boolean).join(" · ");
  }

  function pintarSugerencias(personas, texto) {
    sugeridas = personas;
    indiceSugerencia = -1;
    campo.removeAttribute("aria-activedescendant");
    if (!personas.length) { cerrarSugerencias(); return; }
    listaSugerencias.replaceChildren(...personas.map((p, i) => el("div", {
      class: "sug-item", role: "option", id: "sug-" + i, "aria-selected": "false", style: `--i:${i}`,
      // pointerdown sin quitarle el foco al buscador; el clic elige.
      onpointerdown: (ev) => ev.preventDefault(),
      onpointermove: () => marcarSugerencia(i),
      onclick: () => elegirSugerencia(p),
    },
    el("span", { class: "sug-avatar", "aria-hidden": "true", text: iniciales(nombrePropio(p.nombre)) }),
    el("span", { class: "sug-textos" }, resaltar(nombrePropio(p.nombre), texto), el("span", { class: "sug-detalle", text: detallePersona(p) })),
    el("kbd", { class: "sug-tecla", text: "Enter" }))),
    el("div", { class: "sug-pie", "aria-hidden": "true" }, "↑ ↓ para moverte · Enter para abrir la ficha · Esc para cerrar"));
    listaSugerencias.hidden = false;
    campo.setAttribute("aria-expanded", "true");
  }

  function marcarSugerencia(i) {
    indiceSugerencia = i;
    listaSugerencias.querySelectorAll(".sug-item").forEach((n, j) => {
      n.classList.toggle("activa", j === i);
      n.setAttribute("aria-selected", String(j === i));
    });
    if (i >= 0) campo.setAttribute("aria-activedescendant", "sug-" + i);
    else campo.removeAttribute("aria-activedescendant");
  }

  function cerrarSugerencias() {
    pedidoSugerencias++;
    clearTimeout(temporizadorSugerencias);
    sugeridas = [];
    indiceSugerencia = -1;
    listaSugerencias.hidden = true;
    listaSugerencias.replaceChildren();
    campo.setAttribute("aria-expanded", "false");
    campo.removeAttribute("aria-activedescendant");
  }

  function elegirSugerencia(p) {
    campo.value = p.cedula_limpia;
    buscar();
  }

  // El borde de luz del buscador gira mientras se escribe y un momento después (estilos.css).
  const panelBusqueda = $(".panel-busqueda");
  let temporizadorEscribiendo = null;
  campo.addEventListener("input", () => {
    clearTimeout(temporizadorSugerencias);
    temporizadorSugerencias = setTimeout(pedirSugerencias, 130);
    panelBusqueda.classList.add("escribiendo");
    clearTimeout(temporizadorEscribiendo);
    temporizadorEscribiendo = setTimeout(() => panelBusqueda.classList.remove("escribiendo"), 1800);
  });
  campo.addEventListener("keydown", (ev) => {
    if (listaSugerencias.hidden) return;
    if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
      ev.preventDefault();
      const n = sugeridas.length;
      marcarSugerencia(ev.key === "ArrowDown" ? (indiceSugerencia + 1) % n : (indiceSugerencia - 1 + n) % n);
    } else if (ev.key === "Enter" && indiceSugerencia >= 0) {
      ev.preventDefault();
      elegirSugerencia(sugeridas[indiceSugerencia]);
    } else if (ev.key === "Escape") {
      ev.preventDefault();
      cerrarSugerencias();
    }
  });
  campo.addEventListener("blur", () => setTimeout(() => { if (document.activeElement !== campo) cerrarSugerencias(); }, 150));

  // ------------------------------------------------------------------ paleta de comandos
  // Ctrl+K (⌘K en Mac) abre una ventana flotante para hacer todo sin el mouse: buscar una
  // persona o una cédula, repetir una búsqueda reciente, abrir el tablero o la tabla de
  // pagos, cambiar el tema, imprimir la ficha… Flechas para moverse, Enter para elegir.
  const campoPaleta = el("input", { type: "search", class: "paleta-campo", autocomplete: "off", spellcheck: "false",
    placeholder: "Busca una persona, una cédula o una acción…", "aria-label": "Buscar en la paleta de comandos",
    role: "combobox", "aria-controls": "paleta-lista", "aria-expanded": "true", "aria-autocomplete": "list" });
  const listaPaleta = el("div", { class: "paleta-lista", id: "paleta-lista", role: "listbox" });
  const paleta = el("dialog", { class: "paleta", "aria-label": "Paleta de comandos" },
    el("div", { class: "paleta-cabecera" }, el("span", { class: "paleta-lupa", "aria-hidden": "true" }), campoPaleta, el("kbd", { text: "Esc" })),
    listaPaleta,
    el("div", { class: "paleta-pie", "aria-hidden": "true" },
      el("span", null, el("kbd", { text: "↑" }), el("kbd", { text: "↓" }), " moverse"),
      el("span", null, el("kbd", { text: "Enter" }), " elegir"),
      el("span", null, el("kbd", { text: "Ctrl" }), el("kbd", { text: "K" }), " abrir o cerrar")));
  document.body.append(paleta);
  let opcionesPaleta = [];
  let indicePaleta = 0;
  let personasPaleta = [];
  let pedidoPaleta = 0;
  let temporizadorPaleta = null;

  function accionesPaleta() {
    const conExtractos = Boolean(ultimoEstado && ultimoEstado.matriz && ultimoEstado.matriz.filas);
    const tema = leerTema();
    const a = busqueda && busqueda.asociado;
    return [
      { icono: "⌕", titulo: "Ir al buscador", accion: () => { campo.focus(); campo.select(); } },
      conExtractos ? (ventanaTablero.hidden
        ? { icono: "▦", titulo: "Abrir el tablero de cartera", detalle: "Pagos por estado, por mes y por distrito", accion: () => abrirTablero().then(() => ventanaTablero.scrollIntoView({ behavior: "smooth", block: "start" })) }
        : { icono: "▦", titulo: "Ocultar el tablero de cartera", accion: cerrarTablero }) : null,
      conExtractos ? (ventanaTabla.hidden
        ? { icono: "☰", titulo: "Ver todos los pagos", detalle: "Los Extractos completos, con filtros", accion: () => abrirTabla().then(() => ventanaTabla.scrollIntoView({ behavior: "smooth", block: "start" })) }
        : { icono: "☰", titulo: "Ocultar todos los pagos", accion: cerrarTabla }) : null,
      conExtractos ? { icono: "●", titulo: "Ver los pagos por gestionar", detalle: "La tabla, sin los ingresados", accion: () => verPagosFiltrados({ estado: { excluir: ["ingresado"] } }) } : null,
      // claves: con qué palabras se encuentra (el nombre de la persona no cuenta).
      a ? { icono: "🖨", titulo: `Imprimir la ficha de ${nombrePropio(a.nombre) || "la persona"}`, claves: "Imprimir ficha PDF", accion: imprimirFicha } : null,
      busqueda && busqueda.grupos && busqueda.grupos.length ? { icono: "⤓", titulo: `Exportar a Excel los resultados de «${busqueda.termino}»`, claves: "Exportar Excel resultados descargar", accion: exportar } : null,
      tema !== "claro" ? { icono: "☀", titulo: "Tema claro", accion: () => elegirTema("claro") } : null,
      tema !== "oscuro" ? { icono: "☾", titulo: "Tema oscuro", accion: () => elegirTema("oscuro") } : null,
      tema !== "sistema" ? { icono: "◐", titulo: "Tema del sistema", detalle: "Claro u oscuro, como el equipo", accion: () => elegirTema("sistema") } : null,
      ES_ADMIN ? { icono: "↻", titulo: "Refrescar datos", detalle: "Vuelve a descargar todas las hojas", accion: refrescar } : null,
      { icono: "🗓", titulo: "Tu día", detalle: "A quién buscaste hoy y qué hiciste", claves: "resumen dia hoy actividad", accion: () => mostrarTuDia() },
      { icono: "🤝", titulo: "Agenda de compromisos", detalle: "Tecla A · promesas de pago de hoy, vencidas y próximas", claves: "agenda compromisos promesas pago vencidas", accion: () => mostrarAgenda() },
      { icono: "📊", titulo: "Resumen de la semana", detalle: "Tecla R · gestiones del equipo, promesas y lo recuperado", claves: "resumen semana semanal estadisticas equipo rendimiento", accion: () => mostrarResumen() },
      a ? { icono: "★", titulo: estaFijado(a.cedula_limpia) ? `Quitar a ${nombrePropio(a.nombre) || "la persona"} de los fijados` : `Fijar a ${nombrePropio(a.nombre) || "la persona"}`,
        detalle: "Tecla F · queda a mano debajo del buscador", claves: "fijar favorito estrella seguir", accion: () => alternarFijado(a.cedula_limpia, a.nombre) } : null,
      a ? { icono: "📝", titulo: `Notas y compromisos de ${nombrePropio(a.nombre) || "la persona"}`, claves: "notas compromisos promesa anotar",
        accion: () => abrirDialogoPersona(a, "notas") } : null,
      a ? { icono: "🕘", titulo: `Qué se hizo con ${nombrePropio(a.nombre) || "la persona"}`, detalle: "Llamadas, WhatsApp y gestiones del equipo", claves: "historial gestiones llamadas que se hizo bitacora",
        accion: () => abrirDialogoPersona(a, "historial") } : null,
      a ? { icono: "🔗", titulo: `Copiar el enlace a la ficha de ${nombrePropio(a.nombre) || "la persona"}`, claves: "enlace compartir link url",
        accion: () => copiar(enlacePersona(a.cedula_limpia), "Enlace copiado: quien lo abra entra con su cuenta y llega a esta ficha.") } : null,
      a ? { icono: "🤝", titulo: `Iniciar interacción con ${nombrePropio(a.nombre) || "la persona"}`, detalle: "Tecla I · la app de Corpentunida, con la cédula copiada",
        claves: "interaccion corpentunida app gestion cartera", accion: () => abrirInteraccion(a) } : null,
      a ? { icono: "📞", titulo: `Modo llamada con ${nombrePropio(a.nombre) || "la persona"}`, claves: "llamar llamada telefono", accion: () => abrirLlamada(a) } : null,
      { icono: "🔎", titulo: "Buscar varias cédulas", detalle: "Tecla V · pega una lista y mira el estado de todas", claves: "lista masiva varias cedulas", accion: () => abrirBuscarVarias() },
      { icono: "⌨", titulo: "Atajos de teclado", detalle: "Tecla ?", claves: "teclas ayuda", accion: mostrarAtajos },
      { icono: "A", titulo: "Letra más grande", claves: "tamaño zoom aumentar", accion: () => toast(`Tamaño de la letra: ${cambiarLetra(1)} %`) },
      { icono: "a", titulo: "Letra más pequeña", claves: "tamaño zoom reducir", accion: () => toast(`Tamaño de la letra: ${cambiarLetra(-1)} %`) },
      { icono: "◌", titulo: "Ocultar la pantalla", detalle: "Ctrl+Shift+H · la sesión sigue abierta", claves: "privacidad tapar esconder bloquear", accion: mostrarVelo },
      { icono: "▶", titulo: "Guía de Axio con videos", detalle: "Cómo se hace cada cosa: buscar, llamar, notas, listas…", claves: "guia videos ayuda tutorial como se usa aprender",
        accion: () => abrirGuia() },
      { icono: "✦", titulo: "Recorrido de bienvenida", detalle: "Lo principal de Axio en seis pasos", claves: "recorrido ayuda tutorial bienvenida guia", accion: () => setTimeout(abrirRecorrido, 60) },
      preferencia(CLAVE_SIN_ENFOQUE)
        ? { icono: "◎", titulo: "Encender el modo enfoque", detalle: "Atenúa el tablero y la tabla mientras trabajas una ficha", claves: "enfoque concentracion atenuar", accion: () => { recordarPreferencia(CLAVE_SIN_ENFOQUE, false); toast("Modo enfoque encendido."); } }
        : { icono: "◎", titulo: "Apagar el modo enfoque", detalle: "Que el tablero y la tabla no se atenúen", claves: "enfoque concentracion atenuar", accion: () => { recordarPreferencia(CLAVE_SIN_ENFOQUE, true); ponerEnfoque(false); toast("Modo enfoque apagado."); } },
    ].filter(Boolean);
  }

  function armarOpcionesPaleta() {
    const texto = campoPaleta.value.trim();
    const normal = normalizar(texto);
    const grupos = [];
    if (texto) grupos.push(["", [{ icono: "⌕", titulo: `Buscar «${texto}»`, detalle: "En los Extractos y las líneas de crédito", accion: () => { campo.value = texto; buscar(); } }]]);
    if (personasPaleta.length) {
      grupos.push(["Personas", personasPaleta.map((p) => ({ persona: p, titulo: nombrePropio(p.nombre), detalle: detallePersona(p),
        accion: () => { campo.value = p.cedula_limpia; buscar(); } }))]);
    }
    const fijados = agenda.fijados.filter((f) => !normal || normalizar(f.nombre + f.cedula).includes(normal)).slice(0, texto ? 3 : 6);
    if (fijados.length) {
      grupos.push(["Fijados", fijados.map((f) => ({ icono: "★", titulo: nombrePropio(f.nombre) || "CC " + formatoMiles.format(Number(f.cedula)),
        detalle: "CC " + formatoMiles.format(Number(f.cedula)), accion: () => { campo.value = f.cedula; buscar(); } }))]);
    }
    const recientes = leerRecientes().filter((t) => !normal || normalizar(t).includes(normal) && t !== texto).slice(0, texto ? 3 : 5);
    if (recientes.length) grupos.push(["Recientes", recientes.map((t) => ({ icono: "↺", titulo: t, accion: () => { campo.value = t; buscar(); } }))]);
    const acciones = accionesPaleta().filter((x) => !normal || normalizar((x.claves || x.titulo) + (x.detalle || "")).includes(normal));
    // Si lo escrito es el comienzo de una palabra de una acción («tabl», «tema»), las
    // acciones van primero: Enter abre el tablero en vez de buscar la palabra.
    const palabra = sinMarcas(texto);
    const fuerte = palabra && acciones.some((x) => sinMarcas(x.claves || x.titulo).split(/\s+/).some((w) => w.startsWith(palabra)));
    if (acciones.length) fuerte ? grupos.unshift(["Acciones", acciones]) : grupos.push(["Acciones", acciones]);
    return grupos;
  }

  function pintarPaleta() {
    const grupos = armarOpcionesPaleta();
    opcionesPaleta = grupos.flatMap(([, lista]) => lista);
    indicePaleta = Math.min(indicePaleta, Math.max(0, opcionesPaleta.length - 1));
    let i = 0;
    const texto = campoPaleta.value.trim();
    listaPaleta.replaceChildren(...grupos.flatMap(([titulo, lista]) => [
      titulo ? el("div", { class: "paleta-grupo", role: "presentation", text: titulo }) : null,
      ...lista.map((o) => {
        const j = i++;
        return el("div", { class: "paleta-item" + (j === indicePaleta ? " activa" : ""), role: "option", id: "paleta-" + j,
          "aria-selected": String(j === indicePaleta),
          onpointermove: () => { if (indicePaleta !== j) { indicePaleta = j; marcarPaleta(); } },
          onclick: () => ejecutarPaleta(j) },
        o.persona ? el("span", { class: "sug-avatar", "aria-hidden": "true", text: iniciales(o.titulo) })
          : el("span", { class: "paleta-icono", "aria-hidden": "true", text: o.icono }),
        el("span", { class: "sug-textos" }, o.persona ? resaltar(o.titulo, texto) : el("span", { class: "sug-nombre", text: o.titulo }),
          o.detalle ? el("span", { class: "sug-detalle", text: o.detalle }) : null));
      })]).filter(Boolean));
    if (!opcionesPaleta.length) listaPaleta.append(el("p", { class: "paleta-vacia", text: "Nada coincide. Enter busca lo escrito." }));
    marcarPaleta();
  }

  function marcarPaleta() {
    listaPaleta.querySelectorAll(".paleta-item").forEach((n, j) => {
      n.classList.toggle("activa", j === indicePaleta);
      n.setAttribute("aria-selected", String(j === indicePaleta));
    });
    const activa = listaPaleta.querySelector(".paleta-item.activa");
    if (activa) { campoPaleta.setAttribute("aria-activedescendant", activa.id); activa.scrollIntoView({ block: "nearest" }); }
  }

  function ejecutarPaleta(j) {
    const opcion = opcionesPaleta[j];
    if (!opcion) return;
    paleta.close();
    opcion.accion();
  }

  async function buscarPersonasPaleta() {
    const texto = campoPaleta.value.trim();
    const n = ++pedidoPaleta;
    if (sinSugerencias(texto)) { personasPaleta = []; pintarPaleta(); return; }
    try {
      const personas = await personasPara(texto);
      if (n !== pedidoPaleta || !paleta.open) return;
      personasPaleta = personas;
      pintarPaleta();
    } catch (_) { /* los datos aún cargan: quedan las acciones */ }
  }

  function abrirPaleta() {
    if (paleta.open) return;
    cerrarSugerencias();
    campoPaleta.value = "";
    personasPaleta = [];
    indicePaleta = 0;
    pintarPaleta();
    paleta.showModal();
    campoPaleta.focus();
  }

  campoPaleta.addEventListener("input", () => {
    indicePaleta = 0;
    pintarPaleta();
    clearTimeout(temporizadorPaleta);
    temporizadorPaleta = setTimeout(buscarPersonasPaleta, 130);
  });
  paleta.addEventListener("keydown", (ev) => {
    const ctrlK = (ev.ctrlKey || ev.metaKey) && (ev.key === "k" || ev.key === "K");
    if (ctrlK || ev.key === "Escape") { ev.preventDefault(); cerrarPaleta(); return; }
    if (!opcionesPaleta.length && ev.key !== "Enter") return;
    if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
      ev.preventDefault();
      const n = opcionesPaleta.length;
      indicePaleta = ev.key === "ArrowDown" ? (indicePaleta + 1) % n : (indicePaleta - 1 + n) % n;
      marcarPaleta();
    } else if (ev.key === "Enter") {
      ev.preventDefault();
      if (opcionesPaleta.length) ejecutarPaleta(indicePaleta);
      else if (campoPaleta.value.trim()) { paleta.close(); campo.value = campoPaleta.value.trim(); buscar(); }
    }
  });
  // Un clic fuera de la ventana (en el fondo oscurecido) la cierra.
  paleta.addEventListener("click", (ev) => { if (ev.target === paleta) cerrarPaleta(); });
  paleta.addEventListener("cancel", (ev) => { ev.preventDefault(); cerrarPaleta(); });

  // Esc, un clic afuera o Ctrl+K: la paleta se desvanece en vez de desaparecer de golpe. (Al
  // elegir una opción se cierra al instante: la acción necesita la página libre.)
  function cerrarPaleta() {
    if (!paleta.open || paleta.classList.contains("cerrando")) return;
    if (sinMovimiento()) { paleta.close(); return; }
    paleta.classList.add("cerrando");
    setTimeout(() => { paleta.close(); paleta.classList.remove("cerrando"); }, 180);
  }

  // ------------------------------------------------------------------ atajos de teclado
  // «/»: al buscador, con el texto seleccionado para escribir encima. Ctrl+K (⌘K): la paleta
  // de comandos. No se activan mientras se escribe en otro campo ni con una ventana abierta
  // (detalle, visor de hojas), que tienen su propio teclado. Esc cierra las ventanas (lo
  // hace el navegador).
  const escribiendo = (n) => n && (n.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(n.tagName));
  document.addEventListener("keydown", (ev) => {
    if (ev.defaultPrevented || document.querySelector("dialog[open]")) return;
    // «?»: los atajos; «D»: tu día; «V»: buscar varias cédulas; «L»: modo llamada con la persona en pantalla; con una
    // lista de trabajo, «N»: la siguiente sin gestionar y «G»: gestionada y siguiente.
    if (!ev.ctrlKey && !ev.metaKey && !ev.altKey && !escribiendo(ev.target) && !ev.target.closest(".panel-llamada")) {
      // «A»: agenda; «F»: fijar a la persona en pantalla; «J» / «K»: siguiente / anterior (en
      // la lista de trabajo, o entre las filas de resultados); «X»: gestionada sí o no.
      const a = busqueda && busqueda.asociado;
      const accion = ev.key === "?" ? mostrarAtajos : ev.key === "d" ? () => mostrarTuDia() : ev.key === "l" && a ? () => abrirLlamada(a) : ev.key === "i" && a ? () => abrirInteraccion(a)
        : ev.key === "n" && lista ? () => moverEnLista(1, true) : ev.key === "g" && lista ? gestionadaYSiguiente
        : ev.key === "v" ? () => abrirBuscarVarias() : ev.key === "a" ? () => mostrarAgenda() : ev.key === "r" ? () => mostrarResumen()
        : ev.key === "f" && a ? () => alternarFijado(a.cedula_limpia, a.nombre)
        : ev.key === "j" ? () => (lista && !dentroDeTabla(ev.target) ? moverEnLista(1, false) : moverEntreFilas(1))
        : ev.key === "k" ? () => (lista && !dentroDeTabla(ev.target) ? moverEnLista(-1, false) : moverEntreFilas(-1))
        : ev.key === "x" && lista ? alternarGestionadaActual : null;
      if (accion) { ev.preventDefault(); accion(); return; }
    }
    const ctrlK = (ev.ctrlKey || ev.metaKey) && !ev.altKey && (ev.key === "k" || ev.key === "K");
    const barra = ev.key === "/" && !ev.ctrlKey && !ev.metaKey && !ev.altKey && !escribiendo(ev.target);
    if (!ctrlK && !barra) return;
    ev.preventDefault();
    if (ctrlK) { abrirPaleta(); return; }
    campo.focus();
    campo.select();
  });
  campo.title = "Atajos: / para escribir aquí · Ctrl+K para la paleta de comandos · ? para ver todos";

  // ------------------------------------------------------------------ cierre por inactividad
  // Un equipo que queda abierto con una cédula en pantalla deja datos personales a la vista
  // (Ley 1581). Tras data-inactividad minutos sin tocar la página (0 = nunca), se avisa un
  // minuto antes y luego se cierra la sesión: en el servidor, el mismo «Salir»; en la
  // versión de navegador, window.axioCerrarSesion (devuelve el token y borra la memoria).
  // Dentro de la jornada (data-jornada, «08:00-16:30», hora del equipo) no se cierra por
  // inactividad: la sesión sigue abierta toda la jornada. Al terminar NO se cierra sola;
  // fuera de la jornada vale la regla de los minutos sin uso.
  // Se mide con la hora y no con un temporizador largo: con la pestaña en segundo plano el
  // navegador frena los temporizadores, y al volver se cierra en el acto si ya venció.
  const MINUTOS_INACTIVIDAD = Number(document.body.dataset.inactividad || 0);
  const JORNADA = (() => {
    const m = /^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/.exec((document.body.dataset.jornada || "").trim());
    if (!m) return null;
    const desde = Number(m[1]) * 60 + Number(m[2]);
    const hasta = Number(m[3]) * 60 + Number(m[4]);
    return desde < hasta && hasta <= 24 * 60 ? { desde, hasta, texto: horaLegible(hasta) } : null;
  })();
  function horaLegible(minutos) {
    const h = Math.floor(minutos / 60), mm = String(minutos % 60).padStart(2, "0");
    return `${h % 12 || 12}:${mm} ${h < 12 ? "a.m." : "p.m."}`;
  }
  // Milisegundos que faltan para que termine la jornada, o null si ahora no es jornada.
  function quedaJornada() {
    if (!JORNADA) return null;
    const ahora = new Date();
    const minutos = ahora.getHours() * 60 + ahora.getMinutes() + ahora.getSeconds() / 60 + ahora.getMilliseconds() / 60000;
    if (minutos < JORNADA.desde || minutos >= JORNADA.hasta) return null;
    return (JORNADA.hasta - minutos) * 60000;
  }

  if (MINUTOS_INACTIVIDAD > 0 || JORNADA) {
    const LIMITE = MINUTOS_INACTIVIDAD * 60000;
    let ultimaActividad = Date.now();
    let aviso = null;

    const cerrarSesion = (motivo) => {
      olvidarDia();
      if (typeof window.axioCerrarSesion === "function") return window.axioCerrarSesion(motivo);
      const salir = document.querySelector('form[action$="logout"]');
      if (!salir) { window.location.href = "/login"; return; }
      salir.append(el("input", { type: "hidden", name: "motivo", value: motivo }));
      despedida().then(() => salir.submit());
    };
    const quitarAviso = () => { if (aviso) { aviso.remove(); aviso = null; } };
    const actividad = () => { ultimaActividad = Date.now(); if (quedaJornada() === null) quitarAviso(); };
    for (const evento of ["pointerdown", "keydown", "wheel", "touchstart"]) {
      document.addEventListener(evento, actividad, { capture: true, passive: true });
    }

    const avisar = (titulo, texto, conBoton) => {
      if (aviso && !aviso.isConnected) aviso = null;   // se fue con la ventana que lo tenía
      if (aviso && aviso.dataset.tipo !== titulo) quitarAviso();
      if (!aviso) {
        aviso = el("div", { class: "aviso-inactividad", role: "alertdialog", "aria-live": "assertive", "data-tipo": titulo },
          el("strong", { text: titulo }),
          el("span", { class: "aviso-inactividad-texto" }),
          conBoton
            ? el("button", { class: "boton boton-principal boton-chico", type: "button", text: "Seguir aquí", onclick: actividad })
            : el("button", { class: "boton boton-chico", type: "button", text: "Entendido", onclick: quitarAviso }));
        (document.querySelector("dialog[open]") || document.body).append(aviso);
      }
      aviso.querySelector(".aviso-inactividad-texto").textContent = texto;
    };

    // Dentro de la jornada la inactividad no cuenta. Al terminar, la sesión NO se cierra
    // (pedido de quienes la usan): sigue abierta y desde ese momento vale la regla de los
    // minutos sin uso, contados desde el fin de la jornada (ultimaActividad se puso al día
    // hasta el último instante de la jornada, también con la pestaña en segundo plano).
    const revisar = () => {
      if (quedaJornada() !== null) {
        ultimaActividad = Date.now();
        if (aviso) quitarAviso();
        return;
      }
      if (MINUTOS_INACTIVIDAD <= 0) return;
      const quedan = LIMITE - (Date.now() - ultimaActividad);
      if (quedan <= 0) { clearInterval(reloj); quitarAviso(); cerrarSesion("inactividad"); return; }
      if (quedan > Math.min(60000, LIMITE / 2)) return;
      avisar("¿Sigues ahí?", `Por seguridad, la sesión se cerrará en ${Math.ceil(quedan / 1000)} s por inactividad.`, true);
    };
    const reloj = setInterval(revisar, 1000);
    document.addEventListener("visibilitychange", () => { if (!document.hidden) revisar(); });
  }

  // ------------------------------------------------------------------ tu día
  // Lo que esta persona hizo hoy en Axio: a quién buscó y qué hizo con cada una (llamadas y
  // su resultado, WhatsApp, cambios en las hojas, gestiones en la Matriz). Se guarda solo en
  // esta pestaña (sessionStorage): no sale del equipo, aguanta un F5 y se borra al cerrar la
  // pestaña o la sesión.
  const CLAVE_DIA = "axio_dia";
  const hoyISO = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
  const horaDe = (iso) => new Date(iso).toLocaleTimeString("es-CO", { hour: "numeric", minute: "2-digit" });
  const soloDigitos = (t) => String(t || "").replace(/\D/g, "");

  function leerDia() {
    try {
      const d = JSON.parse(sessionStorage.getItem(CLAVE_DIA));
      if (d && d.fecha === hoyISO() && Array.isArray(d.personas)) return d;
    } catch (_) { /* sin almacenamiento */ }
    return { fecha: hoyISO(), personas: [], otras: [] };
  }
  function guardarDia(d) {
    try { sessionStorage.setItem(CLAVE_DIA, JSON.stringify(d)); } catch (_) { /* sin almacenamiento */ }
  }
  function olvidarDia() {
    try { sessionStorage.removeItem(CLAVE_DIA); sessionStorage.removeItem("axio_lista"); } catch (_) { /* sin almacenamiento */ }
  }

  function anotarPersona(a) {
    if (!a || !a.cedula_limpia) return;
    const d = leerDia();
    const ahora = new Date().toISOString();
    let p = d.personas.find((x) => x.cedula_limpia === a.cedula_limpia);
    if (!p) {
      p = { cedula_limpia: a.cedula_limpia, cedula: a.cedula, nombre: a.nombre || "", primera: ahora, veces: 0, acciones: [] };
      d.personas.push(p);
    }
    p.ultima = ahora;
    p.veces += 1;
    if (a.nombre) p.nombre = a.nombre;
    guardarDia(d);
  }

  // accion: { tipo: "llamada" | "whatsapp" | "hoja" | "matriz" | "ficha" | "lista", ... }. Sin
  // cédula, va a la persona que está en pantalla; con cédula null, a «otras acciones».
  function anotarAccion(accion, cedula) {
    const d = leerDia();
    const limpia = cedula === null ? "" : soloDigitos(cedula) || (busqueda && busqueda.asociado && busqueda.asociado.cedula_limpia) || "";
    const p = limpia && d.personas.find((x) => x.cedula_limpia === limpia);
    const registro = { ...accion, hora: new Date().toISOString() };
    delete registro.cedula;
    (p ? p.acciones : d.otras).push(registro);
    guardarDia(d);
    if (dialogoDia.open) mostrarTuDia();
    if (limpia) alAnotarAccion(accion, limpia);
  }
  // El visor de hojas y «Gestionar en la Matriz» (versión de navegador) avisan por aquí.
  window.addEventListener("axio-actividad", (ev) => { if (ev.detail && ev.detail.tipo) anotarAccion(ev.detail, ev.detail.cedula); });

  const RESULTADOS_LLAMADA = {
    contesto: { icono: "✅", texto: "Contestó", tecla: "1" },
    no_contesto: { icono: "📵", texto: "No contestó", tecla: "2" },
    promesa: { icono: "🤝", texto: "Promesa de pago", tecla: "3" },
    equivocado: { icono: "❌", texto: "Número equivocado", tecla: "4" },
  };
  const fechaPromesa = (iso) => { const f = aFecha(iso); return f ? `${f.getDate()} de ${MESES_LARGOS[f.getMonth()]}` : iso; };

  function textoAccion(x) {
    if (x.tipo === "llamada") {
      const r = RESULTADOS_LLAMADA[x.resultado] || { icono: "📞", texto: "Llamada" };
      const promesa = x.resultado === "promesa" ? [x.monto ? pesos(x.monto) : null, x.fecha ? "el " + fechaPromesa(x.fecha) : null].filter(Boolean).join(" ") : "";
      return `${r.icono} ${r.texto}${promesa ? ": " + promesa : ""}${x.nota ? " · «" + x.nota + "»" : ""}`;
    }
    if (x.tipo === "whatsapp") return "💬 WhatsApp" + (x.plantilla ? " · " + x.plantilla : "");
    if (x.tipo === "hoja") return "✏️ " + (x.texto || "Cambio en una hoja");
    if (x.tipo === "matriz") return "📝 " + (x.texto || "Gestión en la Matriz");
    if (x.tipo === "ficha") return "🖨️ Ficha impresa";
    if (x.tipo === "lista") return "🔎 " + (x.texto || "Búsqueda por lista");
    return x.texto || x.tipo;
  }

  function cuentasDia(d) {
    const acciones = d.personas.flatMap((p) => p.acciones).concat(d.otras);
    const llamadas = acciones.filter((x) => x.tipo === "llamada");
    const promesas = llamadas.filter((x) => x.resultado === "promesa");
    return {
      personas: d.personas.length,
      llamadas: llamadas.length,
      contestaron: llamadas.filter((x) => x.resultado === "contesto" || x.resultado === "promesa").length,
      promesas: promesas.length,
      sumaPromesas: promesas.reduce((s, x) => s + (Number(x.monto) || 0), 0),
      whatsapp: acciones.filter((x) => x.tipo === "whatsapp").length,
      cambios: acciones.filter((x) => x.tipo === "hoja" || x.tipo === "matriz").length,
    };
  }
  const plural = (n, uno, varios) => `${n} ${n === 1 ? uno : varios}`;
  const contestaron = (n) => plural(n, "contestó", "contestaron");

  function textoTuDia(d) {
    const c = cuentasDia(d);
    const lineas = [`Tu día en Axio · ${new Date().toLocaleDateString("es-CO", { weekday: "long", day: "numeric", month: "long" })}`,
      [plural(c.personas, "persona consultada", "personas consultadas"),
        plural(c.llamadas, "llamada", "llamadas") + (c.llamadas ? ` (${contestaron(c.contestaron)})` : ""),
        plural(c.promesas, "promesa de pago", "promesas de pago") + (c.sumaPromesas ? ` (${pesos(c.sumaPromesas)})` : ""),
        plural(c.whatsapp, "WhatsApp", "WhatsApp"), plural(c.cambios, "cambio en hojas", "cambios en hojas")].join(" · "), ""];
    for (const p of [...d.personas].sort((x, y) => x.primera.localeCompare(y.primera))) {
      const hecho = p.acciones.length ? p.acciones.map((x) => `${textoAccion(x)} (${horaDe(x.hora)})`).join("; ") : "solo consulta";
      lineas.push(`• ${nombrePropio(p.nombre) || "Sin nombre"} (CC ${p.cedula}), ${horaDe(p.primera)}: ${hecho}`);
    }
    for (const x of d.otras) lineas.push(`• ${textoAccion(x)} (${horaDe(x.hora)})`);
    return lineas.join("\n");
  }

  const dialogoDia = el("dialog", { class: "dialogo-axio dialogo-dia", "aria-labelledby": "dia-titulo" });
  document.body.append(dialogoDia);
  dialogoDia.addEventListener("click", (ev) => { if (ev.target === dialogoDia || ev.target.closest("[data-cerrar]")) dialogoDia.close(); });

  // aviso: una línea arriba (p. ej. «la jornada termina a las 4:30»).
  function mostrarTuDia(aviso) {
    const d = leerDia();
    const c = cuentasDia(d);
    const personas = [...d.personas].sort((x, y) => (y.ultima || "").localeCompare(x.ultima || ""));
    const desde = d.personas.length ? d.personas.map((p) => p.primera).sort()[0] : null;
    const fecha = new Date().toLocaleDateString("es-CO", { weekday: "long", day: "numeric", month: "long" });
    const cifraDia = (n, etiqueta, detalle) => el("div", { class: "dia-cifra" + (n ? "" : " cero") },
      el("strong", { text: String(n) }), el("span", { text: etiqueta }), detalle ? el("em", { text: detalle }) : null);
    const chip = (x) => el("span", { class: "dia-chip dia-" + (x.resultado || x.tipo) }, textoAccion(x), el("small", { text: horaDe(x.hora) }));
    const lista = personas.length
      ? el("ol", { class: "dia-lista" }, ...personas.map((p) => el("li", { class: "dia-fila" },
        el("button", { type: "button", class: "dia-persona", title: "Volver a buscar a esta persona",
          onclick: () => { dialogoDia.close(); campo.value = p.cedula_limpia; buscar(); } },
          el("span", { class: "dia-avatar", "aria-hidden": "true", text: iniciales(nombrePropio(p.nombre)) }),
          el("span", { class: "dia-quien" },
            el("strong", { text: nombrePropio(p.nombre) || "CC " + p.cedula }),
            el("span", { text: `CC ${p.cedula} · ${horaDe(p.primera)}${p.veces > 1 ? ` · ${p.veces} búsquedas` : ""}` }))),
        el("div", { class: "dia-acciones" }, ...(p.acciones.length ? p.acciones.map(chip) : [el("span", { class: "dia-chip dia-solo", text: "🔍 Solo consulta" })])))))
      : el("p", { class: "dia-vacio", text: "Todavía no has buscado a nadie hoy. Lo que hagas aparecerá aquí." });
    dialogoDia.replaceChildren(
      el("div", { class: "dialogo-axio-cabecera" },
        el("div", null,
          el("h2", { id: "dia-titulo", text: "Tu día" }),
          el("span", { class: "dialogo-axio-sub", text: fecha.charAt(0).toUpperCase() + fecha.slice(1) + (desde ? " · desde las " + horaDe(desde) : "") })),
        el("button", { class: "boton boton-texto boton-cerrar", type: "button", "aria-label": "Cerrar", "data-cerrar": "", text: "✕" })),
      el("div", { class: "dialogo-axio-cuerpo" },
        aviso ? el("p", { class: "dia-aviso", text: aviso }) : null,
        el("div", { class: "dia-cifras" },
          cifraDia(c.personas, c.personas === 1 ? "persona consultada" : "personas consultadas"),
          cifraDia(c.llamadas, c.llamadas === 1 ? "llamada" : "llamadas", c.llamadas ? contestaron(c.contestaron) : null),
          cifraDia(c.promesas, c.promesas === 1 ? "promesa de pago" : "promesas de pago", c.sumaPromesas ? pesos(c.sumaPromesas) : null),
          cifraDia(c.whatsapp, "WhatsApp"),
          cifraDia(c.cambios, c.cambios === 1 ? "cambio en hojas" : "cambios en hojas")),
        lista,
        d.otras.length ? el("div", { class: "dia-otras" }, el("strong", { text: "Otras acciones" }), el("div", { class: "dia-acciones" }, ...d.otras.map(chip))) : null),
      el("div", { class: "dialogo-axio-pie" },
        el("span", { text: "Solo en esta pestaña: se borra al cerrar la sesión." }),
        el("button", { class: "boton boton-chico", type: "button", text: "📋 Copiar resumen", disabled: !d.personas.length && !d.otras.length,
          onclick: (ev) => copiar(textoTuDia(leerDia()), "Resumen copiado: pégalo en un correo o un chat.", ev.currentTarget) })));
    if (!dialogoDia.open) dialogoDia.showModal();
  }

  // ------------------------------------------------------------------ plantillas de WhatsApp
  // Mensajes listos para revisar y enviar en WhatsApp (nada sale solo), con el nombre, los
  // créditos en mora, el último pago o la promesa ya escritos.
  const lineaDe = (x) => (x.e.tipo_credito && x.e.tipo_credito !== x.linea ? x.e.tipo_credito : x.linea);
  const enumerar = (lista) => (lista.length < 2 ? lista.join("") : lista.slice(0, -1).join(", ") + " y " + lista[lista.length - 1]);

  function plantillasWhatsapp(a, todos, promesa) {
    const nombre = nombrePropio(a.nombre);
    const saludo = `Hola${nombre ? ", " + nombre : ""}. Le saludamos del área de Cartera.`;
    const enMora = todos.filter((x) => x.estado.mora);
    const lineas = enumerar([...new Set(enMora.map(lineaDe))]);
    const ultimo = (a.pagos || []).find((p) => p.fecha);
    return [
      promesa ? { titulo: "Confirmar la promesa", detalle: "El acuerdo de esta llamada",
        texto: `${saludo}\nConfirmamos el acuerdo de la llamada de hoy: ${promesa.monto ? "un pago de " + pesos(promesa.monto) : "un pago"}${promesa.fecha ? " el " + fechaPromesa(promesa.fecha) : ""}. Le agradecemos enviarnos el comprobante cuando lo realice.\n¡Muchas gracias!` } : null,
      { titulo: "Estado de cuenta", detalle: enMora.length ? "Sus créditos en mora, con saldo" : "Saludo y quedamos atentos", texto: mensajeAsociado(a, todos) },
      enMora.length ? { titulo: "Recordatorio de cuota", detalle: "Si ya pagó, pide el comprobante",
        texto: `${saludo}\nLe recordamos que tiene pendiente el pago de ${enMora.length === 1 ? "su cuota de " : "sus cuotas de "}${lineas}. Si ya realizó el pago, por favor envíenos el comprobante para registrarlo.\n¡Muchas gracias!` } : null,
      enMora.length ? { titulo: "Propuesta de acuerdo", detalle: "Invita a acordar fecha y valor",
        texto: `${saludo}\nQueremos ayudarle a ponerse al día con ${lineas}. ¿Podemos acordar una fecha y un valor de pago que se ajusten a sus posibilidades?\nQuedamos atentos a su respuesta.` } : null,
      ultimo ? { titulo: "Confirmación de pago", detalle: `Su pago del ${fechaCorta(aFecha(ultimo.fecha))}`,
        texto: `${saludo}\nConfirmamos que recibimos su pago del ${fechaCorta(aFecha(ultimo.fecha))}${ultimo.valor ? " por " + pesos(ultimo.valor) : ""}. ¡Muchas gracias!` } : null,
      { titulo: "No logramos comunicarnos", detalle: "Después de una llamada sin respuesta",
        texto: `${saludo}\nIntentamos comunicarnos con usted por teléfono, sin éxito. Por favor escríbanos o llámenos cuando le sea posible.\n¡Muchas gracias!` },
    ].filter(Boolean);
  }

  const enlaceWhatsapp = (enlace, texto) => `${enlace}?text=${encodeURIComponent(texto)}`;

  // El botón de WhatsApp de la ficha con su ▾ para elegir el mensaje.
  function whatsappConPlantillas(a, todos) {
    const plantillas = plantillasWhatsapp(a, todos);
    const principal = botonWhatsapp(a.whatsapp, plantillas[0].texto);
    principal.addEventListener("click", () => anotarAccion({ tipo: "whatsapp", plantilla: plantillas[0].titulo }, a.cedula_limpia));
    const mas = el("button", { class: "boton boton-whatsapp boton-chico whatsapp-mas", type: "button", "aria-haspopup": "menu",
      "aria-label": "Elegir el mensaje de WhatsApp", title: "Elegir otro mensaje", text: "▾" });
    mas.addEventListener("click", (ev) => { ev.stopPropagation(); abrirMenuWhatsapp(mas, a, plantillasWhatsapp(a, todos)); });
    return el("span", { class: "whatsapp-grupo" }, principal, mas);
  }

  function abrirMenuWhatsapp(boton, a, plantillas) {
    document.querySelectorAll(".menu-whatsapp").forEach((m) => m.remove());
    const menuW = el("div", { class: "menu-whatsapp", popover: "auto", role: "menu", "aria-label": "Mensajes de WhatsApp" },
      el("p", { class: "menu-whatsapp-titulo", text: "Elige el mensaje" }),
      ...plantillas.map((p) => el("a", { class: "menu-whatsapp-item", role: "menuitem", href: enlaceWhatsapp(a.whatsapp, p.texto),
        target: "_blank", rel: "noopener noreferrer", title: p.texto,
        onclick: () => { anotarAccion({ tipo: "whatsapp", plantilla: p.titulo }, a.cedula_limpia); menuW.hidePopover(); } },
        el("strong", { text: p.titulo }), el("span", { text: p.detalle }))),
      el("p", { class: "menu-whatsapp-pie", text: "Se abre en WhatsApp para revisarlo antes de enviar." }));
    (boton.closest("dialog, .panel-llamada") || document.body).append(menuW);
    menuW.addEventListener("toggle", (e) => { if (e.newState === "closed") menuW.remove(); });
    menuW.addEventListener("keydown", (e) => {
      const items = [...menuW.querySelectorAll(".menu-whatsapp-item")];
      const k = items.indexOf(document.activeElement);
      if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); items[(k + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length].focus(); }
    });
    menuW.showPopover();
    const r = boton.getBoundingClientRect(), m = menuW.getBoundingClientRect();
    const izquierda = Math.max(8, Math.min(window.innerWidth - m.width - 8, r.right - m.width));
    const arriba = r.bottom + 6 + m.height > window.innerHeight - 8 ? Math.max(8, r.top - 6 - m.height) : r.bottom + 6;
    menuW.style.left = izquierda + "px";
    menuW.style.top = arriba + "px";
    menuW.querySelector(".menu-whatsapp-item").focus();
  }

  // ------------------------------------------------------------------ modo llamada
  // Un panel al costado con lo que hace falta mientras se habla con la persona: nombre,
  // celular, lo que está en mora y el último pago. Abajo, el resultado en un toque (o con 1,
  // 2, 3, 4). Solo se anota en «Tu día»: no escribe en la Matriz ni en ninguna hoja.
  let panelLlamada = null;
  const celularDe = (enlace) => { const m = /wa\.me\/(\d+)/.exec(enlace || ""); return m ? m[1] : ""; };
  function celularLegible(n) {
    const local = n.length === 12 && n.startsWith("57") ? n.slice(2) : n;
    return local.length === 10 ? `${local.slice(0, 3)} ${local.slice(3, 6)} ${local.slice(6)}` : n;
  }
  const minutosSegundos = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;

  // Los créditos de la persona, primero los que están en mora (como en su ficha).
  function creditosDe(a) {
    const todos = (a.lineas || []).flatMap((l) => l.entradas.map((e) => ({ linea: l.linea, e, estado: estadoCredito(e) })));
    const peso = (x) => (x.estado.mora ? 0 : x.estado.mora === null ? 1 : 2);
    return todos.sort((x, y) => peso(x) - peso(y));
  }

  function cerrarLlamada() {
    if (!panelLlamada) return;
    clearInterval(panelLlamada.reloj);
    const p = panelLlamada;
    panelLlamada = null;
    p.classList.add("saliendo");
    setTimeout(() => p.remove(), 200);
  }

  function abrirLlamada(a) {
    cerrarLlamada();
    const todos = creditosDe(a);
    const celular = celularDe(a.whatsapp);
    const enMora = todos.filter((x) => x.estado.mora);
    const ultimo = (a.pagos || []).find((p) => p.fecha);
    const inicio = Date.now();
    const reloj = el("span", { class: "ll-reloj", title: "Tiempo desde que abriste el modo llamada", text: "0:00" });
    const dato = (etiqueta, valor, copiable, mensaje) => el("div", { class: "ll-dato" },
      el("span", { class: "ll-etiqueta", text: etiqueta }),
      el("strong", { text: valor }),
      copiable ? el("button", { class: "boton boton-texto ll-copiar", type: "button", title: "Copiar", "aria-label": "Copiar " + etiqueta.toLowerCase(),
        text: "📋", onclick: (ev) => copiar(copiable, mensaje, ev.currentTarget) }) : null);
    const situacion = enMora.length
      ? el("ul", { class: "ll-mora" }, ...enMora.map((x) => {
        const saldo = x.e.saldo_actual || x.e.saldo;
        return el("li", null,
          el("strong", { text: lineaDe(x) }),
          el("span", { text: [saldo ? "Saldo " + conPesos(saldo) : null,
            x.e.meses_mora ? `${x.e.meses_mora} ${x.e.meses_mora === "1" ? "mes" : "meses"} en mora` : null,
            x.e.fecha_ultimo_pago ? "último pago " + x.e.fecha_ultimo_pago : null].filter(Boolean).join(" · ") }));
      }))
      : el("p", { class: "ll-al-dia", text: todos.length ? "🟢 Al día en todos sus créditos" : "Sin créditos activos en las líneas" });

    const nota = el("input", { class: "ll-nota", type: "text", maxlength: "140", placeholder: "Nota (opcional): «llamar después de las 3»…", "aria-label": "Nota de la llamada" });
    const zonaResultado = el("div", { class: "ll-resultado" });
    const botonesResultado = el("div", { class: "ll-botones", role: "group", "aria-label": "Resultado de la llamada" },
      ...Object.entries(RESULTADOS_LLAMADA).map(([clave, r]) => el("button", { class: "ll-boton ll-" + clave, type: "button", "data-resultado": clave,
        onclick: () => (clave === "promesa" ? pedirPromesa() : anotar(clave)) },
        el("span", { class: "ll-icono", "aria-hidden": "true", text: r.icono }), el("span", { text: r.texto }), el("kbd", { text: r.tecla }))));
    const filaNota = el("div", { class: "ll-nota-fila" }, nota, botonVoz(nota));
    zonaResultado.append(botonesResultado, filaNota);

    function pedirPromesa() {
      const manana = new Date(Date.now() + 86400000);
      const fecha = el("input", { type: "date", class: "ll-fecha", "aria-label": "Fecha de la promesa",
        value: `${manana.getFullYear()}-${String(manana.getMonth() + 1).padStart(2, "0")}-${String(manana.getDate()).padStart(2, "0")}` });
      const monto = el("input", { type: "text", inputmode: "numeric", class: "ll-monto", placeholder: "Valor, p. ej. 500.000", "aria-label": "Valor prometido" });
      monto.addEventListener("input", () => {
        const n = soloDigitos(monto.value);
        monto.value = n ? formatoMiles.format(Number(n)) : "";
      });
      const guardar = () => anotar("promesa", { fecha: fecha.value, monto: Number(soloDigitos(monto.value)) || null });
      monto.addEventListener("keydown", (ev) => { if (ev.key === "Enter") { ev.preventDefault(); guardar(); } });
      zonaResultado.replaceChildren(
        el("p", { class: "ll-pregunta", text: "🤝 ¿Cuánto y cuándo va a pagar?" }),
        el("div", { class: "ll-promesa" },
          el("label", null, el("span", { text: "Valor" }), monto),
          el("label", null, el("span", { text: "Fecha" }), fecha)),
        filaNota,
        el("div", { class: "ll-acciones" },
          el("button", { class: "boton boton-chico", type: "button", text: "← Volver", onclick: () => zonaResultado.replaceChildren(botonesResultado, filaNota) }),
          el("button", { class: "boton boton-principal boton-chico", type: "button", text: "Anotar la promesa", onclick: guardar })));
      monto.focus();
    }

    function anotar(clave, extra = {}) {
      clearInterval(panel.reloj);
      const segundos = Math.round((Date.now() - inicio) / 1000);
      anotarAccion({ tipo: "llamada", resultado: clave, nota: nota.value.trim() || null, duracion: segundos, ...extra }, a.cedula_limpia);
      // La promesa también queda en la agenda del equipo, para el día que vence.
      const enAgenda = clave === "promesa" && extra.fecha
        ? cambiarAgenda("compromiso", { cedula: a.cedula_limpia, nombre: a.nombre || "", monto: extra.monto, fecha: extra.fecha, nota: nota.value.trim() })
        : null;
      const r = RESULTADOS_LLAMADA[clave];
      const plantillas = a.whatsapp ? plantillasWhatsapp(a, todos, clave === "promesa" ? extra : null) : [];
      const sugerida = clave === "no_contesto" ? plantillas.find((p) => p.titulo === "No logramos comunicarnos")
        : clave === "promesa" ? plantillas[0] : null;
      const enviar = sugerida ? el("a", { class: "boton boton-whatsapp boton-chico", href: enlaceWhatsapp(a.whatsapp, sugerida.texto), target: "_blank", rel: "noopener noreferrer",
        text: clave === "promesa" ? "💬 Confirmar por WhatsApp" : "💬 Avisar por WhatsApp",
        onclick: () => anotarAccion({ tipo: "whatsapp", plantilla: sugerida.titulo }, a.cedula_limpia) }) : null;
      zonaResultado.replaceChildren(
        el("div", { class: "ll-anotado" }, palomita("palomita ll-palomita"),
          el("div", null,
            el("strong", { text: `${r.icono} ${r.texto}` + (clave === "promesa" ? ": " + [extra.monto ? pesos(extra.monto) : null, extra.fecha ? "el " + fechaPromesa(extra.fecha) : null].filter(Boolean).join(" ") : "") }),
            el("span", { class: "ll-donde", text: `Anotado en «Tu día»${enAgenda ? " y en la agenda" : ""} · ${minutosSegundos(segundos)} de llamada` }))),
        el("div", { class: "ll-acciones" },
          enviar,
          el("button", { class: "boton boton-chico", type: "button", text: "🗓 Ver tu día", onclick: () => mostrarTuDia() }),
          el("button", { class: "boton boton-chico", type: "button", text: "Cerrar", onclick: cerrarLlamada })));
      panel.focus({ preventScroll: true });
      if (enAgenda) {
        enAgenda.then((ok) => {
          const donde = zonaResultado.querySelector(".ll-donde");
          if (!ok && donde) donde.textContent = `Anotado en «Tu día» · no se pudo guardar en la agenda · ${minutosSegundos(segundos)} de llamada`;
        });
      }
    }

    // Lo que el equipo ya sabe de la persona: promesas pendientes y notas.
    const pendientesLlamada = compromisosDe(a.cedula_limpia).filter((c) => c.estado === "pendiente");
    const notasLlamada = notasDe(a.cedula_limpia).slice(0, 3);
    const previoLlamada = pendientesLlamada.length || notasLlamada.length
      ? el("div", { class: "ll-equipo" },
        ...pendientesLlamada.map((c) => el("p", { class: "ll-promesa-previa ag-" + estadoCompromiso(c) },
          `🤝 Ya prometió ${c.monto ? pesos(c.monto) : "un pago"} el ${fechaPromesa(c.fecha)} `, el("strong", { text: "· " + cuandoCompromiso(c) }))),
        ...notasLlamada.map((n) => el("p", { class: "ll-nota-previa" }, "📝 ", el("span", { text: n.texto }), el("small", { text: ` — ${autorDe(n)}` }))))
      : null;

    const nombre = nombrePropio(a.nombre) || "CC " + a.cedula;
    const panel = el("aside", { class: "panel-llamada", role: "dialog", "aria-label": "Modo llamada con " + nombre, tabindex: "-1" },
      el("div", { class: "ll-cabecera" },
        el("span", { class: "ll-pulso", "aria-hidden": "true" }),
        el("span", { class: "ll-titulo", text: "Modo llamada" }),
        reloj,
        el("button", { class: "boton boton-texto boton-cerrar", type: "button", "aria-label": "Cerrar el modo llamada", text: "✕", onclick: cerrarLlamada })),
      el("div", { class: "ll-cuerpo" },
        el("div", { class: "ll-persona" },
          el("span", { class: "asociado-avatar ll-avatar", "aria-hidden": "true", text: iniciales(nombrePropio(a.nombre)) }),
          el("div", null, el("strong", { class: "ll-nombre", text: nombre }), el("span", { class: "ll-cc", text: "CC " + a.cedula }))),
        el("div", { class: "ll-datos" },
          celular ? dato("Celular", celularLegible(celular), celularLegible(celular).replace(/\s/g, ""), "Celular copiado.")
            : el("div", { class: "ll-dato ll-falta" }, el("span", { class: "ll-etiqueta", text: "Celular" }), el("span", { text: "No está en el directorio de WhatsApp" })),
          el("div", { class: "ll-par" },
            dato("Cédula", a.cedula, a.cedula_limpia, "Cédula copiada."),
            dato("Último pago", ultimo ? `${fechaCorta(aFecha(ultimo.fecha))}${ultimo.valor ? " · " + pesos(ultimo.valor) : ""}` : "Sin pagos en Extractos"))),
        el("p", { class: "ll-subtitulo", text: enMora.length ? `🔴 ${plural(enMora.length, "crédito en mora", "créditos en mora")}` : "Créditos" }),
        situacion,
        previoLlamada,
        el("p", { class: "ll-subtitulo", text: "¿Cómo terminó la llamada?" }),
        zonaResultado,
        el("p", { class: "ll-pie", text: "Se anota en «Tu día»; las promesas, también en la agenda del equipo. No cambia la Matriz ni ninguna hoja." })));
    panel.reloj = setInterval(() => { reloj.textContent = minutosSegundos(Math.round((Date.now() - inicio) / 1000)); }, 1000);
    panel.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape") { ev.preventDefault(); cerrarLlamada(); return; }
      if (escribiendo(ev.target) || ev.ctrlKey || ev.metaKey || ev.altKey || !botonesResultado.isConnected) return;
      const clave = Object.keys(RESULTADOS_LLAMADA).find((k) => RESULTADOS_LLAMADA[k].tecla === ev.key);
      if (clave) { ev.preventDefault(); botonesResultado.querySelector(`[data-resultado="${clave}"]`).click(); }
    });
    panelLlamada = panel;
    document.body.append(panel);
    panel.focus({ preventScroll: true });
  }

  // Esc cierra el panel aunque el foco ya no esté en él (si no hay una ventana encima).
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && panelLlamada && !ev.defaultPrevented && !document.querySelector("dialog[open], .menu-whatsapp:popover-open")) cerrarLlamada();
  });

  // ------------------------------------------------------------------ portapapeles inteligente
  // Al volver a Axio con una cédula copiada en otro programa (Siasoft, un correo, Excel), se
  // ofrece buscarla: Enter la busca. Se activa una vez (el navegador pide permiso para leer
  // lo copiado) y se apaga desde el menú. Solo mira cifras que parecen una cédula.
  const CLAVE_PORTAPAPELES = "axio.portapapeles";   // "si" | "no" | sin decidir
  let ultimaOfrecida = "";
  let temporizadorOferta = null;
  const oferta = el("div", { class: "oferta-portapapeles", role: "status", hidden: true });
  document.body.append(oferta);

  function preferenciaPortapapeles() {
    try { return sessionStorage.getItem(CLAVE_PORTAPAPELES) || ""; } catch (_) { return ""; }
  }
  function elegirPortapapeles(valor) {
    try { sessionStorage.setItem(CLAVE_PORTAPAPELES, valor); } catch (_) { /* sin almacenamiento */ }
  }
  function cedulaDe(texto) {
    const t = String(texto || "").trim();
    if (!t || t.length > 24 || !/^[\d.,\s-]+$/.test(t)) return "";
    const d = soloDigitos(t);
    return d.length >= 6 && d.length <= 10 ? d : "";
  }
  function quitarOferta() {
    clearTimeout(temporizadorOferta);
    oferta.hidden = true;
    oferta.replaceChildren();
  }
  function mostrarOferta(...hijos) {
    oferta.replaceChildren(...hijos, el("button", { class: "boton boton-texto oferta-cerrar", type: "button", "aria-label": "Cerrar", text: "✕", onclick: quitarOferta }));
    oferta.hidden = false;
    clearTimeout(temporizadorOferta);
    temporizadorOferta = setTimeout(quitarOferta, 14000);
  }
  async function permisoPortapapeles() {
    try { return (await navigator.permissions.query({ name: "clipboard-read" })).state; } catch (_) { return ""; }
  }
  async function mirarPortapapeles() {
    if (!navigator.clipboard || !navigator.clipboard.readText || document.hidden || velo.open || document.querySelector("dialog[open]")) return;
    let pref = preferenciaPortapapeles();
    if (pref === "no") return;
    if (pref !== "si") {
      // Si el navegador ya dio el permiso (otra sesión), se usa; si no, se invita una vez.
      if (await permisoPortapapeles() === "granted") { pref = "si"; elegirPortapapeles("si"); }
      else { invitarPortapapeles(); return; }
    }
    let texto;
    try { texto = await navigator.clipboard.readText(); } catch (_) { return; }
    const cedula = cedulaDe(texto);
    const enPantalla = busqueda && busqueda.asociado ? busqueda.asociado.cedula_limpia : "";
    if (!cedula || cedula === ultimaOfrecida || cedula === soloDigitos(campo.value) || cedula === enPantalla) return;
    ultimaOfrecida = cedula;
    mostrarOferta(
      el("span", { class: "oferta-icono", "aria-hidden": "true", text: "📋" }),
      el("span", { class: "oferta-texto" }, "Copiaste ", el("strong", { text: formatoMiles.format(Number(cedula)) })),
      el("button", { class: "boton boton-principal boton-chico", type: "button", onclick: () => buscarOfrecida(cedula) }, "Buscar ", el("kbd", { text: "Enter" })));
    oferta.dataset.cedula = cedula;
  }
  let invitado = false;
  function invitarPortapapeles() {
    if (invitado) return;
    invitado = true;
    mostrarOferta(
      el("span", { class: "oferta-icono", "aria-hidden": "true", text: "📋" }),
      el("span", { class: "oferta-texto", text: "¿Te ofrezco buscar las cédulas que copies en otros programas?" }),
      el("button", { class: "boton boton-principal boton-chico", type: "button", text: "Activar", onclick: async () => {
        quitarOferta();
        try {
          const texto = await navigator.clipboard.readText();   // aquí el navegador pide el permiso
          elegirPortapapeles("si");
          toast("Listo: cuando vuelvas con una cédula copiada, te ofrezco buscarla.");
          ultimaOfrecida = cedulaDe(texto);
        } catch (_) {
          toast("El navegador no dio el permiso. Puedes activarlo después desde tu menú.");
        }
      } }),
      el("button", { class: "boton boton-texto boton-chico", type: "button", text: "No, gracias", onclick: () => { elegirPortapapeles("no"); quitarOferta(); } }));
  }
  function buscarOfrecida(cedula) {
    quitarOferta();
    campo.value = cedula;
    buscar();
  }
  // Volver a la ventana de Axio (desde otro programa) es la señal para mirar lo copiado.
  let salioDeAxio = false;
  window.addEventListener("blur", () => { salioDeAxio = true; });
  window.addEventListener("focus", () => { if (salioDeAxio) { salioDeAxio = false; setTimeout(mirarPortapapeles, 120); } });
  document.addEventListener("keydown", (ev) => {
    if (oferta.hidden || !oferta.dataset.cedula) return;
    if (ev.key === "Escape") { quitarOferta(); return; }
    if (ev.key !== "Enter" || document.querySelector("dialog[open]") || (escribiendo(ev.target) && ev.target.value && ev.target !== campo)) return;
    if (ev.target === campo && campo.value.trim() && soloDigitos(campo.value) !== oferta.dataset.cedula) return;
    ev.preventDefault();
    buscarOfrecida(oferta.dataset.cedula);
  }, true);

  // ------------------------------------------------------------------ tamaño de la letra
  // A− / A+ en el menú de la persona: agranda el contenido (fichas, tablas, detalle), no la
  // ventana. Se recuerda en este navegador.
  const CLAVE_LETRA = "axio.letra";
  const NIVELES_LETRA = [90, 100, 110, 120, 135];
  function leerLetra() {
    try { const n = Number(sessionStorage.getItem(CLAVE_LETRA)); return NIVELES_LETRA.includes(n) ? n : 100; } catch (_) { return 100; }
  }
  function aplicarLetra(n) {
    if (n === 100) document.documentElement.style.removeProperty("--letra");
    else document.documentElement.style.setProperty("--letra", String(n / 100));
  }
  function cambiarLetra(paso) {
    const i = NIVELES_LETRA.indexOf(leerLetra());
    const n = paso === 0 ? 100 : NIVELES_LETRA[Math.max(0, Math.min(NIVELES_LETRA.length - 1, i + paso))];
    try { n === 100 ? sessionStorage.removeItem(CLAVE_LETRA) : sessionStorage.setItem(CLAVE_LETRA, String(n)); } catch (_) { /* sin almacenamiento */ }
    aplicarLetra(n);
    return n;
  }
  aplicarLetra(leerLetra());

  function selectorLetra() {
    const valor = el("button", { type: "button", class: "letra-valor", title: "Volver al tamaño normal", text: leerLetra() + " %" });
    const cambiar = (paso) => (ev) => { ev.stopPropagation(); valor.textContent = cambiarLetra(paso) + " %"; };
    valor.addEventListener("click", cambiar(0));
    return el("div", { class: "menu-tema menu-letra" },
      el("span", { class: "menu-titulo", text: "Tamaño de la letra" }),
      el("div", { class: "letra-control", role: "group", "aria-label": "Tamaño de la letra" },
        el("button", { type: "button", "aria-label": "Letra más pequeña", text: "A−", onclick: cambiar(-1) }),
        valor,
        el("button", { type: "button", class: "letra-grande", "aria-label": "Letra más grande", text: "A+", onclick: cambiar(1) })));
  }

  function opcionPortapapeles() {
    const activo = preferenciaPortapapeles() === "si";
    return el("label", { class: "menu-interruptor", title: "Al volver a Axio con una cédula copiada en otro programa, te ofrece buscarla" },
      el("input", { type: "checkbox", checked: activo, onchange: async (ev) => {
        if (!ev.target.checked) { elegirPortapapeles("no"); return; }
        try { await navigator.clipboard.readText(); elegirPortapapeles("si"); }
        catch (_) { ev.target.checked = false; toast("El navegador no dio el permiso para leer lo copiado."); }
      } }),
      el("span", { text: "Ofrecer buscar la cédula que copie" }));
  }

  // ------------------------------------------------------------------ atajos (tecla «?»)
  const dialogoAtajos = el("dialog", { class: "dialogo-axio dialogo-atajos", "aria-labelledby": "atajos-titulo" });
  document.body.append(dialogoAtajos);
  dialogoAtajos.addEventListener("click", (ev) => { if (ev.target === dialogoAtajos || ev.target.closest("[data-cerrar]")) dialogoAtajos.close(); });

  function mostrarAtajos() {
    const teclas = (lista) => el("span", { class: "atajo-teclas" },
      ...lista.flatMap((t, i) => [i ? el("span", { class: "atajo-mas", text: "+" }) : null, el("kbd", { text: t })]).filter(Boolean));
    const grupo = (titulo, filas) => el("section", { class: "atajos-grupo" }, el("h3", { text: titulo }),
      el("ul", null, ...filas.map(([t, que]) => el("li", null, teclas(t), el("span", { text: que })))));
    const conVisor = typeof window.axioMejorarEnlace === "function";
    dialogoAtajos.replaceChildren(
      el("div", { class: "dialogo-axio-cabecera" },
        el("div", null, el("h2", { id: "atajos-titulo", text: "Atajos de teclado" }), el("span", { class: "dialogo-axio-sub", text: "Para trabajar sin soltar el teclado" })),
        el("button", { class: "boton boton-texto boton-cerrar", type: "button", "aria-label": "Cerrar", "data-cerrar": "", text: "✕" })),
      el("div", { class: "dialogo-axio-cuerpo atajos-grupos" },
        grupo("En toda la página", [
          [["/"], "Ir al buscador"], [["Ctrl", "K"], "Paleta de comandos"], [["Ctrl", "Shift", "H"], "Ocultar la pantalla"],
          [["D"], "Tu día"], [["A"], "Agenda de compromisos"], [["R"], "Resumen de la semana"], [["V"], "Buscar varias cédulas"], [["?"], "Ver estos atajos"], [["Esc"], "Cerrar ventanas y menús"]]),
        grupo("Con una persona en pantalla", [
          [["I"], "Iniciar interacción (app de Corpentunida)"], [["L"], "Modo llamada"], [["1", "2", "3", "4"], "Resultado de la llamada (en el modo llamada)"],
          [["F"], "Fijarla (o quitarla) de los accesos rápidos"],
          [["Enter"], "Buscar la cédula que copiaste (cuando Axio lo ofrece)"]]),
        grupo("En las tablas de resultados", [
          [["J"], "Bajar a la siguiente fila"], [["K"], "Subir a la fila anterior"], [["Enter"], "Abrir el detalle de la fila"],
          [["Shift", "F10"], "Menú de acciones de la fila (o clic derecho)"]]),
        grupo("Con una lista de trabajo (Buscar varias cédulas)", [
          [["J"], "Siguiente persona de la lista"], [["K"], "Persona anterior"], [["X"], "Marcar o desmarcar como gestionada"],
          [["N"], "Siguiente cédula sin gestionar"], [["G"], "Marcar la de pantalla como gestionada y pasar a la siguiente"]]),
        conVisor ? grupo("En el visor de hojas", [
          [["Ctrl", "C"], "Copiar"], [["Ctrl", "V"], "Pegar"], [["Ctrl", "Z"], "Deshacer"], [["Ctrl", "F"], "Buscar en la hoja"],
          [["Enter"], "Escribir en la celda"], [["Alt", "↑ ↓"], "Cambiar de pestaña"], [["Ctrl", "rueda"], "Acercar o alejar"]]) : null),
      el("div", { class: "atajos-pie" },
        el("button", { class: "boton boton-chico", type: "button", text: "▶ Guía con videos",
          onclick: () => { dialogoAtajos.close(); setTimeout(() => abrirGuia(), 60); } }),
        el("button", { class: "boton boton-chico", type: "button", text: "✦ Ver el recorrido de bienvenida",
          onclick: () => { dialogoAtajos.close(); setTimeout(abrirRecorrido, 60); } })));
    if (!dialogoAtajos.open) dialogoAtajos.showModal();
  }

  // ------------------------------------------------------------------ buscar varias cédulas
  // Se pega una lista (de Excel, un correo, un chat) y se ve el estado de todas a la vez:
  // nombre, créditos en mora, saldo en mora y último pago. Pegar varias cédulas en el
  // buscador también abre esto. La lista no se pierde al abrir a una persona: queda en un
  // panel al lado («lista de trabajo») para ir de una en una y chulear las gestionadas. Vive
  // en esta pestaña (sessionStorage, como «Tu día») y se borra al cerrar la sesión.
  const MAXIMO_LISTA = 200;
  const CLAVE_LISTA = "axio_lista";
  const dialogoLista = el("dialog", { class: "dialogo-axio dialogo-lista", "aria-labelledby": "lista-titulo" });
  document.body.append(dialogoLista);
  dialogoLista.addEventListener("click", (ev) => { if (ev.target === dialogoLista || ev.target.closest("[data-cerrar]")) dialogoLista.close(); });
  const panelLista = el("aside", { class: "panel-lista", "aria-label": "Lista de trabajo", hidden: true });
  document.body.append(panelLista);
  let lista = leerLista();   // { filas: [{ cedula, estado, nombre, …, hecha, vista }], actual, plegada, ocultarHechas } o null
  let tareaLista = null;

  function leerLista() {
    try {
      const l = JSON.parse(sessionStorage.getItem(CLAVE_LISTA));
      if (l && Array.isArray(l.filas) && l.filas.length) return l;
    } catch (_) { /* sin almacenamiento */ }
    return null;
  }
  // Cada cambio se guarda y se pinta donde se esté viendo la lista (panel y ventana).
  function cambioLista() {
    try {
      if (lista) sessionStorage.setItem(CLAVE_LISTA, JSON.stringify(lista));
      else sessionStorage.removeItem(CLAVE_LISTA);
    } catch (_) { /* sin almacenamiento */ }
    pintarPanelLista();
    if (dialogoLista.open && dialogoLista.pintar) dialogoLista.pintar();
  }

  function cedulasDeTexto(texto) {
    const vistas = new Set();
    for (const trozo of String(texto || "").replace(/(\d)\.(?=\d{3}\b)/g, "$1").split(/\D+/)) {
      if (trozo.length >= 6 && trozo.length <= 10) vistas.add(trozo);
    }
    return [...vistas];
  }
  const numeroDe = (v) => { const n = Number(String(v || "").replace(/[^\d,-]/g, "").replace(/,/g, "")); return Number.isFinite(n) ? n : 0; };
  const claseFilaLista = (f) => (f.estado === "pendiente" ? "cargando" : f.estado === "error" ? "error" : f.mora > 0 ? "mora" : f.creditos ? "dia" : f.nombre ? "neutro" : "nada");
  const nombreFilaLista = (f) => (f.nombre ? nombrePropio(f.nombre) : "Cédula " + formatoMiles.format(Number(f.cedula)));

  // Una lista nueva: se conservan las marcas (gestionada / vista) de las cédulas que ya
  // estaban, y todas se buscan otra vez para traer el estado de ahora.
  function nuevaLista(cedulas) {
    const antes = new Map((lista ? lista.filas : []).map((f) => [f.cedula, f]));
    if (tareaLista) tareaLista.cancelada = true;
    tareaLista = null;
    lista = {
      filas: cedulas.map((c) => ({ cedula: c, estado: "pendiente", hecha: Boolean(antes.get(c) && antes.get(c).hecha), vista: Boolean(antes.get(c) && antes.get(c).vista) })),
      actual: lista && cedulas.includes(lista.actual) ? lista.actual : null,
      ocultarHechas: Boolean(lista && lista.ocultarHechas),
    };
    cambioLista();
    correrLista();
  }

  // Busca las cédulas pendientes, 3 a la vez. Sigue aunque se cierre la ventana; también
  // retoma lo que quedó a medias si se recargó la página.
  function correrLista() {
    if (!lista || tareaLista || !lista.filas.some((f) => f.estado === "pendiente")) return;
    const tarea = { cancelada: false, tomadas: new Set() };
    tareaLista = tarea;
    const filas = lista.filas;
    const libre = () => filas.find((x) => x.estado === "pendiente" && !tarea.tomadas.has(x));
    const siguiente = async () => {
      for (let f = libre(); f && !tarea.cancelada; f = libre()) {
        tarea.tomadas.add(f);
        const datos = {};
        try {
          let r = await apiJson("/api/buscar?q=" + encodeURIComponent(f.cedula));
          for (let intento = 0; r.status === 202 && intento < 30 && !tarea.cancelada; intento++) {   // las hojas aún cargan
            await new Promise((ok) => setTimeout(ok, 2000));
            r = await apiJson("/api/buscar?q=" + encodeURIComponent(f.cedula));
          }
          const a = r.datos && r.datos.asociado;
          if (a) {
            const todos = creditosDe(a);
            const enMora = todos.filter((x) => x.estado.mora);
            const ultimo = (a.pagos || []).find((p) => p.fecha);
            Object.assign(datos, {
              estado: "ok", nombre: a.nombre || "(sin nombre)", mora: enMora.length, creditos: todos.length,
              saldoMora: enMora.reduce((s, x) => s + numeroDe(x.e.saldo_actual || x.e.saldo), 0),
              textoEstado: enMora.length ? `🔴 ${plural(enMora.length, "en mora", "en mora")}` : todos.length ? "🟢 Al día" : "⚪ Sin créditos",
              ultimoPago: ultimo ? `${fechaCorta(aFecha(ultimo.fecha))}${ultimo.valor ? " · " + pesos(ultimo.valor) : ""}` : "",
            });
          } else {
            const enExtractos = r.datos && (r.datos.grupos || []).some((g) => (g.filas || []).length);
            Object.assign(datos, { estado: "ok", nombre: "", mora: 0, textoEstado: enExtractos ? "Solo en Extractos" : "No encontrada" });
          }
        } catch (_) {
          Object.assign(datos, { estado: "error", textoEstado: "⚠️ Error" });
        }
        if (tarea.cancelada) return;
        Object.assign(f, datos);
        cambioLista();
        tituloAvance(filas.filter((x) => x.estado !== "pendiente").length, filas.length, "Buscando cédulas");
      }
    };
    Promise.all([siguiente(), siguiente(), siguiente()]).then(() => {
      if (tarea.cancelada) { tituloNormal(); return; }
      tareaLista = null;
      anotarAccion({ tipo: "lista", texto: `Búsqueda por lista: ${plural(filas.length, "cédula", "cédulas")}` }, null);
      cambioLista();
      const conMora = filas.filter((x) => x.mora > 0).length;
      terminoAlgo("La lista está lista", `${plural(filas.length, "cédula buscada", "cédulas buscadas")} · ${plural(conMora, "con mora", "con mora")}.`);
    });
  }

  function abrirBuscarVarias(texto) {
    const area = el("textarea", { class: "lista-entrada", rows: "5", spellcheck: "false", "aria-label": "Cédulas a buscar",
      placeholder: "Pega aquí las cédulas: una por línea, o separadas por comas o espacios.\nSirve copiar una columna de Excel." });
    area.value = texto || (lista ? lista.filas.map((f) => f.cedula).join("\n") : "");
    const contador = el("span", { class: "lista-contador" });
    const actualizarContador = () => {
      const n = cedulasDeTexto(area.value).length;
      contador.textContent = n ? `${plural(Math.min(n, MAXIMO_LISTA), "cédula", "cédulas")}${n > MAXIMO_LISTA ? ` (de ${n}: máximo ${MAXIMO_LISTA})` : ""}` : "";
      botonBuscar.disabled = !n;
    };
    const botonBuscar = el("button", { class: "boton boton-principal boton-chico", type: "button", text: lista ? "Buscar otra vez" : "Buscar todas",
      title: lista ? "Vuelve a buscar las cédulas del cuadro; las marcas de gestionada se conservan" : null,
      onclick: () => { nuevaLista(cedulasDeTexto(area.value).slice(0, MAXIMO_LISTA)); botonBuscar.textContent = "Buscar otra vez"; montarTablaLista(zona); } });
    area.addEventListener("input", actualizarContador);
    area.addEventListener("keydown", (ev) => { if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey)) { ev.preventDefault(); botonBuscar.click(); } });
    // También desde un archivo (o arrastrándolo a cualquier parte de la página).
    const elegirArchivo = el("input", { type: "file", accept: ".xlsx,.xlsm,.csv,.txt,.tsv", hidden: true,
      onchange: (ev) => { usarArchivoCedulas(ev.target.files[0]); ev.target.value = ""; } });
    const botonArchivo = el("button", { class: "boton boton-chico", type: "button", text: "📎 Desde un archivo",
      title: "Un Excel (.xlsx) o CSV con una columna de cédulas. También puedes arrastrarlo a la página.", onclick: () => elegirArchivo.click() });
    const zona = el("div", { class: "lista-zona" });
    dialogoLista.pintar = null;
    dialogoLista.replaceChildren(
      el("div", { class: "dialogo-axio-cabecera" },
        el("div", null, el("h2", { id: "lista-titulo", text: "Buscar varias cédulas" }),
          el("span", { class: "dialogo-axio-sub", text: "Toca una persona para verla: la lista queda al lado para seguir con las demás" })),
        el("button", { class: "boton boton-texto boton-cerrar", type: "button", "aria-label": "Cerrar", "data-cerrar": "", text: "✕" })),
      el("div", { class: "dialogo-axio-cuerpo" },
        area,
        el("div", { class: "lista-barra" }, contador, el("div", { class: "fila-flex" }, botonArchivo, elegirArchivo, botonBuscar)),
        zona));
    actualizarContador();
    if (lista && !texto) montarTablaLista(zona);
    if (!dialogoLista.open) dialogoLista.showModal();
    if (texto && cedulasDeTexto(texto).length) botonBuscar.click(); else if (!lista) area.focus();
  }

  function montarTablaLista(zona) {
    const avance = el("div", { class: "lista-avance", role: "progressbar", "aria-valuemin": "0" }, el("span"));
    const resumen = el("p", { class: "lista-resumen", "aria-live": "polite" });
    const cuerpoTabla = el("tbody");
    const soloMora = el("input", { type: "checkbox" });
    const copiarTabla = el("button", { class: "boton boton-chico", type: "button", text: "📋 Copiar tabla",
      title: "Para pegar en Excel o en Google Sheets",
      onclick: (ev) => copiar(tsvLista(lista.filas), "Tabla copiada: pégala en Excel o en Google Sheets.", ev.currentTarget) });
    const empezar = el("button", { class: "boton boton-principal boton-chico", type: "button", text: "Empezar a gestionar →",
      title: "Abre la primera persona sin gestionar; la lista queda al lado",
      onclick: () => moverEnLista(1, true) });
    soloMora.addEventListener("change", pintar);
    zona.replaceChildren(avance, resumen,
      el("div", { class: "lista-tabla-envoltura" },
        el("table", { class: "lista-tabla" },
          el("thead", null, el("tr", null, el("th", { class: "lista-check", title: "Gestionada", text: "✓" }),
            ...["Cédula", "Nombre", "Estado", "Saldo en mora", "Último pago"].map((t) => el("th", { text: t })))),
          cuerpoTabla)),
      el("div", { class: "lista-barra" }, el("label", { class: "lista-filtro" }, soloMora, " Solo las que tienen mora"),
        el("div", { class: "fila-flex" }, copiarTabla, empezar)));

    function pintar() {
      if (!lista) return;
      const filas = lista.filas;
      cuerpoTabla.replaceChildren(...filas.filter((f) => !soloMora.checked || f.mora > 0).map((f) => {
        const tr = el("tr", { class: "lista-" + claseFilaLista(f) + (f.hecha ? " lista-hecha" : ""), tabindex: "0", title: "Ver a esta persona" },
          el("td", { class: "lista-check" }, casillaGestionada(f)),
          el("td", { class: "num", text: formatoMiles.format(Number(f.cedula)) }),
          el("td", { text: f.estado === "pendiente" ? "…" : f.nombre ? nombrePropio(f.nombre) : f.estado === "error" ? "No se pudo buscar" : "—" }),
          el("td", null, el("span", { class: "lista-estado", text: f.textoEstado || (f.estado === "pendiente" ? "Buscando…" : "") })),
          el("td", { class: "num", text: f.saldoMora ? pesos(f.saldoMora) : "" }),
          el("td", { text: f.ultimoPago || "" }));
        tr.addEventListener("click", (ev) => { if (!ev.target.closest("input")) irAFila(f); });
        tr.addEventListener("keydown", (ev) => { if (ev.key === "Enter" && ev.target === tr) irAFila(f); });
        return tr;
      }));
      const listas = filas.filter((f) => f.estado !== "pendiente").length;
      avance.firstChild.style.width = `${(listas / filas.length) * 100}%`;
      avance.setAttribute("aria-valuemax", String(filas.length));
      avance.setAttribute("aria-valuenow", String(listas));
      avance.classList.toggle("listo", listas === filas.length);
      if (listas < filas.length) {
        resumen.textContent = `Buscando… ${listas} de ${filas.length}`;
      } else {
        const conMora = filas.filter((f) => f.mora > 0);
        const sinFicha = filas.filter((f) => f.estado === "ok" && !f.nombre).length;
        const gestionadas = filas.filter((f) => f.hecha).length;
        resumen.textContent = `${plural(filas.length, "cédula", "cédulas")} · ${plural(conMora.length, "con mora", "con mora")}`
          + (conMora.length ? ` (${pesos(conMora.reduce((s, f) => s + f.saldoMora, 0))})` : "") + (sinFicha ? ` · ${sinFicha} sin ficha` : "")
          + (gestionadas ? ` · ✓ ${gestionadas} gestionadas` : "");
      }
      copiarTabla.disabled = listas < filas.length;
      empezar.textContent = lista.actual ? "Seguir gestionando →" : "Empezar a gestionar →";
    }
    dialogoLista.pintar = pintar;
    pintar();
  }

  function casillaGestionada(f) {
    const casilla = el("input", { type: "checkbox", class: "lista-casilla", "aria-label": "Gestionada: " + nombreFilaLista(f), title: "Marcar como gestionada" });
    casilla.checked = Boolean(f.hecha);
    casilla.addEventListener("click", (ev) => ev.stopPropagation());
    casilla.addEventListener("change", () => marcarGestionada(f, casilla.checked));
    return casilla;
  }

  function marcarGestionada(f, valor) {
    f.hecha = valor;
    if (valor) anotarAccion({ tipo: "lista", texto: "Gestionada en la lista de trabajo" }, f.cedula);
    cambioLista();
    if (valor) vibrar();
    if (valor && lista.filas.every((x) => x.hecha)) {
      const n = lista.filas.length;
      celebrar(`Lista completa · ${n} de ${n} gestionadas`, panelLista.hidden ? null : panelLista);
    }
  }

  function irAFila(f) {
    if (!lista) return;
    if (dialogoLista.open) dialogoLista.close();
    lista.actual = f.cedula;
    lista.plegada = false;
    f.vista = true;
    cambioLista();
    campo.value = f.cedula;
    buscar();
  }

  // paso 1 / -1. soloPendientes: salta las gestionadas y, al llegar al final, vuelve a empezar.
  function moverEnLista(paso, soloPendientes) {
    if (!lista) return;
    const filas = lista.filas;
    const n = filas.length;
    const i = filas.findIndex((f) => f.cedula === lista.actual);
    const orden = [];
    if (i < 0) {
      orden.push(...(paso > 0 ? filas : [...filas].reverse()));
    } else {
      for (let k = 1; k < n; k++) {
        const j = i + paso * k;
        if (j >= 0 && j < n) orden.push(filas[j]);
        else if (soloPendientes) orden.push(filas[(j % n + n) % n]);
      }
    }
    const destino = orden.find((f) => !soloPendientes || !f.hecha);
    if (destino) irAFila(destino);
    else if (soloPendientes) toast(filas.every((f) => f.hecha) ? "🎉 ¡Lista terminada! No quedan cédulas sin gestionar." : "No hay más cédulas sin gestionar.");
  }

  function gestionadaYSiguiente() {
    const f = lista && lista.filas.find((x) => x.cedula === lista.actual);
    if (f && !f.hecha) marcarGestionada(f, true);
    if (lista && lista.filas.some((x) => !x.hecha)) moverEnLista(1, true);
  }

  // Una búsqueda hecha a mano de una cédula de la lista también la marca como vista.
  function seguirEnLista(datos, termino) {
    if (!lista) return;
    const cedula = (datos && datos.asociado && soloDigitos(datos.asociado.cedula_limpia)) || soloDigitos(termino);
    const f = lista.filas.find((x) => x.cedula === cedula);
    if (!f || (lista.actual === f.cedula && f.vista)) return;
    lista.actual = f.cedula;
    f.vista = true;
    cambioLista();
  }

  function cerrarLista() {
    if (tareaLista) tareaLista.cancelada = true;
    tareaLista = null;
    lista = null;
    cambioLista();
  }

  // El panel: a la izquierda en pantallas anchas (el contenido se corre), abajo en el
  // celular. Plegado queda una pastilla con el avance.
  function pintarPanelLista() {
    document.body.classList.toggle("con-lista", Boolean(lista && !lista.plegada));
    if (!lista) { panelLista.hidden = true; panelLista.replaceChildren(); return; }
    const barra = $(".barra");
    if (barra) panelLista.style.setProperty("--arriba", Math.round(barra.getBoundingClientRect().height + 12) + "px");
    panelLista.hidden = false;
    panelLista.classList.toggle("plegado", Boolean(lista.plegada));
    const filas = lista.filas;
    const hechas = filas.filter((f) => f.hecha).length;
    const buscando = filas.filter((f) => f.estado === "pendiente").length;
    if (lista.plegada) {
      panelLista.replaceChildren(el("button", { class: "pl-pastilla", type: "button", title: "Abrir la lista de trabajo",
        onclick: () => { lista.plegada = false; cambioLista(); } },
      "📋 Lista ", el("strong", { text: `${hechas}/${filas.length}` })));
      return;
    }
    const boton = (texto, titulo, accion) => el("button", { class: "boton boton-texto pl-icono", type: "button", title: titulo, "aria-label": titulo, text: texto, onclick: accion });
    const cerrar = boton("✕", "Cerrar la lista", () => {
      const quedan = filas.filter((f) => !f.hecha).length;
      if (!quedan || cerrar.dataset.confirmar) { cerrarLista(); return; }
      cerrar.dataset.confirmar = "1";
      cerrar.textContent = `¿Cerrar? Quedan ${quedan}`;
      cerrar.classList.add("pl-confirmar");
      setTimeout(() => {
        if (!cerrar.isConnected) return;
        delete cerrar.dataset.confirmar;
        cerrar.textContent = "✕";
        cerrar.classList.remove("pl-confirmar");
      }, 3500);
    });
    const ocultar = el("input", { type: "checkbox" });
    ocultar.checked = Boolean(lista.ocultarHechas);
    ocultar.addEventListener("change", () => { lista.ocultarHechas = ocultar.checked; cambioLista(); });
    const visibles = filas.filter((f) => !lista.ocultarHechas || !f.hecha || f.cedula === lista.actual);
    const ul = el("ul", { class: "pl-filas" }, ...visibles.map((f) => conDeslizar(el("li", {
      class: "pl-fila lista-" + claseFilaLista(f) + (f.cedula === lista.actual ? " actual" : "") + (f.hecha ? " hecha" : ""),
      "data-cedula": f.cedula,
      title: tactil.matches ? "Desliza a la derecha para marcarla como gestionada" : null,
      "aria-current": f.cedula === lista.actual ? "true" : null },
    casillaGestionada(f),
    el("button", { class: "pl-ir", type: "button", title: "Ver a esta persona", onclick: () => irAFila(f) },
      el("span", { class: "pl-nombre", text: nombreFilaLista(f) }),
      el("span", { class: "pl-sub" },
        f.nombre ? formatoMiles.format(Number(f.cedula)) + " · " : "",
        el("span", { class: "lista-estado", text: f.textoEstado || "Buscando…" }))),
    f.vista && !f.hecha && f.cedula !== lista.actual ? el("span", { class: "pl-vista", title: "Ya la abriste", text: "👁" }) : null), f)));
    if (!visibles.length) ul.append(el("li", { class: "pl-vacia", text: "🎉 Todas gestionadas" }));
    const actual = filas.find((f) => f.cedula === lista.actual);
    panelLista.replaceChildren(
      el("div", { class: "pl-cabecera" },
        el("div", { class: "pl-titulo" },
          el("strong", { text: "Lista de trabajo" }),
          el("span", { text: buscando ? `Buscando… ${filas.length - buscando} de ${filas.length}` : `${hechas} de ${filas.length} gestionadas` })),
        boton("⤢", "Ver la tabla completa", () => abrirBuscarVarias()),
        boton("–", "Plegar la lista", () => { lista.plegada = true; cambioLista(); }),
        cerrar),
      el("div", { class: "lista-avance pl-avance" }, el("span", { style: `width:${(hechas / filas.length) * 100}%` })),
      el("label", { class: "lista-filtro pl-filtro" }, ocultar, " Ocultar las gestionadas"),
      ul,
      el("div", { class: "pl-pie" },
        boton("←", "Anterior (sin saltar ninguna)", () => moverEnLista(-1, false)),
        el("button", { class: "boton boton-principal boton-chico pl-siguiente", type: "button",
          title: "Marca la persona en pantalla como gestionada y abre la siguiente sin gestionar (G)",
          disabled: hechas === filas.length,
          onclick: gestionadaYSiguiente, text: actual && !actual.hecha ? "✓ Gestionada y siguiente" : "Siguiente sin gestionar" }),
        boton("→", "Siguiente sin gestionar (N)", () => moverEnLista(1, true))));
    const enPantalla = ul.querySelector(".actual");
    if (enPantalla) enPantalla.scrollIntoView({ block: "nearest" });
  }

  // Cada fila del panel se puede deslizar en el celular (ver «deslizar para chulear»).
  const conDeslizar = (li, f) => { deslizable(li, f); return li; };

  function tsvLista(filas) {
    const lineas = [["Cédula", "Nombre", "Estado", "Créditos en mora", "Saldo en mora", "Último pago", "Gestionada"].join("\t")];
    for (const f of filas) {
      lineas.push([f.cedula, nombrePropio(f.nombre) || "", (f.textoEstado || "").replace(/^\S+\s/, ""), f.mora || 0, f.saldoMora ? Math.round(f.saldoMora) : "", f.ultimoPago || "", f.hecha ? "Sí" : ""].join("\t"));
    }
    return lineas.join("\n");
  }

  // Al recargar la página la lista sigue ahí; si quedaron cédulas por buscar, se retoman.
  pintarPanelLista();
  correrLista();

  // Pegar varias cédulas en el buscador abre la búsqueda por lista con ellas.
  campo.addEventListener("paste", (ev) => {
    const texto = (ev.clipboardData || window.clipboardData).getData("text");
    if (cedulasDeTexto(texto).length < 2) return;
    ev.preventDefault();
    abrirBuscarVarias(texto);
  });

  const formSalir = document.querySelector('form[action$="logout"]');
  if (formSalir) formSalir.addEventListener("submit", olvidarDia);

  // ------------------------------------------------------------------ ocultar la pantalla
  // La sesión puede quedar abierta toda la jornada: si alguien se acerca al puesto, los saldos
  // y las cédulas no deberían quedar a la vista (Ley 1581). Ctrl+Shift+H, el botón del ojo o
  // la paleta los tapan con un velo desenfocado, sin cerrar la sesión ni perder nada. También
  // sale solo tras data-velo minutos sin tocar la página (5 por defecto; 0 = nunca). Cualquier
  // tecla o clic lo quita. Es un <dialog> modal: queda encima de todo, también de las ventanas
  // ya abiertas (el detalle, el visor de hojas), y bloquea la página mientras está puesto.
  const MINUTOS_VELO = Number(document.body.dataset.velo ?? 5);
  const logoVelo = document.querySelector(".logo-barra svg");
  const velo = el("dialog", { class: "velo-privacidad", "aria-label": "Pantalla oculta" },
    el("div", { class: "velo-tarjeta" },
      logoVelo ? el("span", { class: "velo-logo", "aria-hidden": "true" }, logoVelo.cloneNode(true)) : null,
      el("strong", { class: "velo-titulo", text: "Pantalla oculta" }),
      el("span", { class: "velo-texto", text: "Tu sesión sigue abierta y nada se perdió. Toca cualquier tecla o haz clic para volver." }),
      el("span", { class: "velo-atajo" }, "Para ocultarla otra vez: ", el("kbd", { text: "Ctrl" }), " + ", el("kbd", { text: "Shift" }), " + ", el("kbd", { text: "H" }))));
  document.body.append(velo);
  let ultimoMovimiento = Date.now();

  function mostrarVelo() {
    if (velo.open) return;
    // Lo que flota en la capa superior (sugerencias, tarjeta de una hoja) se cierra antes.
    document.querySelectorAll(":popover-open").forEach((p) => { try { p.hidePopover(); } catch (_) { /* ya cerrado */ } });
    velo.showModal();
  }
  function quitarVelo() {
    if (!velo.open) return;
    velo.classList.add("saliendo");
    setTimeout(() => { velo.classList.remove("saliendo"); velo.close(); }, 220);
    ultimoMovimiento = Date.now();
  }
  // Con el velo puesto, la primera tecla o el primer clic solo lo quitan: no llegan a la
  // página (una letra no se escribe en el buscador, un clic no abre una fila).
  window.addEventListener("keydown", (ev) => {
    if (velo.open) {
      if (["Shift", "Control", "Alt", "Meta"].includes(ev.key)) return;
      ev.preventDefault();
      ev.stopImmediatePropagation();
      quitarVelo();
      return;
    }
    if ((ev.ctrlKey || ev.metaKey) && ev.shiftKey && ev.code === "KeyH") {
      ev.preventDefault();
      mostrarVelo();
    }
  }, true);
  velo.addEventListener("click", quitarVelo);
  velo.addEventListener("cancel", (ev) => { ev.preventDefault(); quitarVelo(); });

  for (const evento of ["pointerdown", "pointermove", "keydown", "wheel", "touchstart"]) {
    document.addEventListener(evento, () => { if (!velo.open) ultimoMovimiento = Date.now(); }, { capture: true, passive: true });
  }
  if (MINUTOS_VELO > 0) {
    const revisarVelo = () => { if (Date.now() - ultimoMovimiento >= MINUTOS_VELO * 60000) mostrarVelo(); };
    setInterval(revisarVelo, 5000);
    document.addEventListener("visibilitychange", () => { if (!document.hidden) revisarVelo(); });
  }

  // El botón del ojo, en la barra de arriba, junto al nombre de la persona.
  const ojoTachado = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  ojoTachado.setAttribute("viewBox", "0 0 24 24");
  ojoTachado.setAttribute("aria-hidden", "true");
  for (const d of ["M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94", "M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19",
    "M14.12 14.12a3 3 0 1 1-4.24-4.24", "M1 1l22 22"]) {
    const trazo = document.createElementNS("http://www.w3.org/2000/svg", "path");
    trazo.setAttribute("d", d);
    ojoTachado.append(trazo);
  }
  if (zonaUsuario) {
    zonaUsuario.before(el("button", { class: "boton boton-texto boton-velo", type: "button", title: "Ocultar la pantalla (Ctrl+Shift+H)",
      "aria-label": "Ocultar la pantalla", onclick: mostrarVelo }, ojoTachado, el("span", { class: "boton-velo-texto", text: "Ocultar" })));
  }

  // ------------------------------------------------------------------ celebración
  // Al terminar algo grande (la lista de trabajo completa): chispas doradas suben desde donde
  // se trabajó y se juntan en los tres puntos del logo, que destellan; abajo, un cartel corto.
  // Es la despedida al revés: la marca recoge el trabajo hecho.
  function celebrar(texto, desde) {
    vibrar([14, 60, 14, 60, 28]);
    const cartel = el("div", { class: "celebracion", role: "status" },
      el("span", { class: "cel-puntos", "aria-hidden": "true" }, el("i"), el("i"), el("i")),
      el("strong", { text: texto }));
    document.body.append(cartel);
    setTimeout(() => { cartel.classList.add("saliendo"); setTimeout(() => cartel.remove(), 450); }, 3400);
    if (sinMovimiento() || !logoBarra || !logoBarra.getClientRects().length) return;
    const d = logoBarra.getBoundingClientRect();
    const k = d.width / 64;
    const destinos = [[41, 9], [50, 13], [55.5, 22]].map(([x, y]) => [d.left + x * k, d.top + y * k]);
    const r = (desde && desde.isConnected && desde.getClientRects().length ? desde : cartel).getBoundingClientRect();
    const lienzo = el("canvas", { class: "despedida", "aria-hidden": "true" });
    const escala = Math.min(2, window.devicePixelRatio || 1);
    lienzo.width = Math.round(window.innerWidth * escala);
    lienzo.height = Math.round(window.innerHeight * escala);
    document.body.append(lienzo);
    const ctx = lienzo.getContext("2d");
    ctx.scale(escala, escala);
    const dentro = (v, a, b) => Math.min(Math.max(v, a), b);
    const chispas = Array.from({ length: 36 }, (_, i) => {
      const x0 = dentro(r.left + Math.random() * r.width, 8, window.innerWidth - 8);
      const y0 = dentro(r.top + Math.random() * r.height, 8, window.innerHeight - 8);
      const [x1, y1] = destinos[i % 3];
      // Una curva suave: el punto de control se aparta de la recta, hacia un lado al azar.
      const lado = (Math.random() - .5) * 2;
      return { x0, y0, x1, y1, cx: (x0 + x1) / 2 + (y1 - y0) * .35 * lado, cy: (y0 + y1) / 2 - (x1 - x0) * .2 * lado,
        demora: Math.random() * 260, dura: 850 + Math.random() * 350, tam: 1 + Math.random() * 1.8 };
    });
    const inicio = performance.now();
    const total = Math.max(...chispas.map((c) => c.demora + c.dura));
    const suave = (t) => 1 - Math.pow(1 - t, 3);
    function cuadro(ahora) {
      const pasado = ahora - inicio;
      ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
      for (const c of chispas) {
        const t = Math.max(0, Math.min(1, (pasado - c.demora) / c.dura));
        if (t <= 0 || t >= 1) continue;
        const u = suave(t);
        const x = (1 - u) * (1 - u) * c.x0 + 2 * (1 - u) * u * c.cx + u * u * c.x1;
        const y = (1 - u) * (1 - u) * c.y0 + 2 * (1 - u) * u * c.cy + u * u * c.y1;
        const radio = c.tam * (4.5 - 2.5 * u);
        const brillo = ctx.createRadialGradient(x, y, 0, x, y, radio);
        brillo.addColorStop(0, `rgba(255, 220, 120, ${Math.min(1, t * 3)})`);
        brillo.addColorStop(1, "rgba(252, 180, 0, 0)");
        ctx.fillStyle = brillo;
        ctx.fillRect(x - radio, y - radio, radio * 2, radio * 2);
      }
      if (pasado < total) { requestAnimationFrame(cuadro); return; }
      lienzo.remove();
      logoBarra.classList.remove("destello");
      void logoBarra.offsetWidth;
      logoBarra.classList.add("destello");
      setTimeout(() => logoBarra.classList.remove("destello"), 1400);
    }
    requestAnimationFrame(cuadro);
  }

  // ------------------------------------------------------------------ modo enfoque
  // Mientras se trabaja la ficha de una persona (el mouse sobre ella un momento), lo demás
  // de la página (tablero, tabla de todos los pagos) se atenúa. Al salir de la ficha o con
  // Esc vuelve todo. Solo con mouse; se apaga desde la paleta de comandos.
  const CLAVE_SIN_ENFOQUE = "axio.sinEnfoque";
  const conMouse = window.matchMedia("(hover: hover) and (pointer: fine)");
  let temporizadorEnfoque = null;
  function ponerEnfoque(si) {
    clearTimeout(temporizadorEnfoque);
    document.body.classList.toggle("modo-enfoque", si);
  }
  function quiereEnfoque() {
    return conMouse.matches && !preferencia(CLAVE_SIN_ENFOQUE) && Boolean(busqueda && busqueda.asociado)
      && (!ventanaTablero.hidden || !ventanaTabla.hidden);
  }
  for (const zona of [zonaAsociado, contenedor]) {
    zona.addEventListener("pointerenter", () => {
      clearTimeout(temporizadorEnfoque);
      if (!quiereEnfoque() || document.body.classList.contains("modo-enfoque")) return;
      temporizadorEnfoque = setTimeout(() => ponerEnfoque(true), 700);
    });
    zona.addEventListener("pointerleave", () => {
      clearTimeout(temporizadorEnfoque);
      if (document.body.classList.contains("modo-enfoque")) temporizadorEnfoque = setTimeout(() => ponerEnfoque(false), 250);
    });
  }
  document.addEventListener("keydown", (ev) => { if (ev.key === "Escape") ponerEnfoque(false); });
  document.addEventListener("focusin", (ev) => {
    if (ev.target.closest && ev.target.closest(".tablero, .tabla-completa")) ponerEnfoque(false);
  });

  // ------------------------------------------------------------------ celular: la lupa a mano
  // Al bajar por los resultados en el celular, el buscador queda lejos del pulgar: aparece
  // una lupa redonda abajo a la derecha que vuelve arriba y deja listo para escribir.
  const lupaFlotante = el("button", { class: "lupa-flotante", type: "button", title: "Buscar otra persona", "aria-label": "Ir al buscador",
    onclick: () => {
      window.scrollTo({ top: 0, behavior: sinMovimiento() ? "instant" : "smooth" });
      setTimeout(() => { campo.focus({ preventScroll: true }); campo.select(); }, sinMovimiento() ? 0 : 380);
    } });
  {
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "0 0 64 64");
    svg.setAttribute("aria-hidden", "true");
    for (const [etiqueta, atributos] of [
      ["circle", { cx: "28", cy: "28", r: "13", fill: "none", stroke: "#fff", "stroke-width": "6" }],
      ["path", { d: "M38 38l12 12", stroke: "#fff", "stroke-width": "7", "stroke-linecap": "round" }],
      ["circle", { cx: "41", cy: "9", r: "2.6", fill: "#FCB400" }], ["circle", { cx: "50", cy: "13", r: "4.5", fill: "#FCB400" }],
      ["circle", { cx: "55.5", cy: "22", r: "2.6", fill: "#FCB400" }]]) {
      const n = document.createElementNS(ns, etiqueta);
      for (const [k, v] of Object.entries(atributos)) n.setAttribute(k, v);
      svg.append(n);
    }
    lupaFlotante.append(svg);
  }
  document.body.append(lupaFlotante);
  if ("IntersectionObserver" in window && $(".panel-busqueda")) {
    new IntersectionObserver(([e]) => {
      lupaFlotante.classList.toggle("visible", !e.isIntersecting && document.body.classList.contains("con-busqueda"));
    }, { threshold: 0 }).observe($(".panel-busqueda"));
  }

  // ------------------------------------------------------------------ celular: deslizar para chulear
  // En el panel de la lista de trabajo, deslizar una persona a la derecha la marca como
  // gestionada (o la desmarca), con una vibración corta. El toque normal la sigue abriendo.
  let ultimoDeslizamiento = 0;
  function deslizable(li, f) {
    let x0 = null, y0 = 0, dx = 0, activo = false;
    li.addEventListener("pointerdown", (ev) => {
      if (ev.pointerType !== "touch") return;
      x0 = ev.clientX; y0 = ev.clientY; dx = 0; activo = false;
    });
    li.addEventListener("pointermove", (ev) => {
      if (x0 === null) return;
      dx = ev.clientX - x0;
      if (!activo && Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(ev.clientY - y0) * 1.5) {
        activo = true;
        try { li.setPointerCapture(ev.pointerId); } catch (_) { /* sin captura */ }
        li.classList.add("deslizando");
      }
      if (!activo) return;
      const d = Math.max(0, Math.min(dx, 130));
      li.style.transform = `translateX(${d}px)`;
      const listo = d > 80;
      if (listo && !li.classList.contains("deslizar-listo")) vibrar(8);
      li.classList.toggle("deslizar-listo", listo);
    });
    const fin = () => {
      if (x0 === null) return;
      x0 = null;
      if (!activo) return;
      ultimoDeslizamiento = Date.now();
      li.classList.remove("deslizando", "deslizar-listo");
      li.style.transform = "";
      if (dx > 80) { vibrar(); marcarGestionada(f, !f.hecha); }
    };
    li.addEventListener("pointerup", fin);
    li.addEventListener("pointercancel", fin);
  }
  // El toque que termina un deslizamiento no abre a la persona.
  panelLista.addEventListener("click", (ev) => {
    if (Date.now() - ultimoDeslizamiento < 400) { ev.stopPropagation(); ev.preventDefault(); }
  }, true);

  // ------------------------------------------------------------------ recorrido de bienvenida
  // Desde «?» o la paleta, la lupa presenta la página en seis pasos (la primera vez se abre
  // sola la guía con videos, ver «guía con videos»): un foco que se mueve de una
  // parte a otra y una tarjeta que cuenta para qué sirve. Se puede saltar, no vuelve a salir
  // sola, y se repite desde la paleta (Ctrl+K) o desde los atajos («?»). Lo único que se
  // guarda en el navegador es que ya se vio (sin datos de nadie), por eso va en un
  // almacenamiento que dura: si no, en la versión de navegador saldría en cada sesión.
  const CLAVE_RECORRIDO = "axio.recorrido";
  const almacenFijo = (() => { try { return window.localStorage; } catch (_) { return null; } })();
  const recorridoVisto = () => { try { return !almacenFijo || Boolean(almacenFijo.getItem(CLAVE_RECORRIDO)); } catch (_) { return true; } };
  const marcarRecorridoVisto = () => { try { if (almacenFijo) almacenFijo.setItem(CLAVE_RECORRIDO, "1"); } catch (_) { /* sin almacenamiento */ } };
  const PASOS_RECORRIDO = [
    { sel: ".caja-busqueda", video: "buscar", titulo: "Todo empieza aquí",
      texto: "Escribe una cédula, un nombre, un recibo o un monto y pulsa Enter. Con una cédula ves la ficha: un resumen en una frase, sus créditos y sus pagos. La tecla / te trae aquí." },
    { sel: ".caja-busqueda", video: "llamada", titulo: "Cada persona, su ficha",
      texto: "Toca un pago para ver su detalle. «📞 Llamar» (tecla L) abre el modo llamada y al colgar anotas el resultado en un toque; si promete pagar, queda en la agenda." },
    { sel: "#recientes", video: "varias", titulo: "Tus búsquedas y tus listas",
      texto: "Aquí quedan las últimas que hiciste. «Buscar varias cédulas» (tecla V) arma una lista de trabajo para ir de una en una y marcar las gestionadas." },
    { sel: "#fuentes", video: "tablero", titulo: "Siempre al día con la Matriz",
      texto: "El punto verde dice que los Extractos siguen a la Matriz. «Tablero» muestra la cartera por estado, mes y distrito; «Ver todos los pagos», los Extractos completos." },
    { sel: ".boton-agenda", video: "notas", titulo: "Promesas, notas e historial",
      texto: "La agenda del equipo (tecla A): promesas de hoy, vencidas y próximas. En cada ficha, «⋯» guarda las notas, los compromisos y «Qué se hizo»; la burbuja dorada avisa." },
    { sel: ".usuario", video: "paleta", titulo: "Tu cuenta y tus atajos",
      texto: "Tema, letra, «Tu día» (D) y el resumen de la semana (R). Ctrl+K hace todo con el teclado y «Ocultar» tapa la pantalla. Este recorrido vuelve con «¿Cómo funciona Axio?»." },
  ];
  const dialogoRecorrido = el("dialog", { class: "recorrido", "aria-labelledby": "rc-titulo", "aria-describedby": "rc-texto" });
  document.body.append(dialogoRecorrido);
  let recorridoProgramado = false;

  function visible(n) {
    return Boolean(n && n.getClientRects().length && !n.closest("[hidden]") && getComputedStyle(n).visibility !== "hidden");
  }

  function abrirRecorrido() {
    if (dialogoRecorrido.open) return;
    const pasos = PASOS_RECORRIDO.filter((p) => visible($(p.sel)));
    if (!pasos.length) return;
    abrirMenu(false);
    let i = 0;
    const foco = el("div", { class: "rc-foco", "aria-hidden": "true" });
    const marca = el("span", { class: "rc-marca", "aria-hidden": "true" });
    const svgLogo = document.querySelector(".logo-barra svg");
    if (svgLogo) marca.append(svgLogo.cloneNode(true));
    const paso = el("span", { class: "rc-paso" });
    // Arriba de la explicación, el video corto de esa parte (muestra cómo se usa).
    const quietoRc = sinMovimiento();
    const video = el("video", { class: "rc-video", muted: true, loop: true, playsinline: true, preload: "auto", "aria-hidden": "true",
      controls: quietoRc ? true : null });
    video.muted = true;
    const marco = el("div", { class: "rc-video-marco" }, video);
    const titulo = el("h2", { id: "rc-titulo" });
    const texto = el("p", { id: "rc-texto", class: "rc-texto" });
    const puntos = el("span", { class: "rc-puntos", "aria-hidden": "true" }, ...pasos.map(() => el("i")));
    const saltar = el("button", { class: "boton boton-texto boton-chico", type: "button", text: "Saltar", onclick: () => cerrar() });
    const atras = el("button", { class: "boton boton-chico", type: "button", text: "←", "aria-label": "Paso anterior", onclick: () => ir(i - 1) });
    const siguiente = el("button", { class: "boton boton-principal boton-chico", type: "button", onclick: () => (i < pasos.length - 1 ? ir(i + 1) : cerrar(true)) });
    // Al final, la invitación a la guía con videos.
    const verGuia = el("button", { class: "boton boton-chico rc-guia", type: "button", hidden: true, text: "▶ Ver todos los videos",
      onclick: () => { cerrar(false); setTimeout(() => abrirGuia(), 300); } });
    const tarjeta = el("div", { class: "rc-tarjeta" },
      marco,
      el("div", { class: "rc-cabecera" }, marca, paso),
      titulo, texto, verGuia,
      el("div", { class: "rc-pie" }, puntos, el("span", { class: "rc-botones" }, saltar, atras, siguiente)));
    dialogoRecorrido.replaceChildren(foco, tarjeta);

    const objetivo = () => $(pasos[i].sel);
    function ubicar() {
      const n = objetivo();
      if (!visible(n)) return;
      const r = n.getBoundingClientRect();
      const m = 8;
      Object.assign(foco.style, { left: `${r.left - m}px`, top: `${r.top - m}px`, width: `${r.width + 2 * m}px`, height: `${r.height + 2 * m}px` });
      const abajo = r.bottom + m + 14;
      // Si no cabe ni arriba ni abajo, el video se achica antes de tapar lo que se señala.
      const espacio = Math.max(window.innerHeight - 12 - abajo, r.top - m - 14 - 12);
      tarjeta.classList.remove("rc-apretada");
      if (tarjeta.offsetHeight > espacio) tarjeta.classList.add("rc-apretada");
      const ancho = tarjeta.offsetWidth, alto = tarjeta.offsetHeight;
      const arriba = r.top - m - 14 - alto;
      const y = abajo + alto <= window.innerHeight - 12 ? abajo : arriba >= 12 ? arriba : Math.max(12, window.innerHeight - alto - 12);
      const x = Math.min(Math.max(12, r.left + r.width / 2 - ancho / 2), window.innerWidth - ancho - 12);
      Object.assign(tarjeta.style, { left: `${x}px`, top: `${y}px` });
    }
    function ir(j) {
      if (j < 0 || j >= pasos.length) return;
      i = j;
      const p = pasos[i];
      paso.textContent = `Paso ${i + 1} de ${pasos.length}`;
      titulo.textContent = p.titulo;
      texto.textContent = p.texto;
      [...puntos.children].forEach((x, k) => x.classList.toggle("actual", k === i));
      atras.disabled = i === 0;
      siguiente.textContent = i === pasos.length - 1 ? "¡Empezar!" : "Siguiente →";
      verGuia.hidden = i !== pasos.length - 1;
      marco.hidden = !p.video;
      if (p.video && video.dataset.clip !== p.video) {
        video.dataset.clip = p.video;
        video.poster = `${RUTA_GUIA}${p.video}.jpg?v=${VERSION_GUIA}`;
        video.src = `${RUTA_GUIA}${p.video}.mp4?v=${VERSION_GUIA}`;
        if (!quietoRc) video.play().catch(() => {});
        const sig = pasos[i + 1];
        if (sig && sig.video) { const pre = document.createElement("link"); pre.rel = "prefetch"; pre.href = `${RUTA_GUIA}${sig.video}.mp4?v=${VERSION_GUIA}`; document.head.append(pre); }
      }
      tarjeta.classList.remove("rc-cambia");
      void tarjeta.offsetWidth;
      tarjeta.classList.add("rc-cambia");
      const n = objetivo();
      if (n && !n.closest(".barra")) n.scrollIntoView({ block: "center", behavior: sinMovimiento() ? "instant" : "smooth" });
      ubicar();
      setTimeout(ubicar, 420);
      siguiente.focus();
    }
    const alMover = () => requestAnimationFrame(ubicar);
    function cerrar(terminado) {
      marcarRecorridoVisto();
      window.removeEventListener("scroll", alMover, true);
      window.removeEventListener("resize", alMover);
      video.pause();
      const fin = () => {
        dialogoRecorrido.close();
        dialogoRecorrido.classList.remove("cerrando");
        if (terminado) {
          campo.focus();
          if (logoBarra && !sinMovimiento()) { logoBarra.classList.add("destello"); setTimeout(() => logoBarra.classList.remove("destello"), 1400); }
        }
      };
      if (sinMovimiento()) { fin(); return; }
      dialogoRecorrido.classList.add("cerrando");
      setTimeout(fin, 260);
    }
    video.addEventListener("loadedmetadata", () => requestAnimationFrame(ubicar));
    dialogoRecorrido.onkeydown = (ev) => {
      if (ev.key === "ArrowRight") { ev.preventDefault(); if (i < pasos.length - 1) ir(i + 1); }
      else if (ev.key === "ArrowLeft") { ev.preventDefault(); ir(i - 1); }
    };
    dialogoRecorrido.oncancel = (ev) => { ev.preventDefault(); cerrar(); };
    window.addEventListener("scroll", alMover, true);
    window.addEventListener("resize", alMover);
    dialogoRecorrido.showModal();
    ir(0);
  }

  // ------------------------------------------------------------------ guía con videos
  // «Cómo se hace cada cosa»: un video corto por función (grabados de la página con datos
  // inventados, en estatico/guia), su explicación, sus teclas y «Probar ahora». Se abre
  // desde el último paso del recorrido, desde «?» y desde la paleta (Ctrl+K).
  const VERSION_GUIA = "1";
  const RUTA_GUIA = (() => {
    const icono = document.querySelector('link[rel="icon"]');
    return (icono ? icono.href.replace(/icono\.svg.*$/, "") : "estatico/") + "guia/";
  })();
  const TEMAS_GUIA = [
    { id: "buscar", icono: "⌕", titulo: "Buscar a una persona",
      texto: "Escribe una cédula, un nombre, un recibo o un monto y pulsa Enter. Con una cédula aparece su ficha: un resumen en una frase, sus créditos, sus pagos por mes y su línea de tiempo.",
      teclas: [[["/"], "ir al buscador"], [["Enter"], "buscar"]], probar: () => { campo.focus(); campo.select(); } },
    { id: "detalle", icono: "▤", titulo: "Ver el detalle de un pago",
      texto: "Toca cualquier fila de los resultados: se abre con todos sus campos, el estado del pago y quién lo gestiona. Con Esc se cierra y con J / K te mueves entre las filas.",
      teclas: [[["J"], "fila siguiente"], [["K"], "fila anterior"], [["Esc"], "cerrar"]],
      probar: () => { const tr = $("#resultados tbody tr[tabindex]"); if (tr) { tr.scrollIntoView({ block: "center" }); tr.focus(); } else campo.focus(); } },
    { id: "llamada", icono: "📞", titulo: "Llamar y anotar el resultado",
      texto: "«📞 Llamar» abre el modo llamada: celular, mora y último pago a la vista. Al colgar, el resultado en un toque. Si promete pagar, anotas valor y fecha y queda en la agenda del equipo.",
      teclas: [[["L"], "modo llamada"], [["1", "2", "3", "4"], "el resultado"]],
      probar: () => { const a = busqueda && busqueda.asociado; if (a) abrirLlamada(a); else { campo.focus(); toast("Busca primero una cédula y luego toca «📞 Llamar»."); } } },
    { id: "notas", icono: "📝", titulo: "Notas, promesas e historial",
      texto: "En «⋯» de la ficha están las notas y compromisos del equipo y «Qué se hizo» con la persona. La burbuja dorada avisa cuando hay algo, y en la ficha aparece una línea con lo importante.",
      teclas: [[["A"], "agenda de compromisos"]],
      probar: () => { const a = busqueda && busqueda.asociado; if (a) abrirDialogoPersona(a, "notas"); else mostrarAgenda(); } },
    { id: "varias", icono: "☰", titulo: "Trabajar una lista de cédulas",
      texto: "«Buscar varias cédulas»: pega una lista o sube un Excel, mira el estado de todas y gestiónalas de una en una con la lista al lado. J / K para moverte, X para marcar gestionada.",
      teclas: [[["V"], "buscar varias"], [["J"], "siguiente"], [["X"], "gestionada"]], probar: () => abrirBuscarVarias() },
    { id: "paleta", icono: "⌘", titulo: "Hacer todo con el teclado",
      texto: "Ctrl+K abre la paleta de comandos: busca personas, abre la agenda o el resumen de la semana, cambia el tema… Escribe lo que quieres hacer y pulsa Enter.",
      teclas: [[["Ctrl", "K"], "la paleta"], [["R"], "resumen de la semana"], [["?"], "todos los atajos"]], probar: () => abrirPaleta() },
    { id: "tablero", icono: "▦", titulo: "Tablero de cartera",
      texto: "Enciende «Tablero» para ver los pagos por estado, por mes y por distrito, y los créditos en mora. Tocar una barra abre la tabla de pagos ya filtrada.",
      teclas: [], probar: () => abrirTablero().then(() => ventanaTablero.scrollIntoView({ behavior: "smooth", block: "start" })) },
  ];
  const dialogoGuia = el("dialog", { class: "dialogo-axio dialogo-guia", "aria-labelledby": "guia-titulo" });
  document.body.append(dialogoGuia);
  dialogoGuia.addEventListener("click", (ev) => { if (ev.target === dialogoGuia || ev.target.closest("[data-cerrar]")) dialogoGuia.close(); });
  dialogoGuia.addEventListener("close", () => { const v = dialogoGuia.querySelector("video"); if (v) v.pause(); });
  let temaGuia = 0;
  let guiaBienvenida = false;   // la primera vez se abre sola, como bienvenida

  function abrirGuia(id, bienvenida) {
    const k = TEMAS_GUIA.findIndex((t) => t.id === id);
    temaGuia = k >= 0 ? k : bienvenida ? 0 : temaGuia;
    guiaBienvenida = Boolean(bienvenida);
    pintarGuia(true);
    if (!dialogoGuia.open) dialogoGuia.showModal();
  }
  // Vista una vez (aunque se cierre antes del final), no vuelve a salir sola.
  dialogoGuia.addEventListener("close", () => { if (guiaBienvenida) { guiaBienvenida = false; marcarRecorridoVisto(); campo.focus(); } });

  function pintarGuia(armar) {
    const t = TEMAS_GUIA[temaGuia];
    const quieto = sinMovimiento();
    if (armar || !dialogoGuia.firstChild) {
      dialogoGuia.replaceChildren(
        el("div", { class: "dialogo-axio-cabecera" },
          el("div", null, el("h2", { id: "guia-titulo", text: guiaBienvenida ? `Bienvenido a Axio${nombrePila() ? ", " + nombrePila() : ""}` : "¿Cómo funciona Axio?" }),
            el("span", { class: "dialogo-axio-sub", text: guiaBienvenida
              ? "Así se usa, en 7 videos cortos. Puedes volver a verlos cuando quieras desde tu cuenta, arriba a la derecha."
              : "Cómo se hace cada cosa, en videos cortos" })),
          el("button", { class: "boton boton-texto boton-cerrar", type: "button", "aria-label": "Cerrar", "data-cerrar": "", text: "✕" })),
        el("div", { class: "guia-cuerpo" },
          el("nav", { class: "guia-temas", "aria-label": "Temas" }),
          el("section", { class: "guia-tema", "aria-live": "polite" })));
    }
    dialogoGuia.querySelector(".guia-temas").replaceChildren(...TEMAS_GUIA.map((x, k) => el("button", {
      type: "button", class: "guia-opcion" + (k === temaGuia ? " activa" : ""), "aria-current": k === temaGuia ? "true" : null,
      onclick: () => { temaGuia = k; pintarGuia(); } },
    el("span", { class: "guia-num", "aria-hidden": "true", text: String(k + 1) }), el("span", { text: x.titulo }))),
    // Al final de la lista, para repetir el recorrido por la página.
    el("button", { type: "button", class: "guia-opcion guia-opcion-recorrido",
      onclick: () => { dialogoGuia.close(); setTimeout(abrirRecorrido, 200); } },
    el("span", { class: "guia-num", "aria-hidden": "true", text: "↺" }), el("span", { text: "Volver a ver el recorrido" })));
    const video = el("video", { class: "guia-video", src: `${RUTA_GUIA}${t.id}.mp4?v=${VERSION_GUIA}`, poster: `${RUTA_GUIA}${t.id}.jpg?v=${VERSION_GUIA}`,
      muted: true, loop: true, playsinline: true, preload: "auto", "aria-label": "Video: " + t.titulo, controls: quieto ? true : null, autoplay: quieto ? null : true });
    video.muted = true;
    const teclas = t.teclas.length ? el("ul", { class: "guia-teclas" }, ...t.teclas.map(([lista, que]) => el("li", null,
      el("span", { class: "atajo-teclas" }, ...lista.flatMap((x, i) => [i ? el("span", { class: "atajo-mas", text: "+" }) : null, el("kbd", { text: x })]).filter(Boolean)),
      el("span", { text: que })))) : null;
    const ultimo = temaGuia === TEMAS_GUIA.length - 1;
    dialogoGuia.querySelector(".guia-tema").replaceChildren(...[
      el("div", { class: "guia-marco" }, video,
        el("span", { class: "guia-paso", text: `${temaGuia + 1} de ${TEMAS_GUIA.length}` })),
      el("h3", { class: "guia-titulo", text: t.titulo }),
      el("p", { class: "guia-texto", text: t.texto }),
      teclas,
      el("div", { class: "guia-botones" },
        el("button", { class: "boton boton-chico", type: "button", text: "▶ Probar ahora", onclick: () => { dialogoGuia.close(); setTimeout(t.probar, 80); } }),
        ultimo ? el("button", { class: "boton boton-chico", type: "button", text: "↺ Ver el recorrido",
          onclick: () => { dialogoGuia.close(); setTimeout(abrirRecorrido, 200); } }) : null,
        el("button", { class: "boton boton-principal boton-chico", type: "button", text: ultimo ? (guiaBienvenida ? "¡Empezar!" : "Listo") : "Siguiente →",
          onclick: () => { if (ultimo) dialogoGuia.close(); else { temaGuia += 1; pintarGuia(); } } }))
      ].filter(Boolean));
    if (!quieto) video.play().catch(() => {});
    // El siguiente video, de una vez (se ve sin esperar al pasar).
    const sig = TEMAS_GUIA[temaGuia + 1];
    if (sig) { const pre = document.createElement("link"); pre.rel = "prefetch"; pre.href = `${RUTA_GUIA}${sig.id}.mp4?v=${VERSION_GUIA}`; document.head.append(pre); }
  }
  dialogoGuia.addEventListener("keydown", (ev) => {
    if (ev.target.closest && ev.target.closest("video")) return;
    if (ev.key === "ArrowDown" || ev.key === "ArrowRight") { ev.preventDefault(); temaGuia = Math.min(TEMAS_GUIA.length - 1, temaGuia + 1); pintarGuia(); }
    else if (ev.key === "ArrowUp" || ev.key === "ArrowLeft") { ev.preventDefault(); temaGuia = Math.max(0, temaGuia - 1); pintarGuia(); }
  });

  // La primera vez: cuando las hojas ya cargaron, sin ventanas abiertas y antes de la
  // primera búsqueda (si alguien ya está trabajando, no se le interrumpe).
  function quizasRecorrido(est) {
    if (recorridoProgramado || recorridoVisto() || !est || !est.listo || est.cargando) return;
    recorridoProgramado = true;
    const intentar = (n) => {
      const ocupado = document.body.classList.contains("cargando-app") || document.querySelector("dialog[open]") || document.hidden || !menu.hidden;
      if (document.body.classList.contains("con-busqueda")) return;   // ya está trabajando: otro día
      if (ocupado) { if (n < 60) setTimeout(() => intentar(n + 1), 1500); return; }
      abrirRecorrido();
    };
    setTimeout(() => intentar(0), 1400);
  }

  // ------------------------------------------------------------------ agenda del equipo
  // Compromisos de pago (la promesa del modo llamada, con valor y fecha), notas sobre cada
  // persona («llamar después de las 3») y los fijados de cada quien. A diferencia de «Tu
  // día», esto se guarda para todo el equipo: en el servidor, en agenda_web.json (ver
  // web/agenda.py); en la versión de navegador, en una hoja de Google aparte (puente.js).
  // Nada de esto escribe en la Matriz.
  let cargandoAgenda = null;
  let ultimaAgenda = 0;
  const MS_REFRESCAR_AGENDA = 3 * 60000;

  async function cargarAgenda() {
    if (cargandoAgenda) return cargandoAgenda;
    cargandoAgenda = (async () => {
      try {
        const { datos } = await apiJson("/api/agenda");
        ponerAgenda(datos);
      } catch (e) {
        // Sin agenda todo lo demás sigue igual; la ficha dice por qué no están las notas (y
        // se reintenta sola con el próximo refresco).
        if (!agenda.cargada) { agenda.error = textoErrorAgenda(e); agendaCambio(); }
      } finally { cargandoAgenda = null; ultimaAgenda = Date.now(); }
    })();
    return cargandoAgenda;
  }

  function ponerAgenda(d) {
    if (!d || typeof d !== "object") return;
    agenda = {
      cargada: true, configurada: d.configurada !== false, compartida: d.compartida !== false, yo: d.yo || "", hoja: d.hoja || "",
      compromisos: Array.isArray(d.compromisos) ? d.compromisos : [], notas: Array.isArray(d.notas) ? d.notas : [],
      fijados: Array.isArray(d.fijados) ? d.fijados : [], gestiones: Array.isArray(d.gestiones) ? d.gestiones : [],
    };
    agendaCambio();
  }

  // Todo lo que muestra algo de la agenda se pone al día.
  function agendaCambio() {
    pintarRecientes();
    const a = busqueda && busqueda.asociado;
    if (a && a.repintarAgenda) a.repintarAgenda();
    pintarBotonAgenda();
    if (dialogoAgenda.open) pintarAgenda();
    if (dialogoResumen.open) pintarResumen();
    avisarAgenda();
    tituloEnReposo();
    avisarPromesasDeHoy();
  }

  // Quién anota: el nombre que se ve en la barra (la cuenta de Google en la versión de navegador).
  const nombreQuien = () => (zonaUsuario.dataset.nombreCompleto || ($(".usuario-nombre") || {}).textContent || "").trim();

  // accion: compromiso | estado | nota | borrar_nota | fijar | desfijar. Devuelve true si se
  // guardó. mensaje: lo que dice el aviso al guardar (nada si se omite).
  async function cambiarAgenda(accion, datos, mensaje, deshacer) {
    try {
      const { datos: d } = await apiJson("/api/agenda", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accion, autor_nombre: nombreQuien(), ...datos }),
      });
      ponerAgenda(d);
      if (mensaje) toast(mensaje, deshacer ? { accion: "↶ Deshacer", alTocar: deshacer } : null);
      vibrar();
      return true;
    } catch (e) {
      toast("No se pudo guardar en la agenda: " + textoErrorAgenda(e));
      return false;
    }
  }
  // Los errores de la agenda ya vienen en palabras de la gente («Solo quien escribió la nota
  // la puede borrar», «pide permiso de edición»); los técnicos se traducen.
  function textoErrorAgenda(e) {
    const t = String((e && e.message) || "");
    return t && !/fetch|network|^error \d|\b5\d\d\b/i.test(t) ? t.replace(/\.$/, "") : explicarError(e).titulo.replace(/\.$/, "");
  }

  const compromisosDe = (cedula) => agenda.compromisos.filter((c) => c.cedula === cedula)
    .sort((x, y) => (x.estado === "pendiente" ? 0 : 1) - (y.estado === "pendiente" ? 0 : 1) || String(x.fecha).localeCompare(String(y.fecha)));
  const notasDe = (cedula) => agenda.notas.filter((n) => n.cedula === cedula).sort((x, y) => String(y.creado).localeCompare(String(x.creado)));
  const estaFijado = (cedula) => agenda.fijados.some((f) => f.cedula === cedula);
  const autorDe = (x) => (x.autor && x.autor === agenda.yo ? "tú" : x.autor_nombre || x.autor || "alguien");

  // Días que faltan para la fecha (negativo: ya pasó).
  function diasHasta(iso) {
    const f = aFecha(iso);
    if (!f) return null;
    const hoy = new Date();
    hoy.setHours(0, 0, 0, 0);
    return Math.round((f.getTime() - hoy.getTime()) / 86400000);
  }
  // pendiente → vencida | hoy | proxima; los resueltos, su estado.
  function estadoCompromiso(c) {
    if (c.estado !== "pendiente") return c.estado;
    const d = diasHasta(c.fecha);
    return d === null ? "proxima" : d < 0 ? "vencida" : d === 0 ? "hoy" : "proxima";
  }
  function cuandoCompromiso(c) {
    if (c.estado === "cumplida") return "✓ cumplió";
    if (c.estado === "incumplida") return "✗ no cumplió";
    const d = diasHasta(c.fecha);
    if (d === null) return "";
    if (d < 0) return `venció hace ${plural(-d, "día", "días")}`;
    if (d === 0) return "vence hoy";
    if (d === 1) return "vence mañana";
    return `vence en ${d} días`;
  }

  async function alternarFijado(cedula, nombre) {
    const si = estaFijado(cedula);
    await cambiarAgenda(si ? "desfijar" : "fijar", { cedula, nombre: nombre || "" },
      si ? "Ya no está en tus fijados." : "★ Fijado: lo tienes a mano debajo del buscador.");
  }

  function botonFijar(a) {
    const boton = el("button", { class: "boton boton-chico boton-fijar", type: "button", onclick: () => alternarFijado(a.cedula_limpia, a.nombre) });
    boton.repintar = () => {
      const si = estaFijado(a.cedula_limpia);
      boton.textContent = si ? "★ Fijado" : "☆ Fijar";
      boton.classList.toggle("activo", si);
      boton.setAttribute("aria-pressed", String(si));
      boton.title = si ? "Quitar de tus fijados (tecla F)" : "Tenerla a mano debajo del buscador (tecla F)";
    };
    boton.repintar();
    return boton;
  }

  // Valor con puntos de mil mientras se escribe.
  function campoValor(clase, etiqueta) {
    const monto = el("input", { type: "text", inputmode: "numeric", class: clase, placeholder: "Valor, p. ej. 500.000", "aria-label": etiqueta });
    monto.addEventListener("input", () => {
      const n = soloDigitos(monto.value);
      monto.value = n ? formatoMiles.format(Number(n)) : "";
    });
    return monto;
  }
  const isoDe = (f) => `${f.getFullYear()}-${String(f.getMonth() + 1).padStart(2, "0")}-${String(f.getDate()).padStart(2, "0")}`;

  // Un compromiso: qué prometió, cuándo vence y quién lo anotó; si está pendiente, los botones
  // para marcarlo. conPersona: se ve también a quién es (en la agenda); a: la ficha de la
  // persona (para mirar si ya consignó después de prometer).
  function tarjetaCompromiso(c, conPersona, a) {
    const estado = estadoCompromiso(c);
    const marcar = (nuevo, texto) => el("button", { class: "boton boton-chico ag-" + nuevo, type: "button", text: texto,
      onclick: (ev) => { ev.currentTarget.disabled = true; cambiarAgenda("estado", { id: c.id, estado: nuevo }, nuevo === "cumplida" ? "✓ Marcado como cumplido." : nuevo === "incumplida" ? "Marcado como incumplido." : "Compromiso pendiente otra vez.",
        () => cambiarAgenda("estado", { id: c.id, estado: c.estado }, "Listo: quedó como estaba.")); } });
    // Si la persona consignó después de prometer, se avisa (no se marca solo: puede ser otro pago).
    const desde = String(c.creado || "").slice(0, 10);
    const pago = c.estado === "pendiente" && a ? (a.pagos || []).filter((p) => p.fecha && p.fecha >= desde).pop() : null;
    const resuelto = c.estado !== "pendiente" && c.actualizado_por
      ? ` · marcado por ${c.actualizado_por === agenda.yo ? "ti" : c.actualizado_por} ${haceCuanto(c.actualizado)}` : "";
    return el("div", { class: "ag-compromiso ag-" + estado },
      el("span", { class: "ag-icono", "aria-hidden": "true", text: estado === "cumplida" ? "✓" : estado === "incumplida" ? "✗" : "🤝" }),
      el("div", { class: "ag-textos" },
        conPersona ? el("button", { class: "ag-persona", type: "button", title: "Abrir la ficha",
          onclick: () => { if (dialogoAgenda.open) dialogoAgenda.close(); campo.value = c.cedula; buscar(); } },
        el("strong", { text: nombrePropio(c.nombre) || "Sin nombre" }), el("span", { text: "CC " + formatoMiles.format(Number(c.cedula)) })) : null,
        el("span", { class: "ag-que" },
          el("strong", { text: `${c.monto ? pesos(c.monto) : "Un pago"} el ${fechaPromesa(c.fecha)}` }),
          el("span", { class: "ag-cuando", text: cuandoCompromiso(c) })),
        c.nota ? el("span", { class: "ag-nota", text: "«" + c.nota + "»" }) : null,
        pago ? el("span", { class: "ag-pista", text: `💡 Consignó ${pago.valor ? pesos(pago.valor) : ""} el ${fechaCorta(aFecha(pago.fecha))}: ¿es este pago?` }) : null,
        el("span", { class: "ag-autor", text: `Anotó ${autorDe(c)} ${haceCuanto(c.creado)}${resuelto}` })),
      el("div", { class: "ag-botones" },
        ...(c.estado === "pendiente" ? [marcar("cumplida", "✓ Cumplió"), marcar("incumplida", "✗ No cumplió")] : [marcar("pendiente", "↺ Reabrir")])));
  }

  // En la ficha: las promesas y las notas del equipo sobre la persona, y para escribir una.
  function bloqueAgenda(a) {
    const caja = el("section", { class: "asociado-agenda", "aria-label": "Compromisos y notas del equipo" });
    const nombre = nombrePropio(a.nombre) || "la persona";
    // El formulario abierto es siempre el mismo nodo: si la agenda se pone al día sola
    // mientras se llena, no se pierde lo escrito. Lo mismo el borrador de la nota.
    let nodoForm = null;
    let enfocarNota = false;
    let borrador = "";
    const cerrarForm = () => { nodoForm = null; caja.repintar(); };

    function formularioCompromiso() {
      const manana = new Date(Date.now() + 86400000);
      const monto = campoValor("ag-monto", "Valor prometido");
      const fecha = el("input", { type: "date", class: "ag-fecha", value: isoDe(manana), "aria-label": "Fecha prometida" });
      const nota = el("input", { type: "text", class: "ag-nota-campo", maxlength: "200", placeholder: "Nota (opcional)", "aria-label": "Nota del compromiso" });
      const guardar = el("button", { class: "boton boton-principal boton-chico", type: "button", text: "Guardar compromiso",
        onclick: async () => {
          if (!fecha.value) { fecha.focus(); return; }
          guardar.disabled = true;
          const ok = await cambiarAgenda("compromiso", { cedula: a.cedula_limpia, nombre: a.nombre || "", monto: Number(soloDigitos(monto.value)) || null, fecha: fecha.value, nota: nota.value.trim() },
            "🤝 Compromiso anotado en la agenda.");
          if (ok) cerrarForm(); else guardar.disabled = false;
        } });
      for (const c of [monto, nota]) c.addEventListener("keydown", (ev) => { if (ev.key === "Enter") { ev.preventDefault(); guardar.click(); } });
      setTimeout(() => monto.focus(), 30);
      return el("div", { class: "ag-form" },
        el("label", null, el("span", { text: "Valor" }), monto),
        el("label", null, el("span", { text: "Fecha" }), fecha),
        el("label", { class: "ag-form-nota" }, el("span", { text: "Nota" }), nota),
        el("div", { class: "ag-form-botones" },
          el("button", { class: "boton boton-chico", type: "button", text: "Cancelar", onclick: cerrarForm }),
          guardar));
    }

    caja.repintar = () => {
      const compromisos = compromisosDe(a.cedula_limpia);
      const pendientes = compromisos.filter((c) => c.estado === "pendiente");
      // De los resueltos, solo el último (los demás están en la agenda).
      const resuelto = compromisos.filter((c) => c.estado !== "pendiente").sort((x, y) => String(y.actualizado).localeCompare(String(x.actualizado)))[0];
      const notas = notasDe(a.cedula_limpia);
      const campoNota = el("input", { type: "text", class: "ag-campo-nota", maxlength: "500", value: borrador,
        placeholder: `Una nota para el equipo sobre ${nombre} (Enter para guardar)…`, "aria-label": "Nueva nota sobre " + nombre });
      campoNota.addEventListener("input", () => { borrador = campoNota.value; });
      campoNota.addEventListener("keydown", async (ev) => {
        if (ev.key !== "Enter" || !campoNota.value.trim()) return;
        ev.preventDefault();
        campoNota.disabled = true;
        const ok = await cambiarAgenda("nota", { cedula: a.cedula_limpia, nombre: a.nombre || "", texto: campoNota.value.trim() }, "📝 Nota guardada: la ve todo el equipo.");
        if (ok) { borrador = ""; enfocarNota = true; caja.repintar(); } else campoNota.disabled = false;
      });
      const listaNotas = notas.length
        ? el("ul", { class: "ag-notas" }, ...notas.map((n) => el("li", { class: "ag-nota-item" },
          el("span", { class: "ag-nota-texto", text: n.texto }),
          el("span", { class: "ag-autor", text: `${autorDe(n)} · ${haceCuanto(n.creado)}` }),
          n.autor === agenda.yo ? el("button", { class: "boton boton-texto ag-borrar", type: "button", title: "Borrar mi nota", "aria-label": "Borrar la nota",
            text: "✕", onclick: (ev) => { ev.currentTarget.disabled = true; cambiarAgenda("borrar_nota", { id: n.id }, "Nota borrada.",
              () => cambiarAgenda("restaurar_nota", { id: n.id }, "La nota volvió.")); } }) : null)))
        : null;
      const cuenta = [pendientes.length ? plural(pendientes.length, "compromiso", "compromisos") : null, notas.length ? plural(notas.length, "nota", "notas") : null].filter(Boolean).join(" · ");
      const escribiaNota = document.activeElement && document.activeElement.classList.contains("ag-campo-nota") && caja.contains(document.activeElement);
      caja.classList.toggle("ag-con-algo", Boolean(pendientes.length || notas.length));
      // replaceChildren escribe «null» por cada hueco: se quitan antes.
      caja.replaceChildren(...[
        el("div", { class: "ag-cabecera" },
          el("strong", { class: "ag-titulo", text: "📝 Notas y compromisos" }),
          cuenta ? el("span", { class: "ag-cuenta", text: cuenta }) : null,
          nodoForm ? null : el("button", { class: "boton boton-chico ag-nuevo", type: "button", text: "🤝 + Compromiso",
            title: "Anota una promesa de pago: valor y fecha", onclick: () => { nodoForm = formularioCompromiso(); caja.repintar(); } })),
        nodoForm,
        ...pendientes.map((c) => tarjetaCompromiso(c, false, a)),
        resuelto && !pendientes.length ? tarjetaCompromiso(resuelto, false, a) : null,
        listaNotas,
        el("div", { class: "ag-nota-fila" }, campoNota, botonVoz(campoNota)),
        !agenda.cargada ? (agenda.error
          ? el("p", { class: "ag-pie ag-pie-ambar", text: `⚠️ No pude leer la agenda del equipo: ${agenda.error}. Lo vuelvo a intentar en unos minutos.` })
          : el("p", { class: "ag-pie", text: "Cargando las notas del equipo…" }))
          : !agenda.configurada ? el("p", { class: "ag-pie ag-pie-ambar", text: "Por ahora se guarda solo en esta pestaña: falta conectar la hoja de la agenda («url_agenda» en la configuración)." })
            : el("p", { class: "ag-pie", text: "Lo ve todo el equipo. No cambia la Matriz." })].filter(Boolean));
      if (enfocarNota || escribiaNota) {
        enfocarNota = false;
        campoNota.focus({ preventScroll: true });
        campoNota.setSelectionRange(campoNota.value.length, campoNota.value.length);
      }
    };
    caja.repintar();
    return caja;
  }

  // ---- la ventana de la agenda (tecla A)
  const dialogoAgenda = el("dialog", { class: "dialogo-axio dialogo-agenda", "aria-labelledby": "agenda-titulo" });
  document.body.append(dialogoAgenda);
  dialogoAgenda.addEventListener("click", (ev) => { if (ev.target === dialogoAgenda || ev.target.closest("[data-cerrar]")) dialogoAgenda.close(); });
  let vistaAgenda = "mias";

  function mostrarAgenda() {
    pintarAgenda();
    if (!dialogoAgenda.open) dialogoAgenda.showModal();
    cargarAgenda();
  }

  function pintarAgenda() {
    const mias = (c) => vistaAgenda === "todas" || c.autor === agenda.yo;
    const todos = agenda.compromisos.filter(mias);
    const pendientes = todos.filter((c) => c.estado === "pendiente").sort((x, y) => String(x.fecha).localeCompare(String(y.fecha)));
    const grupos = [
      ["Vencidas sin revisar", "vencida", pendientes.filter((c) => estadoCompromiso(c) === "vencida")],
      ["Vencen hoy", "hoy", pendientes.filter((c) => estadoCompromiso(c) === "hoy")],
      ["Próximos 7 días", "proxima", pendientes.filter((c) => { const d = diasHasta(c.fecha); return d > 0 && d <= 7; })],
      ["Más adelante", "proxima", pendientes.filter((c) => diasHasta(c.fecha) > 7)],
    ];
    const resueltos = todos.filter((c) => c.estado !== "pendiente").sort((x, y) => String(y.actualizado).localeCompare(String(x.actualizado))).slice(0, 30);
    const suma = (lista) => lista.reduce((s, c) => s + (Number(c.monto) || 0), 0);
    const cifra = (n, etiqueta, detalle, clase) => el("div", { class: "dia-cifra " + (clase || "") + (n ? "" : " cero") },
      el("strong", { text: String(n) }), el("span", { text: etiqueta }), detalle ? el("em", { text: detalle }) : null);
    const segmento = (valor, texto) => el("button", { type: "button", role: "radio", "aria-checked": String(vistaAgenda === valor), class: vistaAgenda === valor ? "activo" : null, text: texto,
      onclick: () => { vistaAgenda = valor; pintarAgenda(); } });
    const cumplidas = resueltos.filter((c) => c.estado === "cumplida").length;
    dialogoAgenda.replaceChildren(
      el("div", { class: "dialogo-axio-cabecera" },
        el("div", null,
          el("h2", { id: "agenda-titulo", text: "Agenda de compromisos" }),
          el("span", { class: "dialogo-axio-sub", text: "Las promesas de pago anotadas en el modo llamada o en la ficha" })),
        el("div", { class: "segmentado ag-vista", role: "radiogroup", "aria-label": "De quién" }, segmento("mias", "Mías"), segmento("todas", "Del equipo")),
        el("button", { class: "boton boton-texto boton-cerrar", type: "button", "aria-label": "Cerrar", "data-cerrar": "", text: "✕" })),
      el("div", { class: "dialogo-axio-cuerpo" },
        el("div", { class: "dia-cifras ag-cifras" },
          cifra(grupos[0][2].length, "vencidas sin revisar", grupos[0][2].length ? pesos(suma(grupos[0][2])) : null, "ag-cifra-vencida"),
          cifra(grupos[1][2].length, "vencen hoy", grupos[1][2].length ? pesos(suma(grupos[1][2])) : null, "ag-cifra-hoy"),
          cifra(grupos[2][2].length + grupos[3][2].length, "por venir", null),
          cifra(cumplidas, cumplidas === 1 ? "cumplida" : "cumplidas", resueltos.length ? `de ${resueltos.length} resueltas` : null)),
        ...grupos.filter(([, , lista]) => lista.length).map(([titulo, clase, lista]) => el("section", { class: "ag-grupo ag-grupo-" + clase },
          el("h3", null, titulo, el("span", { text: ` · ${lista.length}${suma(lista) ? " · " + pesos(suma(lista)) : ""}` })),
          ...lista.map((c) => tarjetaCompromiso(c, true)))),
        pendientes.length ? null : el("p", { class: "dia-vacio", text: !agenda.cargada ? "Cargando la agenda…"
          : vistaAgenda === "mias" ? "No tienes compromisos pendientes. Las promesas que anotes en el modo llamada (tecla L) aparecen aquí." : "El equipo no tiene compromisos pendientes." }),
        resueltos.length ? el("details", { class: "ag-grupo ag-resueltos" },
          el("summary", null, `Resueltos hace poco · ${resueltos.length}`),
          ...resueltos.map((c) => tarjetaCompromiso(c, true))) : null),
      el("div", { class: "dialogo-axio-pie" },
        el("span", { text: !agenda.configurada ? "⚠️ Solo en esta pestaña: falta conectar la hoja de la agenda («url_agenda» en la configuración)."
          : agenda.hoja ? `Compartida con el equipo en la hoja «${agenda.hoja}».` : "Compartida con todo el equipo." }),
        el("button", { class: "boton boton-chico", type: "button", text: "↻ Actualizar", onclick: () => cargarAgenda() })));
  }

  // ---- el botón de la barra, con cuántas vencen hoy o ya vencieron (las mías)
  const cuentaAgenda = el("span", { class: "ba-cuenta", hidden: true });
  const botonAgenda = el("button", { class: "boton boton-texto boton-agenda", type: "button", title: "Agenda de compromisos (tecla A)",
    "aria-label": "Agenda de compromisos", onclick: () => mostrarAgenda() },
  el("span", { class: "ba-icono", "aria-hidden": "true", text: "🤝" }), el("span", { class: "boton-velo-texto", text: "Agenda" }), cuentaAgenda);
  (document.querySelector(".boton-velo") || zonaUsuario).before(botonAgenda);

  const urgentesMias = () => agenda.compromisos.filter((c) => c.autor === agenda.yo && c.estado === "pendiente" && ["vencida", "hoy"].includes(estadoCompromiso(c)));
  function pintarBotonAgenda() {
    const n = urgentesMias().length;
    cuentaAgenda.hidden = !n;
    cuentaAgenda.textContent = n > 99 ? "99+" : String(n);
    botonAgenda.setAttribute("aria-label", n ? `Agenda de compromisos: ${plural(n, "pendiente para hoy o vencido", "pendientes para hoy o vencidos")}` : "Agenda de compromisos");
  }

  // ---- al entrar: «hoy vencen 3 promesas», una vez al día por pestaña
  const CLAVE_AVISO_AGENDA = "axio_agenda_aviso";
  let avisoAgendaHecho = false;
  const avisoAgenda = el("div", { class: "oferta-portapapeles aviso-agenda", role: "status", hidden: true });
  document.body.append(avisoAgenda);
  function avisarAgenda() {
    if (avisoAgendaHecho || !agenda.cargada) return;
    try { if (sessionStorage.getItem(CLAVE_AVISO_AGENDA) === hoyISO()) { avisoAgendaHecho = true; return; } } catch (_) { /* sin almacenamiento */ }
    // Cuando la página ya está lista y sin ventanas encima.
    if (document.body.classList.contains("cargando-app") || document.querySelector("dialog[open]")) { setTimeout(avisarAgenda, 2000); return; }
    avisoAgendaHecho = true;
    const urgentes = urgentesMias();
    if (!urgentes.length) return;
    try { sessionStorage.setItem(CLAVE_AVISO_AGENDA, hoyISO()); } catch (_) { /* sin almacenamiento */ }
    const hoy = urgentes.filter((c) => estadoCompromiso(c) === "hoy").length;
    const vencidas = urgentes.length - hoy;
    const texto = [hoy ? `${plural(hoy, "promesa vence", "promesas vencen")} hoy` : null, vencidas ? `${plural(vencidas, "vencida", "vencidas")} sin revisar` : null].filter(Boolean).join(" y ");
    const cerrar = () => { avisoAgenda.hidden = true; };
    avisoAgenda.replaceChildren(
      el("span", { class: "oferta-texto" }, "🤝 ", el("strong", { text: texto.charAt(0).toUpperCase() + texto.slice(1) })),
      el("button", { class: "boton boton-principal boton-chico", type: "button", text: "Ver la agenda", onclick: () => { cerrar(); mostrarAgenda(); } }),
      el("button", { class: "boton boton-texto oferta-cerrar", type: "button", "aria-label": "Cerrar", text: "✕", onclick: cerrar }));
    avisoAgenda.hidden = false;
    setTimeout(cerrar, 20000);
  }

  // La agenda se pone al día sola cada pocos minutos y al volver a la pestaña.
  setInterval(() => { if (!document.hidden) cargarAgenda(); }, MS_REFRESCAR_AGENDA);
  document.addEventListener("visibilitychange", () => { if (!document.hidden && Date.now() - ultimaAgenda > 60000) cargarAgenda(); });

  // ------------------------------------------------------------------ bitácora del equipo
  // Lo que se hace con cada persona (una llamada y cómo terminó, un WhatsApp, una gestión en
  // la Matriz, una interacción) queda también en la agenda del equipo, no solo en «Tu día»:
  // así se arma el historial de la ficha («Qué se hizo») y el resumen de la semana. En el
  // servidor, en agenda_web.json; en la versión de navegador, en la hoja de la agenda.
  const TIPOS_BITACORA = {
    llamada: { icono: "📞", texto: "Llamada" },
    whatsapp: { icono: "💬", texto: "WhatsApp" },
    matriz: { icono: "🧾", texto: "Gestión en la Matriz" },
    interaccion: { icono: "🤝", texto: "Interacción en la app" },
  };
  const RESULTADOS_BITACORA = {
    contesto: "contestó", no_contesto: "no contestó", promesa: "prometió pagar", equivocado: "número equivocado",
    respondio: "respondió", no_respondio: "no respondió",
  };
  const historiales = new Map();   // cédula -> { hora, promesa } (el historial completo de la persona)

  function nombreDeCedula(cedula) {
    const a = busqueda && busqueda.asociado;
    if (a && a.cedula_limpia === cedula) return a.nombre || "";
    const p = leerDia().personas.find((x) => x.cedula_limpia === cedula);
    return (p && p.nombre) || "";
  }

  // Sin aviso: es un registro de fondo. Si falla, queda en «Tu día» y no se insiste.
  async function anotarEnBitacora(tipo, cedula, datos = {}) {
    if (!TIPOS_BITACORA[tipo] || !/^\d{5,12}$/.test(String(cedula || ""))) return;
    try {
      const { datos: d } = await apiJson("/api/agenda", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accion: "gestion", tipo, cedula, nombre: datos.nombre || nombreDeCedula(cedula),
          resultado: datos.resultado || "", texto: datos.texto || "", autor_nombre: nombreQuien() }),
      });
      historiales.delete(cedula);
      ponerAgenda(d);
    } catch (_) { /* queda en «Tu día» */ }
  }

  // El historial completo de una persona (las gestiones de la agenda solo traen la última semana).
  function historialDe(cedula) {
    const guardado = historiales.get(cedula);
    if (guardado && Date.now() - guardado.hora < 60000) return guardado.promesa;
    const promesa = apiJson("/api/agenda?cedula=" + encodeURIComponent(cedula))
      .then(({ datos }) => (datos.historial && datos.historial.gestiones) || []);
    promesa.catch(() => historiales.delete(cedula));
    historiales.set(cedula, { hora: Date.now(), promesa });
    return promesa;
  }

  // ---- «Qué se hizo»: el historial en la ficha
  // Todo lo del equipo con la persona en una línea de tiempo: gestiones, notas y compromisos
  // (anotados y resueltos), lo más nuevo arriba. Arriba de todo, si alguien la gestionó hace
  // poco, se dice («Ana la llamó hace 20 min»), para no llamarla dos veces.
  const MS_RECIENTE = 4 * 3600000;
  function eventosDe(cedula, gestiones) {
    const ev = [];
    for (const g of gestiones) {
      const t = TIPOS_BITACORA[g.tipo] || { icono: "•", texto: "Gestión" };
      ev.push({ cuando: g.creado, icono: t.icono, clase: "hi-" + g.tipo, quien: autorDe(g), mio: g.autor === agenda.yo, id: g.id, gestion: true,
        texto: t.texto + (g.resultado ? " · " + (RESULTADOS_BITACORA[g.resultado] || g.resultado) : ""), nota: g.texto });
    }
    for (const n of notasDe(cedula)) ev.push({ cuando: n.creado, icono: "📝", clase: "hi-nota", quien: autorDe(n), texto: "Nota", nota: n.texto });
    for (const c of agenda.compromisos.filter((x) => x.cedula === cedula)) {
      ev.push({ cuando: c.creado, icono: "🤝", clase: "hi-promesa", quien: autorDe(c),
        texto: `Promesa: ${c.monto ? pesos(c.monto) : "un pago"} el ${fechaPromesa(c.fecha)}`, nota: c.nota });
      if (c.estado !== "pendiente" && c.actualizado) {
        ev.push({ cuando: c.actualizado, icono: c.estado === "cumplida" ? "✓" : "✗", clase: "hi-" + c.estado,
          quien: c.actualizado_por === agenda.yo ? "tú" : c.actualizado_por || "alguien",
          texto: c.estado === "cumplida" ? "Cumplió la promesa" : "No cumplió la promesa" });
      }
    }
    return ev.filter((e) => e.cuando).sort((x, y) => String(y.cuando).localeCompare(String(x.cuando)));
  }

  function bloqueHistorial(a) {
    const caja = el("section", { class: "asociado-historial", "aria-label": "Historial con la persona" });
    let abierto = false;
    let gestiones = null;   // null: cargando
    let error = false;
    const VISIBLES = 4;
    caja.repintar = () => {
      // Mientras llega el historial completo, las de la semana (vienen con la agenda).
      const lista = gestiones || (agenda.gestiones || []).filter((g) => g.cedula === a.cedula_limpia);
      const eventos = eventosDe(a.cedula_limpia, lista);
      const ultimo = eventos.find((e) => e.gestion);
      // Solo si fue otra persona del equipo: lo propio ya se sabe.
      const reciente = ultimo && !ultimo.mio && Date.now() - new Date(ultimo.cuando).getTime() < MS_RECIENTE;
      const mostrar = abierto ? eventos : eventos.slice(0, VISIBLES);
      caja.classList.toggle("hi-vacio", !eventos.length);
      caja.replaceChildren(...[
        el("div", { class: "hi-cabecera" },
          el("strong", { class: "hi-titulo", text: "🕘 Qué se hizo" }),
          eventos.length ? el("span", { class: "hi-cuenta", text: plural(eventos.length, "registro", "registros") }) : null,
          reciente ? el("span", { class: "hi-aviso", text: `${ultimo.quien}: ${ultimo.texto.toLowerCase()} ${haceCuanto(ultimo.cuando)}` }) : null),
        eventos.length ? el("ol", { class: "hi-lista" }, ...mostrar.map((e) => el("li", { class: "hi-item " + e.clase },
          el("span", { class: "hi-icono", "aria-hidden": "true", text: e.icono }),
          el("div", { class: "hi-textos" },
            el("span", { class: "hi-que", text: e.texto }),
            e.nota ? el("span", { class: "hi-nota", text: "«" + e.nota + "»" }) : null,
            el("span", { class: "hi-autor", text: `${e.quien} · ${haceCuanto(e.cuando)}` })),
          e.gestion && e.mio ? el("button", { class: "boton boton-texto hi-quitar", type: "button", title: "Quitar este registro (lo anotaste tú)", "aria-label": "Quitar el registro",
            text: "✕", onclick: async (ev) => {
              ev.currentTarget.disabled = true;
              if (await cambiarAgenda("borrar_gestion", { id: e.id }, "Registro quitado del historial.")) { historiales.delete(a.cedula_limpia); recargar(); }
            } }) : null))) : null,
        eventos.length > VISIBLES ? el("button", { class: "boton boton-texto hi-mas", type: "button",
          text: abierto ? "Ver menos" : `Ver todo (${eventos.length})`, onclick: () => { abierto = !abierto; caja.repintar(); } }) : null,
        !eventos.length ? el("p", { class: "hi-pie", text: gestiones === null && !error ? "Buscando lo que se ha hecho con esta persona…"
          : "Todavía no hay nada anotado. Las llamadas, los WhatsApp y las gestiones quedan aquí para todo el equipo." }) : null,
        error ? el("p", { class: "hi-pie ag-pie-ambar", text: "⚠️ No pude traer el historial completo; se ve lo de esta semana." }) : null].filter(Boolean));
    };
    function recargar() {
      historialDe(a.cedula_limpia).then((g) => { gestiones = g; error = false; caja.repintar(); }, () => { error = true; caja.repintar(); });
    }
    caja.recargar = recargar;
    caja.repintar();
    recargar();
    return caja;
  }

  // ---- notas e historial de la persona: la línea de aviso y la ventana
  // Pendientes de leer: notas y compromisos sin resolver (la cuenta de «⋯»).
  const cuentaPersona = (cedula) => notasDe(cedula).length + compromisosDe(cedula).filter((c) => c.estado === "pendiente").length;

  // Una línea en la ficha, solo si hay algo que saber: la promesa más urgente, la última nota
  // y si alguien del equipo la gestionó hace poco. Un toque abre la ventana.
  function avisosPersona(a) {
    const caja = el("div", { class: "asociado-avisos", hidden: true });
    caja.repintar = () => {
      const partes = [];
      const promesa = compromisosDe(a.cedula_limpia).find((c) => c.estado === "pendiente");
      if (promesa) {
        const e = estadoCompromiso(promesa);
        partes.push({ clase: "ap-" + e, icono: "🤝", pestana: "notas",
          texto: `${promesa.monto ? pesos(promesa.monto) : "Un pago"} · ${cuandoCompromiso(promesa)}` });
      }
      const notas = notasDe(a.cedula_limpia);
      if (notas.length) {
        const t = notas[0].texto;
        partes.push({ clase: "ap-nota", icono: "📝", pestana: "notas",
          texto: (notas.length > 1 ? `${notas.length} notas · ` : "") + "«" + (t.length > 70 ? t.slice(0, 68).trim() + "…" : t) + "»" });
      }
      const g = (agenda.gestiones || []).filter((x) => x.cedula === a.cedula_limpia && x.autor !== agenda.yo)
        .sort((x, y) => String(y.creado).localeCompare(String(x.creado)))[0];
      if (g && Date.now() - new Date(g.creado).getTime() < MS_RECIENTE) {
        const t = TIPOS_BITACORA[g.tipo] || { icono: "•", texto: "Gestión" };
        partes.push({ clase: "ap-equipo", icono: t.icono, pestana: "historial",
          texto: `${String(g.autor_nombre || g.autor).split(/\s+/)[0]}: ${t.texto.toLowerCase()}${g.resultado ? " · " + (RESULTADOS_BITACORA[g.resultado] || g.resultado) : ""} ${haceCuanto(g.creado)}` });
      }
      caja.hidden = !partes.length;
      caja.replaceChildren(...partes.map((p) => el("button", { class: "ap-item " + p.clase, type: "button", title: "Ver en la ventana de notas",
        onclick: () => abrirDialogoPersona(a, p.pestana) },
      el("span", { class: "ap-icono", "aria-hidden": "true", text: p.icono }), el("span", { class: "ap-texto", text: p.texto }))));
    };
    caja.repintar();
    return caja;
  }

  const dialogoPersona = el("dialog", { class: "dialogo-axio dialogo-persona", "aria-labelledby": "persona-titulo" });
  document.body.append(dialogoPersona);
  dialogoPersona.addEventListener("click", (ev) => { if (ev.target === dialogoPersona || ev.target.closest("[data-cerrar]")) dialogoPersona.close(); });
  dialogoPersona.addEventListener("close", () => { personaDialogo = null; bloquesDialogo = null; dialogoPersona.replaceChildren(); });
  let personaDialogo = null;
  let pestanaDialogo = "notas";
  let bloquesDialogo = null;   // { notas, historial }: se crean una vez por apertura (no se pierde lo escrito)

  function abrirDialogoPersona(a, pestana) {
    if (personaDialogo !== a) bloquesDialogo = null;
    personaDialogo = a;
    pestanaDialogo = pestana || "notas";
    pintarDialogoPersona();
    if (!dialogoPersona.open) dialogoPersona.showModal();
    if (pestanaDialogo === "notas") setTimeout(() => { const c = dialogoPersona.querySelector(".ag-campo-nota"); if (c) c.focus({ preventScroll: true }); }, 60);
  }

  function pintarDialogoPersona() {
    const a = personaDialogo;
    if (!a) return;
    if (!bloquesDialogo) bloquesDialogo = { notas: bloqueAgenda(a), historial: bloqueHistorial(a) };
    else { bloquesDialogo.notas.repintar(); bloquesDialogo.historial.repintar(); }
    const pendientes = cuentaPersona(a.cedula_limpia);
    const pestana = (valor, texto, n) => el("button", { type: "button", role: "tab", "aria-selected": String(pestanaDialogo === valor),
      class: pestanaDialogo === valor ? "activo" : null, onclick: () => { pestanaDialogo = valor; pintarDialogoPersona(); } },
    texto, n ? el("span", { class: "ma-insignia", text: String(n) }) : null);
    const nombre = nombrePropio(a.nombre) || "la persona";
    if (!dialogoPersona.firstChild) {
      dialogoPersona.append(
        el("div", { class: "dialogo-axio-cabecera" },
          el("div", null, el("h2", { id: "persona-titulo", text: nombre }),
            el("span", { class: "dialogo-axio-sub", text: "CC " + formatoMiles.format(Number(a.cedula_limpia)) })),
          el("button", { class: "boton boton-texto boton-cerrar", type: "button", "aria-label": "Cerrar", "data-cerrar": "", text: "✕" })),
        el("div", { class: "dp-pestanas segmentado", role: "tablist", "aria-label": "Qué ver" }),
        el("div", { class: "dialogo-axio-cuerpo dp-cuerpo" }));
    }
    dialogoPersona.querySelector(".dp-pestanas").replaceChildren(
      pestana("notas", "📝 Notas y compromisos", pendientes), pestana("historial", "🕘 Qué se hizo", 0));
    const cuerpo = dialogoPersona.querySelector(".dp-cuerpo");
    const bloque = pestanaDialogo === "notas" ? bloquesDialogo.notas : bloquesDialogo.historial;
    if (cuerpo.firstChild !== bloque) cuerpo.replaceChildren(bloque);
  }

  // ---- quién más está viendo a la persona
  // Mientras una ficha está a la vista, la página avisa cada 45 s; si otra persona del equipo
  // tiene abierta la misma, aparece «👀 Ana también está viendo a esta persona». En el
  // servidor vive solo en memoria; en la versión de navegador, en la hoja de la agenda.
  const MS_PRESENCIA = 45000;
  let presencia = { cedula: null, otros: [], reloj: null, nodo: null };
  async function avisarPresencia(cedula) {
    try {
      const { datos } = await apiJson("/api/viendo", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cedula: cedula || null, autor_nombre: nombreQuien() }), tiempo: 15000,
      });
      if (cedula !== presencia.cedula) return;
      presencia.otros = Array.isArray(datos.otros) ? datos.otros : [];
      pintarPresencia();
    } catch (_) { /* sin aviso: no es indispensable */ }
  }
  function pintarPresencia() {
    const nodo = presencia.nodo;
    if (!nodo || !nodo.isConnected) return;
    const otros = presencia.otros.map((o) => String(o.nombre || o.usuario || "").split(/\s+/)[0]).filter(Boolean);
    nodo.hidden = !otros.length;
    if (!otros.length) { nodo.replaceChildren(); return; }
    const quienes = otros.length === 1 ? otros[0] : otros.slice(0, -1).join(", ") + " y " + otros.at(-1);
    nodo.replaceChildren(el("span", { class: "av-ojos", "aria-hidden": "true", text: "👀" }),
      el("span", { text: `${quienes} también ${otros.length === 1 ? "está" : "están"} viendo a esta persona. Pónganse de acuerdo antes de llamarla.` }));
  }
  function vigilarPresencia(a, nodo) {
    const cedula = (a && a.cedula_limpia) || null;
    if (nodo) presencia.nodo = nodo;
    if (cedula === presencia.cedula) { pintarPresencia(); return; }
    clearInterval(presencia.reloj);
    const habia = presencia.cedula;
    presencia = { ...presencia, cedula, otros: [], reloj: null };
    if (!cedula) { if (habia) avisarPresencia(null); return; }
    avisarPresencia(cedula);
    presencia.reloj = setInterval(() => { if (!document.hidden) avisarPresencia(presencia.cedula); }, MS_PRESENCIA);
  }
  document.addEventListener("visibilitychange", () => { if (!document.hidden && presencia.cedula) avisarPresencia(presencia.cedula); });
  window.addEventListener("pagehide", () => { if (presencia.cedula) { presencia.cedula = null; avisarPresencia(null); } });

  // ---- personas abiertas, como pestañas
  // Las últimas fichas abiertas en esta pestaña, en una tira arriba de la ficha: se salta
  // entre ellas sin volver a buscar (sirve cuando alguien llama mientras se atiende a otra).
  const CLAVE_PESTANAS = "axio_pestanas";
  const MAX_PESTANAS = 6;
  function leerPestanas() {
    try { const l = JSON.parse(sessionStorage.getItem(CLAVE_PESTANAS)); return Array.isArray(l) ? l : []; } catch (_) { return []; }
  }
  function guardarPestanas(l) { try { sessionStorage.setItem(CLAVE_PESTANAS, JSON.stringify(l)); } catch (_) { /* sin almacenamiento */ } }
  function recordarPestana(a) {
    if (!a || !a.cedula_limpia) return;
    const l = leerPestanas();
    const i = l.findIndex((p) => p.cedula === a.cedula_limpia);
    const p = { cedula: a.cedula_limpia, nombre: a.nombre || "", mora: Boolean(creditosDe(a).some((x) => x.estado.mora)) };
    if (i >= 0) l[i] = p; else { l.push(p); while (l.length > MAX_PESTANAS) l.shift(); }
    guardarPestanas(l);
  }
  function tiraPestanas(actual) {
    const l = leerPestanas();
    if (l.length < 2) return null;
    const ir = (cedula) => { campo.value = cedula; buscar(); };
    const tira = el("nav", { class: "pestanas-personas", "aria-label": "Personas abiertas" },
      ...l.map((p) => {
        const activa = actual && p.cedula === actual.cedula_limpia;
        const nombre = nombrePropio(p.nombre) || "CC " + formatoMiles.format(Number(p.cedula));
        return el("div", { class: "pp-pestana" + (activa ? " activa" : "") + (p.mora ? " pp-mora" : "") },
          el("button", { class: "pp-ir", type: "button", title: `${nombre} · CC ${formatoMiles.format(Number(p.cedula))}`, "aria-current": activa ? "page" : null,
            onclick: () => { if (!activa) ir(p.cedula); } },
          el("span", { class: "pp-inicial", "aria-hidden": "true", text: iniciales(p.nombre) || "#" }),
          el("span", { class: "pp-nombre", text: nombre.split(" ").slice(0, 2).join(" ") })),
          el("button", { class: "pp-cerrar", type: "button", "aria-label": "Cerrar " + nombre, title: "Quitar de las personas abiertas", text: "✕",
            onclick: () => {
              const quedan = leerPestanas().filter((x) => x.cedula !== p.cedula);
              guardarPestanas(quedan);
              if (activa && quedan.length) ir(quedan.at(-1).cedula);
              else { const nueva = tiraPestanas(actual); if (nueva) tira.replaceWith(nueva); else tira.remove(); }
            } }));
      }));
    return tira;
  }

  // ---- después de un WhatsApp: ¿cómo terminó?
  // Al volver a Axio tras abrir WhatsApp, una barrita pregunta el resultado en un toque. Lo
  // que se elija queda en el historial de la persona (si se cierra, queda «WhatsApp» solo).
  const preguntaWhatsapp = el("div", { class: "oferta-portapapeles pregunta-resultado", role: "status", hidden: true });
  document.body.append(preguntaWhatsapp);
  let whatsappPendiente = null;
  function cerrarPreguntaWhatsapp(resultado) {
    const p = whatsappPendiente;
    whatsappPendiente = null;
    preguntaWhatsapp.hidden = true;
    if (!p) return;
    clearTimeout(p.reloj);
    anotarEnBitacora("whatsapp", p.cedula, { nombre: p.nombre, resultado: resultado || "", texto: p.plantilla || "" });
    if (resultado === "promesa") {
      const a = busqueda && busqueda.asociado;
      toast(a && a.cedula_limpia === p.cedula ? "🤝 Anota el valor y la fecha en «+ Compromiso» de la ficha." : "Anotado: prometió pagar.");
    } else if (resultado) toast("Anotado en el historial.");
  }
  function preguntarWhatsapp() {
    const p = whatsappPendiente;
    if (!p || p.preguntado || Date.now() - p.hora < 2500) return;
    p.preguntado = true;
    const nombre = nombrePropio(p.nombre).split(" ")[0] || "la persona";
    const opcion = (clave, texto) => el("button", { class: "boton boton-chico", type: "button", text: texto, onclick: () => cerrarPreguntaWhatsapp(clave) });
    preguntaWhatsapp.replaceChildren(
      el("span", { class: "oferta-texto" }, "💬 ", el("strong", { text: `¿Cómo te fue con ${nombre} por WhatsApp?` })),
      el("div", { class: "pr-opciones" }, opcion("respondio", "Respondió"), opcion("no_respondio", "No respondió"), opcion("promesa", "🤝 Prometió pagar")),
      el("button", { class: "boton boton-texto oferta-cerrar", type: "button", "aria-label": "Sin resultado", title: "Anotar solo que se escribió", text: "✕", onclick: () => cerrarPreguntaWhatsapp("") }));
    preguntaWhatsapp.hidden = false;
    p.reloj = setTimeout(() => cerrarPreguntaWhatsapp(""), 30000);
  }
  function esperarResultadoWhatsapp(cedula, plantilla) {
    if (whatsappPendiente) cerrarPreguntaWhatsapp("");
    whatsappPendiente = { cedula, nombre: nombreDeCedula(cedula), plantilla, hora: Date.now(), preguntado: false };
    // Si en 3 minutos no volvió (o se quedó en Axio con WhatsApp en otra ventana), se pregunta igual.
    whatsappPendiente.reloj = setTimeout(preguntarWhatsapp, 180000);
  }
  document.addEventListener("visibilitychange", () => { if (!document.hidden) preguntarWhatsapp(); });
  window.addEventListener("focus", () => setTimeout(preguntarWhatsapp, 300));
  window.addEventListener("pagehide", () => { if (whatsappPendiente) cerrarPreguntaWhatsapp(""); });

  // Lo de «Tu día» que también va a la bitácora del equipo (ver anotarAccion).
  function alAnotarAccion(accion, cedula) {
    const c = soloDigitos(cedula);
    if (!c) return;
    if (accion.tipo === "whatsapp") esperarResultadoWhatsapp(c, accion.plantilla);
    else if (accion.tipo === "llamada") anotarEnBitacora("llamada", c, { resultado: accion.resultado, texto: accion.nota || "" });
    else if (accion.tipo === "matriz" || accion.tipo === "interaccion") anotarEnBitacora(accion.tipo, c, { texto: accion.tipo === "matriz" ? accion.texto || "" : "" });
  }

  // ---- notas por voz
  // Un micrófono al lado de las notas: se dicta en vez de escribir (el navegador convierte la
  // voz en texto; en Chrome lo hace el servicio de voz de Google). Solo aparece si el
  // navegador sabe hacerlo.
  const Reconocedor = window.SpeechRecognition || window.webkitSpeechRecognition;
  function botonVoz(campoTexto) {
    if (!Reconocedor) return null;
    let rec = null;
    const boton = el("button", { class: "boton boton-chico boton-voz", type: "button", "aria-label": "Dictar la nota", "aria-pressed": "false",
      title: "Dictar la nota con la voz (otra vez para terminar)" });
    boton.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21"/></svg>';
    const parar = () => { if (rec) { try { rec.stop(); } catch (_) { /* ya paró */ } } };
    boton.addEventListener("click", () => {
      if (rec) { parar(); return; }
      rec = new Reconocedor();
      rec.lang = "es-CO";
      rec.interimResults = true;
      rec.continuous = false;
      const base = campoTexto.value.trim();
      rec.onresult = (ev) => {
        const dicho = Array.from(ev.results).map((r) => r[0].transcript).join(" ").trim();
        campoTexto.value = (base ? base + " " : "") + dicho;
        campoTexto.dispatchEvent(new Event("input", { bubbles: true }));
      };
      rec.onerror = (ev) => {
        if (ev.error === "not-allowed" || ev.error === "service-not-allowed") toast("El navegador no dio permiso para usar el micrófono.");
        else if (ev.error === "no-speech") toast("No te escuché. Toca el micrófono y habla.");
        else if (ev.error === "network") toast("El dictado necesita internet.");
      };
      rec.onend = () => { rec = null; boton.classList.remove("escuchando"); boton.setAttribute("aria-pressed", "false"); campoTexto.focus(); };
      try {
        rec.start();
        boton.classList.add("escuchando");
        boton.setAttribute("aria-pressed", "true");
      } catch (_) { rec = null; }
    });
    return boton;
  }

  // ---- resumen de la semana (tecla R)
  // Los últimos 7 días del equipo, con lo que hay en la agenda: cuántas gestiones hizo cada
  // quien y de qué tipo, las promesas anotadas y cuánto se cumplió.
  const dialogoResumen = el("dialog", { class: "dialogo-axio dialogo-resumen", "aria-labelledby": "resumen-titulo" });
  document.body.append(dialogoResumen);
  dialogoResumen.addEventListener("click", (ev) => { if (ev.target === dialogoResumen || ev.target.closest("[data-cerrar]")) dialogoResumen.close(); });
  function mostrarResumen() {
    pintarResumen();
    if (!dialogoResumen.open) dialogoResumen.showModal();
    cargarAgenda();
  }
  function pintarResumen() {
    const hoy = new Date(); hoy.setHours(0, 0, 0, 0);
    const dias = Array.from({ length: 7 }, (_, i) => { const d = new Date(hoy); d.setDate(d.getDate() - 6 + i); return isoDe(d); });
    const desde = dias[0];
    const enSemana = (iso) => String(iso || "").slice(0, 10) >= desde;
    const gestiones = (agenda.gestiones || []).filter((g) => enSemana(g.creado));
    const anotadas = agenda.compromisos.filter((c) => enSemana(c.creado));
    const cumplidas = agenda.compromisos.filter((c) => c.estado === "cumplida" && enSemana(c.actualizado));
    const recuperado = cumplidas.reduce((s, c) => s + (Number(c.monto) || 0), 0);
    const llamadas = gestiones.filter((g) => g.tipo === "llamada");
    const contestaron = llamadas.filter((g) => g.resultado === "contesto" || g.resultado === "promesa").length;
    const cifra = (n, etiqueta, detalle, clase) => el("div", { class: "dia-cifra " + (clase || "") + (n ? "" : " cero") },
      el("strong", { text: typeof n === "number" ? formatoMiles.format(n) : n }), el("span", { text: etiqueta }), detalle ? el("em", { text: detalle }) : null);
    // Una columna por día, apilada por tipo.
    const porDia = dias.map((d) => gestiones.filter((g) => String(g.creado).slice(0, 10) === d));
    const maximo = Math.max(1, ...porDia.map((l) => l.length));
    const columnas = el("div", { class: "rs-dias", role: "img", "aria-label": "Gestiones por día: " + dias.map((d, i) => `${fechaCorta(aFecha(d))}: ${porDia[i].length}`).join(", ") },
      ...dias.map((d, i) => {
        const l = porDia[i];
        const f = aFecha(d);
        return el("div", { class: "rs-dia" + (d === isoDe(hoy) ? " hoy" : "") },
          el("span", { class: "rs-n", text: l.length ? String(l.length) : "" }),
          el("div", { class: "rs-pila", style: `--alto:${(l.length / maximo) * 100}%` },
            ...Object.keys(TIPOS_BITACORA).map((t) => { const n = l.filter((g) => g.tipo === t).length; return n ? el("span", { class: "rs-" + t, style: `flex:${n}` }) : null; }).filter(Boolean)),
          el("span", { class: "rs-etiqueta", text: f ? f.toLocaleDateString("es-CO", { weekday: "short" }).replace(".", "") : "" }));
      }));
    // Por persona del equipo.
    const personas = new Map();
    const de = (autor, nombre) => {
      if (!personas.has(autor)) personas.set(autor, { nombre: autor === agenda.yo ? "Tú" : nombre || autor, llamada: 0, whatsapp: 0, matriz: 0, interaccion: 0, promesas: 0, cumplidas: 0, total: 0 });
      return personas.get(autor);
    };
    for (const g of gestiones) { const p = de(g.autor, g.autor_nombre); if (g.tipo in p) p[g.tipo]++; p.total++; }
    for (const c of anotadas) de(c.autor, c.autor_nombre).promesas++;
    for (const c of cumplidas) de(c.autor, c.autor_nombre).cumplidas++;
    const filas = [...personas.values()].sort((x, y) => y.total - x.total || y.promesas - x.promesas);
    const tabla = filas.length ? el("table", { class: "rs-tabla" },
      el("thead", null, el("tr", null, ...["", "📞 Llamadas", "💬 WhatsApp", "🧾 Matriz", "🤝 App", "Promesas", "Cumplidas"].map((t) => el("th", { text: t })))),
      el("tbody", null, ...filas.map((p) => el("tr", null,
        el("th", { text: p.nombre }), ...[p.llamada, p.whatsapp, p.matriz, p.interaccion, p.promesas, p.cumplidas].map((n) => el("td", { class: n ? null : "cero", text: String(n) })))))) : null;
    dialogoResumen.replaceChildren(
      el("div", { class: "dialogo-axio-cabecera" },
        el("div", null, el("h2", { id: "resumen-titulo", text: "Resumen de la semana" }),
          el("span", { class: "dialogo-axio-sub", text: `Del ${fechaCorta(aFecha(desde))} a hoy · lo que el equipo anotó en Axio` })),
        el("button", { class: "boton boton-texto boton-cerrar", type: "button", "aria-label": "Cerrar", "data-cerrar": "", text: "✕" })),
      el("div", { class: "dialogo-axio-cuerpo" },
        el("div", { class: "dia-cifras" },
          cifra(gestiones.length, gestiones.length === 1 ? "gestión" : "gestiones", llamadas.length ? `${plural(llamadas.length, "llamada", "llamadas")}, ${Math.round((contestaron / llamadas.length) * 100)} % contestó` : null),
          cifra(anotadas.length, anotadas.length === 1 ? "promesa anotada" : "promesas anotadas"),
          cifra(cumplidas.length, cumplidas.length === 1 ? "promesa cumplida" : "promesas cumplidas", null, "rs-cifra-ok"),
          cifra(recuperado ? pesos(recuperado) : 0, "recuperado en promesas", null, "rs-cifra-ok")),
        el("section", { class: "rs-bloque" }, el("h3", { text: "Gestiones por día" }), columnas,
          el("div", { class: "rs-leyenda" }, ...Object.entries(TIPOS_BITACORA).map(([t, x]) => el("span", null, el("i", { class: "rs-" + t }), x.texto)))),
        tabla ? el("section", { class: "rs-bloque" }, el("h3", { text: "Por persona del equipo" }), el("div", { class: "rs-tabla-marco" }, tabla))
          : el("p", { class: "dia-vacio", text: agenda.cargada ? "Esta semana todavía no hay nada anotado. Las llamadas, los WhatsApp y las gestiones aparecen aquí." : "Cargando…" })),
      el("div", { class: "dialogo-axio-pie" },
        el("span", { text: "«Recuperado» suma el valor de las promesas marcadas como cumplidas esta semana." }),
        el("button", { class: "boton boton-chico", type: "button", text: "↻ Actualizar", onclick: () => cargarAgenda() })));
  }

  // ---- el detalle, pedido antes del clic
  // Al pasar el mouse por una fila (o al apoyar el dedo), su detalle se pide de una vez: al
  // hacer clic ya está llegando. Se guarda unos segundos.
  const detallesPedidos = new Map();   // url -> { hora, promesa }
  function pedirDetalle(url) {
    const g = detallesPedidos.get(url);
    if (g && Date.now() - g.hora < 20000) return g.promesa;
    const promesa = apiJson(url);
    promesa.catch(() => detallesPedidos.delete(url));
    detallesPedidos.set(url, { hora: Date.now(), promesa });
    if (detallesPedidos.size > 30) detallesPedidos.delete(detallesPedidos.keys().next().value);
    return promesa;
  }
  let temporizadorPrecarga = null;
  function precargarDetalle(url, ya) {
    clearTimeout(temporizadorPrecarga);
    if (ya) { pedirDetalle(url).catch(() => {}); return; }
    temporizadorPrecarga = setTimeout(() => pedirDetalle(url).catch(() => {}), 90);
  }

  // ------------------------------------------------------------------ una persona por su cédula
  // Para la vista previa y el menú del clic derecho: la ficha de una cédula sin hacer una
  // búsqueda (/api/persona). Se recuerda un par de minutos.
  const COLUMNA_CEDULA = /c[eé]dula|^c\.?\s?c\.?$|identificaci|documento|^nit\b/i;
  const personas = new Map();   // cédula -> { hora, promesa }
  function personaDe(cedula) {
    const guardada = personas.get(cedula);
    if (guardada && Date.now() - guardada.hora < 120000) return guardada.promesa;
    const promesa = apiJson("/api/persona?c=" + encodeURIComponent(cedula)).then(({ status, datos }) => {
      if (status === 202) { personas.delete(cedula); throw new Error("Los datos todavía se están cargando."); }
      return datos.asociado || null;
    });
    promesa.catch(() => personas.delete(cedula));
    personas.set(cedula, { hora: Date.now(), promesa });
    return promesa;
  }
  function cedulaDeValores(columnas, valores) {
    const j = (columnas || []).findIndex((c) => COLUMNA_CEDULA.test(String(c).trim()));
    if (j < 0) return "";
    const d = soloDigitos(valores[j]);
    return d.length >= 5 && d.length <= 12 ? d : "";
  }
  // Lo que se sabe de una fila (de los resultados, de la tabla completa o de la lista de trabajo).
  function datosDeFila(nodo) {
    if (nodo.fila && nodo.columnas) {
      return { cedula: cedulaDeValores(nodo.columnas, nodo.fila.v), columnas: nodo.columnas, valores: nodo.fila.v, nodo,
        pago: nodo.fuente === "Extractos" && busqueda ? `/api/detalle/${encodeURIComponent(busqueda.id)}/${nodo.fila.i}` : null,
        abrir: () => nodo.click() };
    }
    if (nodo.dataset.p !== undefined && nodo.closest(".tc-tabla")) {
      const valores = [...nodo.cells].slice(1).map((td) => td.textContent);
      return { cedula: cedulaDeValores(tc.columnas, valores), columnas: tc.columnas, valores, nodo,
        pago: `/api/tabla/detalle/${nodo.dataset.p}`, abrir: () => nodo.click() };
    }
    if (nodo.dataset.cedula) {
      const f = lista && lista.filas.find((x) => x.cedula === nodo.dataset.cedula);
      return { cedula: nodo.dataset.cedula, nombre: f && f.nombre, abrir: () => { const b = nodo.querySelector(".pl-ir"); if (b) b.click(); } };
    }
    return null;
  }
  const FILAS_CON_MENU = "#resultados tbody tr[tabindex], .tc-tabla tbody tr[data-p], .pl-fila[data-cedula]";

  // ------------------------------------------------------------------ clic derecho
  // Sobre una fila: lo que más se hace con esa persona sin abrir el detalle (ficha, llamada,
  // WhatsApp, copiar, lista, fijar, enlace). También con la tecla de menú o Shift+F10.
  let menuContexto = null;
  function cerrarMenuContexto() {
    if (!menuContexto) return;
    try { menuContexto.hidePopover(); } catch (_) { /* ya cerrado */ }
    menuContexto.remove();
    menuContexto = null;
  }

  async function conPersona(cedula, hacer) {
    try {
      const a = await personaDe(cedula);
      if (!a) { toast("Esa cédula no tiene ficha: no aparece en las líneas de crédito ni en WhatsApp."); return; }
      anotarPersona(a);
      hacer(a);
    } catch (e) {
      toast(explicarError(e).titulo);
    }
  }

  function agregarALista(cedula) {
    if (lista && lista.filas.some((f) => f.cedula === cedula)) { toast("Ya está en la lista de trabajo."); return; }
    if (!lista) { nuevaLista([cedula]); toast("Lista de trabajo nueva con esta cédula."); return; }
    lista.filas.push({ cedula, estado: "pendiente", hecha: false, vista: false });
    lista.plegada = false;
    cambioLista();
    correrLista();
    toast(`Agregada a la lista de trabajo (${lista.filas.length}).`);
  }

  function abrirMenuContexto(datos, x, y) {
    cerrarMenuContexto();
    ocultarPrevia();
    const c = datos.cedula;
    const conocida = c && personas.get(c);
    const item = (icono, texto, accion, pista) => el("button", { class: "mc-item", type: "button", role: "menuitem",
      onclick: () => { cerrarMenuContexto(); accion(); } },
    el("span", { class: "mc-icono", "aria-hidden": "true", text: icono }), el("span", { class: "mc-texto", text: texto }), pista ? el("kbd", { text: pista }) : null);
    const separador = () => el("div", { class: "mc-separador", role: "separator" });
    const titulo = el("p", { class: "mc-titulo", text: c ? "CC " + formatoMiles.format(Number(c)) : "Fila" });
    const items = [
      datos.abrir ? item("👁", "Ver el detalle", datos.abrir, "Enter") : null,
      // Solo en la versión con Google (la que escribe en la Matriz) y en filas de Extractos:
      // abre el detalle con el formulario de gestión ya desplegado.
      gestionable(datos) ? item("✏️", "Gestionar el pago en la Matriz", () => abrirGestionRapida(datos)) : null,
      c ? item("👤", "Abrir la ficha de la persona", () => { campo.value = c; buscar(); }) : null,
      c ? separador() : null,
      c ? item("📞", "Modo llamada", () => conPersona(c, abrirLlamada)) : null,
      c ? item("💬", "Escribir por WhatsApp", () => conPersona(c, (a) => {
        if (!a.whatsapp) { toast("No está en el directorio de WhatsApp."); return; }
        const plantilla = plantillasWhatsapp(a, creditosDe(a))[0];
        anotarAccion({ tipo: "whatsapp", plantilla: plantilla.titulo }, a.cedula_limpia);
        window.open(enlaceWhatsapp(a.whatsapp, plantilla.texto), "_blank", "noopener");
      })) : null,
      c ? separador() : null,
      c ? item("📋", "Copiar la cédula", () => copiar(c, "Cédula copiada, lista para pegar en Siasoft.")) : null,
      datos.valores ? item("⧉", "Copiar la fila", () => copiar(datos.valores.join("\t"), "Fila copiada: pégala en Excel o en un correo.")) : null,
      c ? item("🔗", "Copiar el enlace a la ficha", () => copiar(enlacePersona(c), "Enlace copiado: quien lo abra entra con su cuenta y llega a esta ficha.")) : null,
      c ? separador() : null,
      c && !(lista && lista.filas.some((f) => f.cedula === c)) ? item("➕", "Agregar a la lista de trabajo", () => agregarALista(c)) : null,
      c ? item(estaFijado(c) ? "☆" : "★", estaFijado(c) ? "Quitar de mis fijados" : "Fijar (tenerla a mano)", async () => {
        let nombre = datos.nombre || "";
        if (!nombre) { try { nombre = ((await personaDe(c)) || {}).nombre || ""; } catch (_) { /* sin nombre */ } }
        alternarFijado(c, nombre);
      }) : null,
    ].filter(Boolean);
    if (!c) items.push(el("p", { class: "mc-nota", text: "Esta fila no tiene una columna de cédula." }));
    menuContexto = el("div", { class: "menu-contexto", popover: "auto", role: "menu", "aria-label": "Acciones de la fila" }, titulo, ...items);
    document.body.append(menuContexto);
    menuContexto.addEventListener("toggle", (e) => { if (e.newState === "closed" && menuContexto && e.target === menuContexto) { menuContexto.remove(); menuContexto = null; } });
    menuContexto.addEventListener("keydown", (e) => {
      const botones = [...menuContexto.querySelectorAll(".mc-item")];
      const k = botones.indexOf(document.activeElement);
      if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); botones[(k + (e.key === "ArrowDown" ? 1 : -1) + botones.length) % botones.length].focus(); }
      if (e.key === "Tab") { e.preventDefault(); cerrarMenuContexto(); }
    });
    menuContexto.showPopover();
    const m = menuContexto.getBoundingClientRect();
    menuContexto.style.left = Math.max(8, Math.min(window.innerWidth - m.width - 8, x)) + "px";
    menuContexto.style.top = Math.max(8, y + m.height > window.innerHeight - 8 ? y - m.height : y) + "px";
    const primero = menuContexto.querySelector(".mc-item");
    if (primero) primero.focus({ preventScroll: true });
    // El nombre llega después (si la persona no estaba ya en memoria).
    if (c) {
      const ponerNombre = (a) => { if (a && a.nombre && titulo.isConnected) titulo.replaceChildren(el("strong", { text: nombrePropio(a.nombre) }), " · CC " + formatoMiles.format(Number(c))); };
      if (conocida) conocida.promesa.then(ponerNombre, () => {});
      else personaDe(c).then(ponerNombre, () => {});
    }
    // Mientras se elige, ya se va trayendo lo que necesita «Gestionar el pago».
    precargarGestion(datos);
  }

  // ------------------------------------------------------------------ gestionar un pago (panel rápido)
  // Clic derecho en un pago → «Gestionar el pago en la Matriz»: una ventana chica solo con el
  // pago y sus cuatro casillas (sin todo el detalle). Lo que tarda —el detalle del pago y la
  // Matriz— se empieza a traer al abrir el menú. La ventana sale de la fila al instante con
  // un esqueleto de las casillas; cuando terminó de crecer entra el formulario con un fundido
  // y la ventana ajusta su alto con suavidad. El cursor queda en la primera casilla.
  const gestionable = (datos) => Boolean(datos && datos.pago && typeof window.axioGestionPago === "function"
    && (!window.axioGestionPago.disponible || window.axioGestionPago.disponible()));

  const detallesPago = new Map();   // url → { hora, promesa }: lo traído al abrir el menú
  function detallePago(url) {
    const previo = detallesPago.get(url);
    if (previo && Date.now() - previo.hora < 60000) return previo.promesa;
    const promesa = apiJson(url).then((r) => r.datos);
    promesa.catch(() => detallesPago.delete(url));
    detallesPago.set(url, { hora: Date.now(), promesa });
    return promesa;
  }
  function precargarGestion(datos) {
    if (!gestionable(datos)) return;
    detallePago(datos.pago).catch(() => {});
    if (window.axioGestionPago.precargar) window.axioGestionPago.precargar();
  }

  // Fecha, valor, banco y detalle del pago, tomados de la fila (están desde el primer instante).
  function resumenPago(columnas, valores) {
    const dato = (re) => {
      const j = columnas.findIndex((c) => re.test(String(c).trim().toUpperCase()));
      return j >= 0 ? String(valores[j] ?? "").trim() : "";
    };
    let valor = dato(/^(VALOR|CREDIT|MONTO)/);
    const numero = Number(valor.replace(/[$\s,]/g, ""));
    if (valor && Number.isFinite(numero) && /^[$\s\d,.-]+$/.test(valor)) valor = "$ " + formatoMiles.format(numero);
    return [["📅", dato(/^FECHA/), "Fecha"], ["💲", valor, "Valor"], ["🏦", dato(/BANCO/), "Banco"], ["📝", dato(/^(DETALLE|DESCRIP)/), "Detalle"]]
      .filter(([, t]) => t && !/^(nan|none)$/i.test(t));
  }

  function esqueletoGestion() {
    return el("div", { class: "dg-esqueleto", "aria-hidden": "true" },
      el("span", { class: "esqueleto-linea dg-esq-linea" }),
      el("div", { class: "gestion-casillas" }, ...[0, 1, 2, 3].map((i) => el("span", { class: "esqueleto-bloque dg-esq-casilla", style: `--i:${i}` }))),
      el("p", { class: "dg-nota gris" }));
  }

  const dialogoGestion = el("dialog", { class: "dialogo-axio dialogo-gestion", "aria-labelledby": "dg-titulo" });
  document.body.append(dialogoGestion);
  let gestionActual = null;   // { origen, observador, avisado }
  let turnoGestion = 0;       // para que un cierre a medias no cierre una ventana que se reabrió
  dialogoGestion.addEventListener("click", (ev) => { if (ev.target === dialogoGestion || ev.target.closest("[data-cerrar]")) cerrarGestion(); });
  dialogoGestion.addEventListener("cancel", (ev) => { ev.preventDefault(); cerrarGestion(); });

  const sinGuardarGestion = () => {
    const linea = dialogoGestion.querySelector(".gestion-estado.ambar");
    return Boolean(linea && /^Sin guardar/.test(linea.textContent));
  };

  async function abrirGestionRapida(datos) {
    if (!gestionable(datos)) { toast("Para gestionar en la Matriz hace falta la sesión de Google."); return; }
    ocultarPrevia();
    const turno = ++turnoGestion;
    const pedido = detallePago(datos.pago);
    if (window.axioGestionPago.precargar) window.axioGestionPago.precargar();
    const columnas = datos.columnas || [], valores = datos.valores || [];
    const jNombre = columnas.findIndex((c) => String(c).trim().toUpperCase() === "NOMBRE");
    const nombre = jNombre >= 0 ? String(valores[jNombre] || "").trim() : "";
    const sub = [nombre && !/^#/.test(nombre) ? nombrePropio(nombre) : "", datos.cedula ? "CC " + formatoMiles.format(Number(datos.cedula)) : ""]
      .filter(Boolean).join(" · ") || "Pago de los Extractos";

    const estado = el("span", { class: "dg-estado", hidden: true });
    const cuerpo = el("div", { class: "gestion-cuerpo dg-formulario" }, esqueletoGestion());
    const alto = el("div", { class: "dg-alto" }, cuerpo);
    const g = { origen: datos.nodo, observador: null, avisado: false };
    gestionActual = g;
    dialogoGestion.replaceChildren(
      el("div", { class: "dialogo-axio-cabecera" },
        el("div", null, el("h2", { id: "dg-titulo", text: "Gestionar el pago" }), el("span", { class: "dialogo-axio-sub", text: sub })),
        el("button", { class: "boton boton-texto boton-cerrar", type: "button", "aria-label": "Cerrar", "data-cerrar": "", text: "✕" })),
      el("div", { class: "dialogo-axio-cuerpo dg-cuerpo" },
        el("div", { class: "dg-resumen" },
          ...resumenPago(columnas, valores).map(([icono, texto, que]) => el("span", { class: "dg-dato", title: que },
            el("span", { class: "dg-dato-icono", "aria-hidden": "true", text: icono }), el("span", { class: "dg-dato-texto", text: texto }))),
          estado),
        alto),
      el("div", { class: "dialogo-axio-pie" },
        el("span", null, el("kbd", { text: "Esc" }), " cierra"),
        el("button", { class: "boton boton-chico", type: "button", text: "Ver el detalle completo",
          onclick: () => { const origen = g.origen; cerrarGestion(true, true); abrirDetalleDe(datos.pago, origen); } })));

    // El alto sigue al formulario con una transición (sin saltos al pasar del esqueleto a
    // las casillas, ni al aparecer un aviso o la confirmación de «Guardado»).
    let primero = true;
    g.observador = new ResizeObserver(() => {
      const h = cuerpo.offsetHeight;
      if (primero || sinMovimiento()) {
        alto.style.transition = "none";
        alto.style.height = h + "px";
        void alto.offsetHeight;
        alto.style.transition = "";
        primero = false;
        return;
      }
      alto.style.height = h + "px";
    });
    g.observador.observe(cuerpo);

    // Cuando el esqueleto da paso al formulario: fundido de entrada y cursor en la primera casilla.
    const llegada = new MutationObserver(() => {
      if (cuerpo.querySelector(".dg-esqueleto")) return;
      llegada.disconnect();
      cuerpo.classList.add("dg-llega");
      setTimeout(() => cuerpo.classList.remove("dg-llega"), 900);
      const primera = cuerpo.querySelector(".gestion-entrada:not(:disabled)");
      if (primera && !window.matchMedia("(pointer: coarse)").matches) primera.focus({ preventScroll: true });
    });
    llegada.observe(cuerpo, { childList: true });

    // Sale de la fila, igual que el detalle, pero sin desenfocar el fondo (más liviano).
    let crecer = Promise.resolve();
    dialogoGestion.getAnimations().forEach((a) => a.cancel());
    dialogoGestion.classList.remove("cerrando");
    const desdeOrigen = enPantalla(g.origen) && !sinMovimiento() && Boolean(dialogoGestion.animate);
    dialogoGestion.classList.toggle("desde-origen", desdeOrigen);
    if (!dialogoGestion.open) dialogoGestion.showModal();
    if (desdeOrigen) {
      crecer = crecerDesde(dialogoGestion, g.origen, 420).finished.catch(() => {});
    }

    let inicial = true;
    const mostrarEstado = (e) => {
      estado.hidden = !e;
      if (e) { estado.style.setProperty("--color", e.color); estado.textContent = `${e.icono} ${e.etiqueta}`; }
      if (!inicial) {
        estado.classList.remove("estado-cambio");
        void estado.offsetWidth;
        estado.classList.add("estado-cambio");
        detallesPago.delete(datos.pago);
        const nueva = trasGestionar(g.origen, e);
        if (nueva) g.origen = nueva;
      }
      inicial = false;
    };

    try {
      const [d] = await Promise.all([pedido, crecer]);
      if (turno !== turnoGestion) return;
      mostrarEstado(d.estado_pago);
      if (d.fuente !== "Extractos") throw new Error("este movimiento no es un pago de los Extractos");
      await window.axioGestionPago.formularioEn(d, cuerpo, mostrarEstado);
    } catch (e) {
      if (turno !== turnoGestion) return;
      cuerpo.replaceChildren(avisoError(e, () => { detallesPago.delete(datos.pago); abrirGestionRapida(datos); }));
    }
  }

  // forzar: cerrar aunque haya cambios sin guardar. seguido: se abre otra ventana enseguida
  // (el detalle completo), así que esta se va sin volver a la fila.
  function cerrarGestion(forzar, seguido) {
    const g = gestionActual;
    if (!dialogoGestion.open || dialogoGestion.classList.contains("cerrando")) return;
    if (!forzar && g && !g.avisado && sinGuardarGestion()) {
      g.avisado = true;
      toast("Tienes cambios sin guardar en la Matriz. Cierra otra vez para descartarlos.");
      const pie = dialogoGestion.querySelector(".gestion-pie");
      if (pie) { pie.classList.remove("dg-sacudir"); void pie.offsetWidth; pie.classList.add("dg-sacudir"); }
      return;
    }
    gestionActual = null;
    const turno = ++turnoGestion;
    if (g && g.observador) g.observador.disconnect();
    const origen = g && g.origen;
    const terminar = () => {
      if (turno !== turnoGestion) return;
      dialogoGestion.close();
      dialogoGestion.classList.remove("cerrando", "desde-origen");
      dialogoGestion.getAnimations().forEach((a) => a.cancel());
      dialogoGestion.replaceChildren();
      if (!seguido && origen && origen.isConnected) origen.focus({ preventScroll: true });
    };
    if (seguido || sinMovimiento() || !dialogoGestion.animate) { terminar(); return; }
    dialogoGestion.classList.add("cerrando");
    encogerHacia(dialogoGestion, origen, 220).finished.then(terminar, terminar);
  }

  document.addEventListener("contextmenu", (ev) => {
    if (ev.shiftKey || !ev.target.closest) return;   // Shift + clic derecho: el menú del navegador
    const nodo = ev.target.closest(FILAS_CON_MENU);
    if (!nodo || ev.target.closest("a, input, textarea, select")) return;
    const datos = datosDeFila(nodo);
    if (!datos) return;
    ev.preventDefault();
    // Con el teclado (tecla de menú o Shift+F10) no hay posición del mouse: debajo de la fila.
    let x = ev.clientX, y = ev.clientY;
    if (!x && !y) { const r = nodo.getBoundingClientRect(); x = r.left + 24; y = r.bottom; }
    abrirMenuContexto(datos, x, y);
  });
  window.addEventListener("scroll", cerrarMenuContexto, { passive: true });
  window.addEventListener("resize", cerrarMenuContexto);

  // ------------------------------------------------------------------ vista previa al pasar el mouse
  // Sobre una fila de pagos, después de un instante quieto: quién es la persona, su situación
  // en una frase, el saldo en mora y lo que el equipo anotó. Solo con mouse (no en el celular).
  const previa = el("div", { class: "vista-previa", role: "tooltip", hidden: true });
  document.body.append(previa);
  let filaPrevia = null;
  let temporizadorPrevia = null;
  let ratonX = 0, ratonY = 0;

  function ocultarPrevia() {
    clearTimeout(temporizadorPrevia);
    filaPrevia = null;
    previa.hidden = true;
    previa.classList.remove("visible");
  }

  function ubicarPrevia(fila) {
    const r = fila.getBoundingClientRect(), p = previa.getBoundingClientRect();
    const x = Math.max(8, Math.min(window.innerWidth - p.width - 8, ratonX + 14));
    const abajo = r.bottom + 8;
    previa.style.left = x + "px";
    previa.style.top = (abajo + p.height < window.innerHeight - 8 ? abajo : Math.max(8, r.top - p.height - 8)) + "px";
  }

  function pintarPrevia(a, cedula) {
    if (!a) {
      previa.replaceChildren(el("p", { class: "vp-nada" }, el("strong", { text: "CC " + formatoMiles.format(Number(cedula)) }), el("span", { text: "Sin ficha: no aparece en las líneas de crédito ni en WhatsApp." })));
      return;
    }
    const todos = creditosDe(a);
    const enMora = todos.filter((x) => x.estado.mora);
    const saldoMora = enMora.reduce((s, x) => s + numeroDe(x.e.saldo_actual || x.e.saldo), 0);
    const promesa = compromisosDe(a.cedula_limpia).find((c) => c.estado === "pendiente");
    const notas = notasDe(a.cedula_limpia);
    const frase = fraseAsociado(todos, a.pagos || []);
    frase.classList.add("vp-frase");
    previa.replaceChildren(
      el("div", { class: "vp-cabecera" },
        el("span", { class: "dia-avatar", "aria-hidden": "true", text: iniciales(nombrePropio(a.nombre)) }),
        el("div", { class: "vp-quien" },
          el("strong", { text: (estaFijado(a.cedula_limpia) ? "★ " : "") + (nombrePropio(a.nombre) || "Sin nombre") }),
          el("span", { text: [`CC ${a.cedula}`, a.distrito ? `Distrito ${a.distrito}` : null].filter(Boolean).join(" · ") }))),
      frase,
      el("div", { class: "vp-chips" },
        saldoMora ? el("span", { class: "vp-chip vp-mora", text: "Saldo en mora " + pesos(saldoMora) }) : null,
        promesa ? el("span", { class: "vp-chip vp-promesa", text: `🤝 ${promesa.monto ? pesos(promesa.monto) : "Pago"} · ${cuandoCompromiso(promesa)}` }) : null,
        notas.length ? el("span", { class: "vp-chip", text: "📝 " + plural(notas.length, "nota", "notas") }) : null),
      notas.length ? el("p", { class: "vp-nota", text: "«" + notas[0].texto + "»" }) : "",
      el("p", { class: "vp-pie", text: "Clic para el detalle · clic derecho para más acciones" }));
  }

  async function mostrarPrevia(fila, cedula) {
    if (filaPrevia !== fila || !fila.isConnected || menuContexto || document.querySelector("dialog[open]")) return;
    previa.replaceChildren(el("p", { class: "vp-cargando", text: "Buscando a la persona…" }));
    previa.hidden = false;
    ubicarPrevia(fila);
    let a;
    try { a = await personaDe(cedula); } catch (_) { ocultarPrevia(); return; }
    if (filaPrevia !== fila) return;
    pintarPrevia(a, cedula);
    ubicarPrevia(fila);
    previa.classList.add("visible");
  }

  // Con el movimiento del mouse (y no solo al entrar a la fila): así también sale si el mouse
  // ya estaba sobre la fila cuando se cerró un menú o una ventana.
  document.addEventListener("pointermove", (ev) => {
    ratonX = ev.clientX;
    ratonY = ev.clientY;
    if (!conMouse.matches || ev.pointerType !== "mouse" || !ev.target.closest) return;
    const fila = ev.target.closest("#resultados tbody tr[tabindex], .tc-tabla tbody tr[data-p]");
    if (fila === filaPrevia) return;
    ocultarPrevia();
    if (!fila || menuContexto || document.querySelector("dialog[open]")) return;
    const datos = datosDeFila(fila);
    if (!datos || !datos.cedula) return;
    // Si la persona ya está en pantalla (se buscó su cédula), sobra.
    if (fila.closest("#resultados") && busqueda && busqueda.asociado && busqueda.asociado.cedula_limpia === datos.cedula) return;
    filaPrevia = fila;
    temporizadorPrevia = setTimeout(() => mostrarPrevia(fila, datos.cedula), 600);
  }, { passive: true });
  for (const evento of ["pointerdown", "keydown", "wheel"]) document.addEventListener(evento, ocultarPrevia, { capture: true, passive: true });
  window.addEventListener("scroll", ocultarPrevia, { capture: true, passive: true });

  // ------------------------------------------------------------------ J / K entre filas
  const dentroDeTabla = (n) => Boolean(n && n.closest && n.closest("#resultados table, .tc-tabla"));
  function moverEntreFilas(paso) {
    const tabla = dentroDeTabla(document.activeElement) ? document.activeElement.closest("table") : null;
    const filas = [...(tabla || contenedor).querySelectorAll("tbody tr[tabindex]")].filter((tr) => tr.offsetParent);
    if (!filas.length) return;
    const i = filas.indexOf(document.activeElement);
    const j = i < 0 ? (paso > 0 ? 0 : filas.length - 1) : Math.max(0, Math.min(filas.length - 1, i + paso));
    filas[j].focus({ preventScroll: true });
    filas[j].scrollIntoView({ block: "nearest", behavior: sinMovimiento() ? "auto" : "smooth" });
  }
  function alternarGestionadaActual() {
    const f = lista && lista.filas.find((x) => x.cedula === lista.actual);
    if (!f) { toast("Primero abre una persona de la lista (J o N)."); return; }
    marcarGestionada(f, !f.hecha);
    toast(f.hecha ? "✓ Gestionada." : "Ya no está marcada como gestionada.");
  }

  // ------------------------------------------------------------------ arrastrar un Excel o CSV
  // Soltar un archivo con cédulas en cualquier parte de la página arma la lista de trabajo.
  // Se lee aquí mismo, en el navegador: el archivo no se sube a ningún lado.
  const capaSoltar = el("div", { class: "capa-soltar", hidden: true, "aria-hidden": "true" },
    el("div", { class: "cs-tarjeta" },
      el("span", { class: "cs-icono", text: "📄" }),
      el("strong", { text: "Suelta el archivo para armar la lista de trabajo" }),
      el("span", { text: "Excel (.xlsx) o CSV con una columna de cédulas · se lee aquí, no se sube a ningún lado" })));
  document.body.append(capaSoltar);
  let arrastres = 0;
  const conArchivos = (ev) => Boolean(ev.dataTransfer && [...(ev.dataTransfer.types || [])].includes("Files"));
  const otraVentana = () => [...document.querySelectorAll("dialog[open]")].some((d) => d !== dialogoLista);
  document.addEventListener("dragenter", (ev) => {
    if (!conArchivos(ev) || otraVentana()) return;
    arrastres++;
    capaSoltar.hidden = false;
    dialogoLista.classList.add("soltando");
  });
  document.addEventListener("dragover", (ev) => {
    if (!conArchivos(ev) || otraVentana()) return;
    ev.preventDefault();
    ev.dataTransfer.dropEffect = "copy";
  });
  const quitarCapa = () => { arrastres = 0; capaSoltar.hidden = true; dialogoLista.classList.remove("soltando"); };
  document.addEventListener("dragleave", () => { arrastres = Math.max(0, arrastres - 1); if (!arrastres) quitarCapa(); });
  document.addEventListener("drop", (ev) => {
    if (!conArchivos(ev) || otraVentana()) return;
    ev.preventDefault();
    quitarCapa();
    usarArchivoCedulas(ev.dataTransfer.files[0]);
  });

  async function usarArchivoCedulas(archivo) {
    if (!archivo) return;
    try {
      const cedulas = await cedulasDeArchivo(archivo);
      if (!cedulas.length) { toast(`No encontré cédulas en «${archivo.name}».`); return; }
      abrirBuscarVarias(cedulas.slice(0, MAXIMO_LISTA).join("\n"));
      toast(`${plural(cedulas.length, "cédula", "cédulas")} de «${archivo.name}»${cedulas.length > MAXIMO_LISTA ? ` (se buscan las primeras ${MAXIMO_LISTA})` : ""}.`);
    } catch (e) {
      toast(e.message || "No se pudo leer el archivo.");
    }
  }

  async function cedulasDeArchivo(archivo) {
    const nombre = archivo.name.toLowerCase();
    if (archivo.size > 15 * 1024 * 1024) throw new Error("El archivo es muy grande (máximo 15 MB).");
    let filas;
    if (/\.xls[xm]$/.test(nombre)) filas = await filasDeXlsx(archivo);
    else if (/\.xls$/.test(nombre)) throw new Error("Ese es un Excel viejo (.xls): ábrelo y guárdalo como .xlsx o .csv.");
    else if (/\.(csv|txt|tsv)$/.test(nombre) || /^text\//.test(archivo.type)) filas = filasDeTexto(await textoDeArchivo(archivo));
    else throw new Error("Usa un Excel (.xlsx) o un CSV con una columna de cédulas.");
    return cedulasDeFilas(filas);
  }

  async function textoDeArchivo(archivo) {
    const bytes = new Uint8Array(await archivo.arrayBuffer());
    try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch (_) { return new TextDecoder("windows-1252").decode(bytes); }
  }

  function filasDeTexto(texto) {
    const lineas = texto.split(/\r?\n/);
    const separador = ["\t", ";", ","].find((s) => lineas.slice(0, 5).some((l) => l.includes(s))) || ",";
    return lineas.map((l) => l.split(separador).map((x) => x.replace(/^"|"$/g, "").trim()));
  }

  // La columna con «Cédula» (o «CC», «Documento»…) en el encabezado; si no hay encabezado, la
  // columna con más valores que parecen una cédula. Así un monto (500000) no se cuela.
  function cedulasDeFilas(filas) {
    for (let i = 0; i < Math.min(8, filas.length); i++) {
      const j = filas[i].findIndex((c) => COLUMNA_CEDULA.test(String(c || "").trim()));
      if (j >= 0) return cedulasDeTexto(filas.slice(i + 1).map((f) => f[j] || "").join("\n"));
    }
    const ancho = Math.max(0, ...filas.map((f) => f.length));
    let mejor = -1, cuantas = 0;
    for (let j = 0; j < ancho; j++) {
      const n = filas.filter((f) => /^\d{6,10}$/.test(String(f[j] || "").replace(/[.\s]/g, ""))).length;
      if (n > cuantas) { mejor = j; cuantas = n; }
    }
    return mejor < 0 ? [] : cedulasDeTexto(filas.map((f) => f[mejor] || "").join("\n"));
  }

  // Un .xlsx es un zip de XML: se abre con lo que trae el navegador (DecompressionStream), sin
  // librerías. Se lee la primera hoja del libro.
  async function filasDeXlsx(archivo) {
    if (typeof DecompressionStream === "undefined") throw new Error("Este navegador no puede abrir Excel: guárdalo como CSV.");
    const buf = new Uint8Array(await archivo.arrayBuffer());
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const invalido = () => new Error(`«${archivo.name}» no parece un Excel (.xlsx) válido.`);
    let fin = -1;
    for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
      if (dv.getUint32(i, true) === 0x06054b50) { fin = i; break; }
    }
    if (fin < 0) throw invalido();
    const entradas = new Map();
    let p = dv.getUint32(fin + 16, true);
    for (let k = 0, total = dv.getUint16(fin + 10, true); k < total && p + 46 <= buf.length; k++) {
      if (dv.getUint32(p, true) !== 0x02014b50) break;
      const largoNombre = dv.getUint16(p + 28, true);
      entradas.set(new TextDecoder().decode(buf.subarray(p + 46, p + 46 + largoNombre)),
        { metodo: dv.getUint16(p + 10, true), comprimido: dv.getUint32(p + 20, true), local: dv.getUint32(p + 42, true) });
      p += 46 + largoNombre + dv.getUint16(p + 30, true) + dv.getUint16(p + 32, true);
    }
    const leer = async (ruta) => {
      const e = entradas.get(ruta);
      if (!e) return null;
      const inicio = e.local + 30 + dv.getUint16(e.local + 26, true) + dv.getUint16(e.local + 28, true);
      const datos = buf.subarray(inicio, inicio + e.comprimido);
      if (e.metodo === 0) return new TextDecoder().decode(datos);
      if (e.metodo !== 8) throw new Error("Ese Excel usa una compresión que no reconozco: guárdalo como CSV.");
      return new Response(new Blob([datos]).stream().pipeThrough(new DecompressionStream("deflate-raw"))).text();
    };
    const xml = (t) => new DOMParser().parseFromString(t, "application/xml");
    // La primera hoja del libro (workbook.xml → sus relaciones); si algo falta, sheet1.xml.
    let ruta = "xl/worksheets/sheet1.xml";
    try {
      const libro = xml(await leer("xl/workbook.xml"));
      const primera = libro.getElementsByTagName("sheet")[0];
      const id = primera && (primera.getAttribute("r:id") || primera.getAttributeNS("http://schemas.openxmlformats.org/officeDocument/2006/relationships", "id"));
      const relaciones = xml(await leer("xl/_rels/workbook.xml.rels"));
      const rel = [...relaciones.getElementsByTagName("Relationship")].find((r) => r.getAttribute("Id") === id);
      if (rel) { const t = rel.getAttribute("Target"); ruta = t.startsWith("/") ? t.slice(1) : "xl/" + t; }
    } catch (_) { /* se queda sheet1 */ }
    const textoHoja = await leer(ruta) || await leer([...entradas.keys()].find((n) => /^xl\/worksheets\/[^/]+\.xml$/.test(n)) || "");
    if (!textoHoja) throw invalido();
    const compartidos = [];
    const textoCompartidos = await leer("xl/sharedStrings.xml");
    if (textoCompartidos) {
      for (const si of xml(textoCompartidos).getElementsByTagName("si")) compartidos.push([...si.getElementsByTagName("t")].map((t) => t.textContent).join(""));
    }
    const filas = [];
    for (const fila of xml(textoHoja).getElementsByTagName("row")) {
      const valores = [];
      for (const c of fila.getElementsByTagName("c")) {
        const letras = ((c.getAttribute("r") || "").match(/^[A-Z]+/) || [""])[0];
        let col = valores.length;
        if (letras) { col = 0; for (const ch of letras) col = col * 26 + ch.charCodeAt(0) - 64; col -= 1; }
        const tipo = c.getAttribute("t");
        const v = c.getElementsByTagName("v")[0];
        let texto = tipo === "s" ? compartidos[Number(v && v.textContent)] || ""
          : tipo === "inlineStr" ? [...c.getElementsByTagName("t")].map((t) => t.textContent).join("") : v ? v.textContent : "";
        // 1.0123456789E9 o 12345678.0: la cifra entera, como se ve en Excel.
        if (/^\d+(\.\d+)?E\+?\d+$/i.test(texto) || /^\d+\.0+$/.test(texto)) texto = String(Math.round(Number(texto)));
        valores[col] = texto;
      }
      filas.push(Array.from(valores, (x) => x || ""));
    }
    return filas;
  }

  // ------------------------------------------------------------------ avisos en la pestaña
  // Mientras cargan las hojas o se busca una lista, el título de la pestaña lleva el avance
  // («(4/7) Cargando · Axio»): se ve desde otra pestaña. Al terminar, si no se está mirando
  // Axio, una notificación del navegador (si se dio el permiso) y «✓» en el título.
  const TITULO_BASE = document.title || "Axio";
  let tituloOcupado = false;
  let tituloCargando = false;
  function tituloAvance(hechas, total, que) {
    tituloOcupado = true;
    document.title = `(${hechas}/${total}) ${que} · ${TITULO_BASE}`;
  }
  function tituloNormal() {
    tituloOcupado = false;
    tituloEnReposo();
  }
  function terminoAlgo(titulo, cuerpo, conError) {
    tituloOcupado = false;
    if (!document.hidden) { tituloEnReposo(); return; }
    document.title = (conError ? "⚠ " : "✓ ") + TITULO_BASE;
    try {
      if ("Notification" in window && Notification.permission === "granted") {
        const icono = document.querySelector('link[rel="icon"]');
        const aviso = new Notification(titulo, { body: cuerpo, tag: "axio", icon: icono ? icono.href : undefined });
        aviso.onclick = () => { window.focus(); aviso.close(); };
      }
    } catch (_) { /* sin notificaciones */ }
  }
  document.addEventListener("visibilitychange", () => { if (!document.hidden && !tituloOcupado) tituloEnReposo(); });

  // En reposo, el título cuenta las promesas mías que vencen hoy o ya vencieron: «(2) Axio».
  // Se ve desde otra pestaña sin entrar.
  function tituloEnReposo() {
    try {
      if (tituloOcupado) return;
      const n = agenda.cargada ? urgentesMias().length : 0;
      document.title = n ? `(${n > 99 ? "99+" : n}) ${TITULO_BASE}` : TITULO_BASE;
    } catch (_) { /* todavía armándose la página */ }
  }
  // Una vez al día, si se dio permiso de notificaciones y Axio no está a la vista: «Hoy
  // vencen 2 promesas». (Al entrar con Axio a la vista, lo dice el aviso de la agenda.)
  const CLAVE_NOTI_PROMESAS = "axio_noti_promesas";
  function avisarPromesasDeHoy() {
    if (!agenda.cargada || !document.hidden || !("Notification" in window) || Notification.permission !== "granted") return;
    try { if (sessionStorage.getItem(CLAVE_NOTI_PROMESAS) === hoyISO()) return; } catch (_) { return; }
    const hoy = urgentesMias().filter((c) => estadoCompromiso(c) === "hoy");
    if (!hoy.length) return;
    try {
      sessionStorage.setItem(CLAVE_NOTI_PROMESAS, hoyISO());
      const icono = document.querySelector('link[rel="icon"]');
      const n = new Notification(hoy.length === 1 ? "Hoy vence una promesa de pago" : `Hoy vencen ${hoy.length} promesas de pago`,
        { body: hoy.slice(0, 3).map((c) => `${nombrePropio(c.nombre) || "CC " + c.cedula}${c.monto ? " · " + pesos(c.monto) : ""}`).join("\n"), tag: "axio-promesas", icon: icono ? icono.href : undefined });
      n.onclick = () => { window.focus(); n.close(); mostrarAgenda(); };
    } catch (_) { /* sin notificaciones */ }
  }

  // «🔔 Avísame cuando termine»: el navegador solo pide el permiso tras un clic.
  const puedeNotificar = () => "Notification" in window && window.isSecureContext && Notification.permission === "default";
  let avisoOfrecido = false;
  const botonAvisame = el("button", { class: "boton-avisame", type: "button", hidden: true,
    onclick: async () => {
      botonAvisame.hidden = true;
      try {
        if (await Notification.requestPermission() === "granted") toast("Listo: te aviso cuando termine, aunque estés en otra ventana.");
      } catch (_) { /* sin notificaciones */ }
    } }, "🔔 Avísame cuando termine");
  document.body.append(botonAvisame);

  function avanceCarga(hechas, total) {
    tituloCargando = true;
    tituloAvance(hechas, total, "Cargando");
    if (!avisoOfrecido && puedeNotificar()) {
      avisoOfrecido = true;
      setTimeout(() => { if (tituloCargando && puedeNotificar()) botonAvisame.hidden = false; }, 2500);
    }
  }
  function finCarga(error) {
    if (!tituloCargando) return;
    tituloCargando = false;
    botonAvisame.hidden = true;
    terminoAlgo(error ? "Axio no pudo cargar todo" : "Axio está listo",
      error ? "Algunas hojas no cargaron. Entra para ver el detalle." : "Ya cargaron las hojas: puedes buscar.", Boolean(error));
  }
  // La versión de navegador cuenta su propio avance (estatico/espera.js y puente.js).
  window.addEventListener("axio-avance", (ev) => { if (ev.detail) avanceCarga(ev.detail.listas, ev.detail.total); });
  window.addEventListener("axio-carga-fin", (ev) => finCarga(ev.detail && ev.detail.error));

  // ------------------------------------------------------------------ enlace directo a una persona
  // «🔗 Enlace» copia la dirección de Axio con #cc=<cédula>. Quien lo abre entra con su propia
  // cuenta y Axio busca esa cédula. Lo que va después de # nunca viaja al servidor (ni queda
  // en sus registros), y se borra de la barra de direcciones apenas se lee.
  const enlacePersona = (cedula) => location.origin + location.pathname + location.search + "#cc=" + cedula;
  function irAEnlace() {
    let cedula = (/^#cc=(\d{5,12})$/.exec(location.hash) || [])[1] || "";
    try {
      // El inicio de sesión del servidor pierde el #: portada.js lo guarda antes de entrar.
      if (!cedula) cedula = sessionStorage.getItem("axio_ir_a") || "";
      sessionStorage.removeItem("axio_ir_a");
    } catch (_) { /* sin almacenamiento */ }
    if (location.hash) history.replaceState(null, "", location.pathname + location.search);
    if (!/^\d{5,12}$/.test(cedula)) return;
    campo.value = cedula;
    buscar();
  }
  window.addEventListener("hashchange", irAEnlace);

  // ------------------------------------------------------------------ eventos
  // El detalle de una fila de resultados se pide al pasar el mouse o al apoyar el dedo.
  const urlDeFila = (tr) => (tr && tr.fila && busqueda ? `/api/detalle/${encodeURIComponent(busqueda.id)}/${tr.fila.i}` : null);
  contenedor.addEventListener("pointerover", (ev) => {
    const url = ev.pointerType === "mouse" && urlDeFila(ev.target.closest && ev.target.closest("tbody tr"));
    if (url) precargarDetalle(url);
  });
  contenedor.addEventListener("pointerdown", (ev) => {
    const url = urlDeFila(ev.target.closest && ev.target.closest("tbody tr"));
    if (url) precargarDetalle(url, true);
  });
  form.addEventListener("submit", (ev) => { ev.preventDefault(); buscar(); });
  let temporizadorFiltro = null;
  filtro.addEventListener("input", () => { clearTimeout(temporizadorFiltro); temporizadorFiltro = setTimeout(pintarResultados, 150); });
  ocultarVacias.addEventListener("change", pintarResultados);
  $("#btn-exportar").addEventListener("click", exportar);
  dialogo.addEventListener("click", (ev) => {
    if (ev.target === dialogo || ev.target.closest("[data-cerrar]")) cerrarDetalle();
  });
  // Esc también vuelve a la fila de donde salió. Se atrapa la tecla antes que el navegador:
  // si no, a veces cierra la ventana por su cuenta, sin la transición.
  dialogo.addEventListener("keydown", (ev) => {
    if (ev.key !== "Escape" || ev.target.closest("dialog") !== dialogo) return;
    ev.preventDefault();
    cerrarDetalle();
  });
  dialogo.addEventListener("cancel", (ev) => { ev.preventDefault(); cerrarDetalle(); });

  pintarRecientes();
  cargarEstado();
  cargarAgenda();
  irAEnlace();
})();
