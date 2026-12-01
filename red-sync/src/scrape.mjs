import { chromium } from "playwright";
import { writeFileSync } from "node:fs";

// El reporte de Datawalt vive dentro de un <iframe src="https://app.powerbi.com/...">
// (Power BI Embedded, cross-origin respecto a dichter-neira.datawalt.app).
// Playwright SÍ puede apuntar adentro de un iframe cross-origin vía
// page.frameLocator() — a diferencia de JS de página normal, no lo
// bloquea CORS. La mayoría de los controles del reporte (filtro, botón
// de drill-down, menú de exportar) tienen selectores DOM reales y
// estables (confirmado inspeccionando el HTML real con devtools, no
// adivinado) — con eso alcanza para no depender de coordenadas de
// pantalla en la parte más frágil del flujo.
//
// Dos cosas siguen siendo coordenadas, a propósito: el ítem "RED" del
// menú lateral y la pestaña "Detalle" son shapes de Power BI (botones de
// bookmark hechos con figuras básicas) sin texto ni atributo que los
// distinga de cualquier otro shape del reporte — no hay selector real
// posible ahí. Son clicks simples y de navegación fija (poco riesgo de
// romperse) así que no vale la pena perseguir una alternativa.
export const VIEWPORT = { width: 1920, height: 889 };

const REPORT_URLS = {
  // NARTD = "Reporte - Embonor Agencia". Calibrado y verificado esta sesión.
  NARTD: "https://dichter-neira.datawalt.app/report/736",
  // ABI: layout de RED>Detalle idéntico a NARTD (mismo botón de drill,
  // mismo mecanismo de export) y columnas del Excel confirmadas EXACTAS
  // contra un archivo real — redColumns.mjs no necesitó ningún ajuste.
  ABI: "https://dichter-neira.datawalt.app/report/750",
  // VSR: mismo mecanismo de export, PERO la tabla "Resumen de RED" carga
  // ya parcialmente expandida en vez de plana (ver el colapso con
  // drill-up-level-btn más abajo, necesario solo para esta categoría en
  // la práctica). Columnas del Excel NO confirmadas todavía contra un
  // archivo real (se alcanzó a exportar pero no se llegó a inspeccionar
  // el resultado en esta sesión) — redColumns.mjs.VSR sigue siendo el
  // mapeo viejo sin verificar.
  VSR: "https://dichter-neira.datawalt.app/report/754",
};

// Únicas coordenadas que quedan — ver el comentario grande de más arriba
// sobre por qué RED/Detalle no tienen selector real posible.
const COORDS = {
  sidebarRed: { x: 136, y: 442 },
  tabDetalle: { x: 449, y: 147 },
  // Flecha "←" que cierra el Panel de Filtros desplegable (shape de Power
  // BI, sin selector real, igual que RED/Detalle). Solo se clickea si el
  // panel está efectivamente abierto — ver cerrarPanelFiltros().
  cerrarPanelFiltros: { x: 643, y: 181 },
};

// De Planta (nivel 0) a Sala: Planta > Oficina > Cadena > Bandera > Sala.
const DRILL_DOWN_STEPS = 4;

export async function scrapeRedExport({
  categoria,
  anio,
  mes,
  semana,
  datawaltUser,
  datawaltPass,
  downloadDir,
  // Multiplica las esperas de carga del reporte (no las de clicks
  // puntuales) — sync.mjs lo sube en cada reintento. Confirmado en una
  // corrida real que ABI falló porque el reporte no había terminado de
  // pintar a los 10s (variabilidad de red del runner de GitHub Actions,
  // no algo fijo) — con esto un reintento simplemente espera más en vez
  // de repetir el mismo timing que ya falló una vez.
  waitMultiplier = 1,
  // Informe puntual (no es el sync semanal): marca el mes entero en el filtro
  // en vez de una sola semana. El archivo sale como red-<CAT>-<año>-mes<mes>.xlsx.
  mesCompleto = false,
}) {
  const reportUrl = REPORT_URLS[categoria];
  if (!reportUrl) throw new Error(`No hay report URL calibrada para categoria=${categoria} todavía`);
  const reportLoadWaitMs = 10000 * waitMultiplier;

  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: VIEWPORT, acceptDownloads: true });
  const page = await context.newPage();

  try {
    await page.goto(`https://dichter-neira.datawalt.app/report/${reportUrl.split("/").pop()}`);
    await page.waitForLoadState("networkidle").catch(() => {});

    // Diagnóstico: si el login de más abajo falla, esto deja evidencia de
    // qué página/estado real encontró el runner (podría ser un bloqueo
    // anti-bot por IP de datacenter, un timing distinto al local, etc.)
    await debugShot(page, downloadDir, "00-post-goto");
    writeFileSync(`${downloadDir}/debug-00-post-goto.html`, await page.content());
    console.log(`URL tras goto: ${page.url()}`);

    await loginDatawalt(page, datawaltUser, datawaltPass);

    // El login puede redirigir directo al reporte (callbackUrl) o al home;
    // forzar la navegación al reporte de nuevo asegura que quedemos ahí.
    await page.goto(reportUrl);
    // El embed de Power BI (canvas/WebGL) tarda en pintar y no hay forma de
    // esperarlo con un selector real ANTES de entrar al iframe. 10s
    // alcanzó en una corrida real pero falló en otra (ABI) — la
    // variabilidad de red del runner hace que un tiempo fijo no sea
    // confiable siempre, por eso escala con waitMultiplier en reintentos.
    await page.waitForTimeout(reportLoadWaitMs);

    await debugShot(page, downloadDir, "01-report-loaded");

    const frame = page.frameLocator("iframe");

    // RED y Detalle: ver comentario grande arriba, son shapes sin selector
    // real posible. Esperas generosas a propósito: cada navegación repinta
    // el canvas entero y en el runner tarda bastante más que en local.
    await page.mouse.click(COORDS.sidebarRed.x, COORDS.sidebarRed.y);
    await page.waitForTimeout(8000 * waitMultiplier);

    // NARTD (no ABI/VSR) abre la página RED con el "Panel de Filtros"
    // desplegado, que tapa toda la franja x≈225-716 — incluida la pestaña
    // Detalle y la zona donde se hacía el hover de la tabla. Confirmado
    // en las capturas de la corrida 34986573947 (2026-09-15): es lo que
    // dejó a NARTD fallando desde el 11/09 con timeout esperando
    // drill-down-level-btn. Cerrarlo antes de seguir deja el layout igual
    // al de ABI/VSR.
    await cerrarPanelFiltros(frame, page, downloadDir, waitMultiplier);

    await page.mouse.click(COORDS.tabDetalle.x, COORDS.tabDetalle.y);
    await page.waitForTimeout(8000 * waitMultiplier);
    await debugShot(page, downloadDir, "02-red-detalle");

    if (mesCompleto) await selectMonth(frame, page, { anio, mes }, downloadDir, waitMultiplier);
    else await selectWeek(frame, page, { anio, mes, semana }, downloadDir, waitMultiplier);

    // El hover que revela los botones de la tabla lo resuelve
    // revelarHeaderTabla() (ver abajo): busca el contenedor del visual por
    // selector y solo cae a coordenadas fijas si eso no alcanza.

    // VSR (a diferencia de NARTD/ABI) carga la tabla "Resumen de RED" YA
    // parcialmente expandida (Planta > Oficina anidados desde el
    // arranque, confirmado en vivo) en vez de plana en el nivel más alto
    // — si se le suman los 4 clicks de "bajar nivel" sobre ese estado, no
    // queda en Sala. Por eso primero se colapsa todo con "Resumir"
    // ([data-testid="drill-up-level-btn"], el ícono ↑) las mismas veces
    // que se va a drillear, para arrancar siempre desde el mismo estado
    // plano sin importar la categoría.
    //
    // OJO: cuando ya está en el nivel más alto (caso NARTD/ABI, que
    // arrancan colapsados) este botón viene con el atributo `disabled`
    // (confirmado en el HTML real) — un `.click()` de Playwright sobre un
    // botón disabled se queda esperando a que se habilite y nunca pasa,
    // cuelga el flujo entero. Por eso se chequea `isEnabled()` antes de
    // cada click y se corta el loop apenas está deshabilitado (ya no hay
    // más para colapsar).
    const drillUpBtn = frame.locator('[data-testid="drill-up-level-btn"]');
    for (let i = 0; i < DRILL_DOWN_STEPS; i++) {
      await revelarHeaderTabla(frame, page);
      const puedeColapsar = await drillUpBtn.isEnabled().catch(() => false);
      if (!puedeColapsar) break;
      await drillUpBtn.click();
      await page.waitForTimeout(1500 * waitMultiplier);
    }
    await debugShot(page, downloadDir, "03b-colapsado");

    // Cada drill-down re-consulta el dataset y repinta la tabla entera —
    // misma lógica que la espera de carga inicial: escala con
    // waitMultiplier porque también es "esperar a que cargue el panel",
    // no un click puntual. Se deja un screenshot por nivel: si el bot
    // termina exportando el nivel equivocado (Planta en vez de Sala),
    // estas capturas dicen exactamente en qué paso se perdió el click.
    const drillDownBtn = frame.locator('[data-testid="drill-down-level-btn"]');
    for (let i = 0; i < DRILL_DOWN_STEPS; i++) {
      await revelarHeaderTabla(frame, page);
      await drillDownBtn.click();
      await page.waitForTimeout(4000 * waitMultiplier);
      await debugShot(page, downloadDir, `04-drill-${i + 1}`);
    }

    const moreOptionsBtn = frame.locator('[data-testid="visual-more-options-btn"]');
    await revelarHeaderTabla(frame, page);
    await moreOptionsBtn.click();
    await page.waitForTimeout(1500);
    await debugShot(page, downloadDir, "05a-menu-abierto");

    await frame.locator('[data-testid="pbimenu-item.Exportar datos"]').click();
    await page.waitForTimeout(2500);
    await debugShot(page, downloadDir, "05-dialogo-exportar");

    const [download] = await Promise.all([
      page.waitForEvent("download"),
      frame.locator('[data-testid="export-btn"]').click(),
    ]);

    const filePath = mesCompleto
      ? `${downloadDir}/red-${categoria}-${anio}-mes${mes}.xlsx`
      : `${downloadDir}/red-${categoria}-${anio}-${semana}.xlsx`;
    await download.saveAs(filePath);
    return filePath;
  } catch (err) {
    // Screenshot de "dónde quedó pintada la página" en el momento exacto
    // del error — sea cual sea el paso que falló, sin tener que agregar un
    // debugShot manual en cada línea.
    await debugShot(page, downloadDir, "99-error");
    throw err;
  } finally {
    await browser.close();
  }
}

// El árbol de filtro Año>Mes>Semana SÍ tiene DOM real dentro del iframe:
// cada fila es un <div class="slicerItemContainer" role="treeitem"
// title="<texto visible>" aria-level="N" aria-expanded="...">, con un
// <div class="expandButton"> (chevron) y <div class="slicerCheckbox">
// adentro. aria-level confirmado en vivo con devtools: 1=año, 2=mes,
// 3=semana (visto en un item title="12" con aria-level="2" y
// aria-setsize="7", consistente con ser un mes). Esto reemplaza todas
// las coordenadas que usaba la versión anterior de este archivo.
//
// El botón "Seleccionar todo" es la única pieza de este árbol sin HTML
// confirmado a mano todavía — se asume el mismo patrón (title="Seleccionar
// todo") por consistencia con el resto de los items. Si falla, revisar
// debug-03a-filtro-mes-expandido.png de esa corrida.
//
// Secuencia (igual que antes, ahora con selectores en vez de píxeles):
//  1. Abrir el dropdown (esto sigue siendo coordenada: el control que lo
//     abre es el mismo tipo de shape sin selector que RED/Detalle).
//  2. Vaciar el árbol: el estado inicial NO es fijo (antes venía con el año
//     a medias, ahora con todo marcado), y "Seleccionar todo" alterna
//     nada→todo / parcial→todo / todo→nada. Por eso se lee el estado y se
//     clickea hasta que quede en "none" (ver checkboxState).
//  3. Expandir el año buscado (chevron) → aparecen sus meses.
//  4. Expandir el mes buscado (chevron) → aparecen sus semanas.
//  5. Marcar el checkbox de la semana buscada.
// Las semanas se agrupan bajo el mes de SU JUEVES, no el del lunes ni el
// del día 1 del mes (ver isoWeekOwnerMonth en isoWeek.mjs) — por eso
// agosto 2026 arranca en la semana 32, no la 31, y la semana 36 queda
// bajo Septiembre aunque su lunes sea 31 de agosto.
const WEEK_FILTER_DROPDOWN = { x: 1843, y: 160 };

// El popup del árbol Año>Mes>Semana tiene altura fija y NO hace scroll
// solo — confirmado con las capturas de debug de un backfill real: mes 8
// y mes 9 tienen la misma cantidad de semanas (4 cada uno), pero mes 9
// queda un renglón más abajo en el árbol (un mes colapsado más arriba,
// 1-8 en vez de 1-7), así que su última semana (39) cae justo debajo del
// borde recortado del popup mientras que la de mes 8 (35, misma posición)
// todavía entraba. El locator de la semana no encuentra NADA en vez de
// fallar el click — típico de una lista virtualizada de Power BI que no
// pinta en el DOM los ítems fuera del área visible — por eso hace falta
// scrollear el popup, no solo el checkbox al que se apunta.
async function scrollWeekIntoView(frame, page, weekItem, downloadDir, waitMultiplier = 1) {
  if (await weekItem.count() > 0 && (await weekItem.isVisible().catch(() => false))) return;

  // Punto dentro del cuerpo scrolleable del popup (debajo del año/meses,
  // no sobre el header "Año > Mes > Semana" ni sobre "Seleccionar todo").
  const scrollPoint = { x: 1750, y: 350 };
  const MAX_INTENTOS = 12;
  for (let intento = 0; intento < MAX_INTENTOS; intento++) {
    if (await weekItem.isVisible({ timeout: 300 }).catch(() => false)) return;
    await page.mouse.move(scrollPoint.x, scrollPoint.y);
    await page.mouse.wheel(0, 120);
    await page.waitForTimeout(200 * waitMultiplier);
  }

  await debugShot(page, downloadDir, "03a2-filtro-semana-scroll-fallido");
  console.warn(`No se pudo scrollear hasta encontrar la semana en el popup tras ${MAX_INTENTOS} intentos.`);
}

// Expande un nodo del árbol del slicer y espera a que aparezca un hijo.
// Desde fines de nov/2026 el primer click en el chevron a veces no abre el
// nodo (el slicer todavía está pintando tras desplegarse), y el click
// siguiente buscaba un hijo que no existía. Se mira aria-expanded y se
// reintenta en vez de asumir que un click alcanza.
async function expandirNodo(page, item, hijo, waitMultiplier = 1) {
  await item.waitFor({ state: "visible", timeout: 20000 });
  for (let i = 0; i < 4; i++) {
    if (await hijo.isVisible().catch(() => false)) return;
    const abierto = await item.getAttribute("aria-expanded").catch(() => null);
    if (abierto !== "true") await item.locator(".expandButton").click();
    const ok = await hijo.waitFor({ state: "visible", timeout: 4000 * waitMultiplier }).then(() => true).catch(() => false);
    if (ok) return;
    await page.waitForTimeout(800 * waitMultiplier);
  }
  await hijo.waitFor({ state: "visible", timeout: 5000 });
}

async function selectWeek(frame, page, { anio, mes, semana }, downloadDir, waitMultiplier = 1) {
  await page.mouse.click(WEEK_FILTER_DROPDOWN.x, WEEK_FILTER_DROPDOWN.y);
  await page.waitForTimeout(1000 * waitMultiplier);

  // Vaciar el árbol mirando el estado real, NO con un número fijo de clicks:
  // el reporte llegó a abrir con todo marcado ("Todas"), y los dos clicks
  // fijos de antes lo vaciaban y lo volvían a llenar, así que el click en
  // la semana buscada terminaba DESMARCÁNDOLA (se exportaba todo menos esa
  // semana y se cargaba mezclado bajo su número).
  const selectAll = frame.locator('.slicerItemContainer[title="Seleccionar todo"] .slicerCheckbox');
  for (let intento = 0; intento < 4; intento++) {
    const estado = await checkboxState(selectAll);
    console.log(`Filtro de semana — "Seleccionar todo": ${estado}`);
    if (estado === "none") break;
    await selectAll.click();
    await page.waitForTimeout(700 * waitMultiplier);
  }

  const yearItem = frame.locator(`.slicerItemContainer[title="${anio}"][aria-level="1"]`);
  const monthItem = frame.locator(`.slicerItemContainer[title="${mes}"][aria-level="2"]`);
  await expandirNodo(page, yearItem, monthItem, waitMultiplier);

  const weekItemProbe = frame.locator(`.slicerItemContainer[aria-level="3"]`).first();
  await expandirNodo(page, monthItem, weekItemProbe, waitMultiplier);
  await debugShot(page, downloadDir, "03a-filtro-mes-expandido");

  const weekItem = frame.locator(`.slicerItemContainer[title="${semana}"][aria-level="3"]`);
  await scrollWeekIntoView(frame, page, weekItem, downloadDir, waitMultiplier);
  await weekItem.locator(".slicerCheckbox").click();
  await page.waitForTimeout(1500 * waitMultiplier);
  await debugShot(page, downloadDir, "03-filtro-semana");
  await verifyOnlyWeekSelected(frame, { mes, semana });

  await page.keyboard.press("Escape");
  await page.waitForTimeout(500 * waitMultiplier);
  await cerrarDropdownSemana(frame, page, downloadDir, waitMultiplier);
}

// Igual que selectWeek, pero deja marcado el mes entero (todas sus semanas).
async function selectMonth(frame, page, { anio, mes }, downloadDir, waitMultiplier = 1) {
  await page.mouse.click(WEEK_FILTER_DROPDOWN.x, WEEK_FILTER_DROPDOWN.y);
  await page.waitForTimeout(1000 * waitMultiplier);

  const selectAll = frame.locator('.slicerItemContainer[title="Seleccionar todo"] .slicerCheckbox');
  for (let intento = 0; intento < 4; intento++) {
    const estado = await checkboxState(selectAll);
    if (estado === "none") break;
    await selectAll.click();
    await page.waitForTimeout(700 * waitMultiplier);
  }

  const yearItem = frame.locator(`.slicerItemContainer[title="${anio}"][aria-level="1"]`);
  const monthItem = frame.locator(`.slicerItemContainer[title="${mes}"][aria-level="2"]`);
  await expandirNodo(page, yearItem, monthItem, waitMultiplier);
  await monthItem.locator(".slicerCheckbox").click();
  await page.waitForTimeout(1500 * waitMultiplier);
  await debugShot(page, downloadDir, "03-filtro-mes");

  const estadoMes = await checkboxState(monthItem.locator(".slicerCheckbox"));
  if (estadoMes !== "all") throw new Error(`El mes ${mes} quedó "${estadoMes}" en el filtro`);
  const otros = frame.locator('.slicerItemContainer[aria-level="2"]');
  for (let i = 0; i < (await otros.count()); i++) {
    const t = await otros.nth(i).getAttribute("title");
    if (t === String(mes)) continue;
    const e = await checkboxState(otros.nth(i).locator(".slicerCheckbox"));
    if (e !== "none") throw new Error(`El mes ${t} está "${e}" y debería estar vacío`);
  }
  console.log(`Filtro de mes verificado: solo el mes ${mes} marcado.`);

  await page.keyboard.press("Escape");
  await page.waitForTimeout(500 * waitMultiplier);
  await cerrarDropdownSemana(frame, page, downloadDir, waitMultiplier);
}

// Estado de un .slicerCheckbox de Power BI: "all" (marcado), "partial"
// (algún hijo marcado) o "none". Se lee de las clases `selected` /
// `partiallySelected` del propio checkbox.
async function checkboxState(checkbox) {
  const cls = (await checkbox.first().getAttribute("class").catch(() => "")) || "";
  if (/\bpartiallySelected\b/.test(cls)) return "partial";
  if (/\bselected\b/.test(cls)) return "all";
  return "none";
}

// Red de seguridad: antes de exportar, la semana pedida tiene que ser la
// ÚNICA marcada. Si no, se aborta — es preferible una corrida en rojo a
// cargar en Supabase números de otras semanas con la etiqueta de ésta.
async function verifyOnlyWeekSelected(frame, { mes, semana }) {
  const problemas = [];
  const semanaEstado = await checkboxState(
    frame.locator(`.slicerItemContainer[title="${semana}"][aria-level="3"] .slicerCheckbox`),
  );
  if (semanaEstado !== "all") problemas.push(`la semana ${semana} quedó "${semanaEstado}"`);

  // Todo lo que esté visible en el árbol, salvo esa semana y su mes, debe
  // estar vacío (otras semanas y otros meses).
  for (const nivel of [2, 3]) {
    const items = frame.locator(`.slicerItemContainer[aria-level="${nivel}"]`);
    const n = await items.count();
    for (let i = 0; i < n; i++) {
      const item = items.nth(i);
      const titulo = await item.getAttribute("title");
      if (nivel === 2 && titulo === String(mes)) continue;
      if (nivel === 3 && titulo === String(semana)) continue;
      const estado = await checkboxState(item.locator(".slicerCheckbox"));
      if (estado !== "none") problemas.push(`${nivel === 2 ? "mes" : "semana"} ${titulo} está "${estado}"`);
    }
  }

  if (problemas.length > 0) {
    throw new Error(`Filtro de semana incorrecto para la semana ${semana}: ${problemas.join("; ")}`);
  }
  console.log(`Filtro de semana verificado: solo la semana ${semana} marcada.`);
}

// El Escape de arriba NO cierra el dropdown del filtro (confirmado en la
// corrida 34991096345 y en las capturas previas: el popup sigue pintado
// hasta el final del flujo). En ABI/VSR daba igual porque el popup queda
// arriba a la derecha, lejos de la tabla; en NARTD la tabla llega hasta
// ahí y el popup le roba los clicks al botón de drill —
// "slicer-dropdown-popup … subtree intercepts pointer events". El popup
// sí tiene clase real, así que se puede verificar si quedó abierto;
// cerrarlo es volver a clickear el mismo control que lo abrió (toggle).
// OJO con cómo se pregunta si está abierto: el reporte tiene VARIOS
// slicers con dropdown (Muestra, Año>Mes>Semana, …), así que
// locator(".slicer-dropdown-popup").isVisible() revienta por modo
// estricto y, envuelto en un .catch(), miente diciendo "no hay popup"
// (pasó en la corrida 34991882365: el popup seguía robando los clicks
// mientras el chequeo lo daba por cerrado). Por eso se cuentan los
// popups VISIBLES con el pseudo-selector :visible, que no es estricto.
async function popupsAbiertos(frame) {
  return frame
    .locator(".slicer-dropdown-popup:visible")
    .count()
    .catch(() => 0);
}

async function cerrarDropdownSemana(frame, page, downloadDir, waitMultiplier) {
  for (let intento = 0; intento < 3; intento++) {
    if ((await popupsAbiertos(frame)) === 0) return;
    await page.mouse.click(WEEK_FILTER_DROPDOWN.x, WEEK_FILTER_DROPDOWN.y);
    await page.waitForTimeout(800 * waitMultiplier);
  }
  await debugShot(page, downloadDir, "03c-dropdown-semana");
  if ((await popupsAbiertos(frame)) > 0) {
    console.warn("El dropdown del filtro de semana sigue abierto — puede tapar la tabla.");
  }
}

// El .vcHeader que contiene los botones de la tabla tiene tamaño CERO
// hasta que el mouse pasa sobre la visualización entera — es un
// hover-reveal atado al contenedor, no al botón (drillDownBtn.hover() no
// lo dispara: el botón todavía no tiene bounding box cuando Playwright
// intenta ubicarlo). Esto antes era UNA coordenada de página fija
// (700,650), calibrada sobre el layout de ABI/VSR; cuando el layout de
// NARTD cambió, ese punto pasó a caer sobre el Panel de Filtros, el
// header no se revelaba nunca y el flujo moría con timeout de 30s en
// drill-down-level-btn.
//
// Ahora va en dos etapas, de lo más robusto a lo más frágil:
//  1. Hover sobre el contenedor del visual "Resumen de RED" ubicado por
//     selector (varios candidatos: el nombre de clase del wrapper de
//     Power BI no está confirmado a mano en este reporte).
//  2. Si eso no revela el header, barrido por coordenadas de página — el
//     punto viejo primero (sigue siendo el correcto para ABI/VSR) y
//     después puntos más a la derecha, donde queda la tabla cuando hay
//     un panel lateral abierto.
// Cada intento se verifica mirando si el botón de drill-down ya es
// visible, así el barrido corta apenas funciona en vez de asumir.
const TABLA_CONTAINER_SELECTORS = [
  'visual-container:has-text("Resumen de RED")',
  '.visualContainer:has-text("Resumen de RED")',
  '.visual-container-component:has-text("Resumen de RED")',
];

const TABLA_HOVER_POINTS = [
  { x: 700, y: 650 }, // layout ABI/VSR (el punto histórico)
  { x: 1200, y: 500 }, // NARTD: tabla corrida a la derecha
  { x: 1200, y: 700 },
  { x: 900, y: 780 },
];

async function headerVisible(frame) {
  return frame
    .locator('[data-testid="drill-down-level-btn"]')
    .isVisible({ timeout: 1000 })
    .catch(() => false);
}

async function revelarHeaderTabla(frame, page) {
  for (const sel of TABLA_CONTAINER_SELECTORS) {
    const cont = frame.locator(sel).first();
    const ok = await cont
      .hover({ timeout: 2000 })
      .then(() => true)
      .catch(() => false);
    if (!ok) continue;
    await page.waitForTimeout(300);
    if (await headerVisible(frame)) return;
  }

  for (const p of TABLA_HOVER_POINTS) {
    await page.mouse.move(p.x, p.y);
    await page.waitForTimeout(300);
    if (await headerVisible(frame)) return;
  }

  // Sin header no hay drill ni export: el click siguiente va a fallar
  // igual, pero con un timeout genérico. Este log deja dicha la causa
  // real en el output de la Action.
  console.warn("No se pudo revelar el header de la tabla — ni por selector ni por coordenadas.");
}

// El Panel de Filtros es un panel desplegable del propio reporte (shapes
// de Power BI). No hay selector para la flecha que lo cierra, pero SÍ
// para saber si está abierto: su título "Panel de Filtros" es texto real
// dentro del iframe. La coordenada solo se clickea cuando ese título está
// visible, así en los reportes que abren sin panel (ABI/VSR) esto no toca
// nada.
async function cerrarPanelFiltros(frame, page, downloadDir, waitMultiplier) {
  const titulo = frame.getByText("Panel de Filtros", { exact: true }).first();
  const abierto = await titulo.isVisible({ timeout: 3000 }).catch(() => false);
  if (!abierto) return;

  console.log("Panel de Filtros abierto — cerrándolo antes de seguir.");
  await page.mouse.click(COORDS.cerrarPanelFiltros.x, COORDS.cerrarPanelFiltros.y);
  await page.waitForTimeout(2000 * waitMultiplier);
  await debugShot(page, downloadDir, "02a-panel-filtros-cerrado");

  const sigueAbierto = await titulo.isVisible({ timeout: 2000 }).catch(() => false);
  if (sigueAbierto) console.warn("El Panel de Filtros sigue abierto tras el click de cierre.");
}

async function debugShot(page, dir, name) {
  try {
    await page.screenshot({ path: `${dir}/debug-${name}.png` });
  } catch {
    // no bloquear el flujo por un screenshot fallido
  }
}

// Login de Datawalt. Hasta el 27/11/2026 eran DOS pasos: pantalla de
// bienvenida con un botón "Iniciar sesión" que llevaba al Hosted UI de
// Cognito (placeholders "Ingrese el nombre de usuario"/"Ingrese la
// contraseña"). Desde el 27/11 la página es "Bienvenido a Dichter Neira" con
// Email + Contraseña en la misma pantalla, y el botón "Iniciar sesión" queda
// deshabilitado hasta llenar ambos — por eso el click viejo moría por
// timeout ("element is not enabled"). Se soportan las dos formas por si
// vuelven atrás.
async function loginDatawalt(page, user, pass) {
  const email = page.locator('input[type="email"], input[autocomplete="username"]').first();
  const nuevo = await email.waitFor({ state: "visible", timeout: 15000 }).then(() => true).catch(() => false);
  if (nuevo) {
    await email.fill(user);
    await page.locator('input[type="password"]').first().fill(pass);
    await page.locator('button[type="submit"]:not([disabled])').click({ timeout: 15000 });
    const salio = await page.waitForURL((u) => !/login/i.test(u.hostname + u.pathname), { timeout: 30000 }).then(() => true).catch(() => false);
    if (!salio) {
      const avisos = await page.locator('[role="alert"], .mantine-Notification-root, .mantine-InputWrapper-error, .mantine-Alert-root').allInnerTexts().catch(() => []);
      throw new Error(`Login Datawalt rechazado (sigue en ${page.url()}). Aviso de la página: ${avisos.join(" | ") || "(ninguno)"}`);
    }
    await page.waitForLoadState("networkidle").catch(() => {});
    return;
  }
  await page.getByText("Iniciar sesión", { exact: true }).click();
  await page.waitForURL(/amazoncognito\.com/, { timeout: 15000 });
  await page.getByPlaceholder("Ingrese el nombre de usuario").fill(user);
  await page.getByPlaceholder("Ingrese la contraseña").fill(pass);
  await page.locator('button[type="submit"]').click();
  await page.waitForLoadState("networkidle");
}
