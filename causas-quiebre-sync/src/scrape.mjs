import { chromium } from "playwright";
import { writeFileSync } from "node:fs";

// Mismo portal y mismo reporte que red-sync (Datawalt > "Reporte - Embonor
// Agencia", report/736, un iframe de Power BI cross-origin). Acá se va a la
// página "Causas del quiebre" del menú lateral, se filtra por semana igual
// que en Red y se exporta la tabla Sala > SKU ("Última Causa Quiebre"), que
// ya viene con la jerarquía abierta hasta SKU: el export trae una fila
// "Total" por sala y una fila por SKU.
export const VIEWPORT = { width: 1920, height: 889 };

const REPORT_URL = "https://dichter-neira.datawalt.app/report/736";

// Coordenadas de último recurso — solo se usan si el selector real no
// aparece (ver abrirFiltroSemana). Calibradas a ojo sobre una captura del
// reporte, NO verificadas en el runner: revisar las capturas de debug.
const FALLBACK_WEEK_DROPDOWN = { x: 1750, y: 215 };

/**
 * La semana en curso todavía no figura en el filtro de Datawalt. No es una
 * falla: el portal la agrega recién cuando carga las primeras visitas, entre
 * el lunes y el martes (la 50 y la 51/2026 aparecieron el martes).
 */
export class SemanaNoPublicadaError extends Error {
  constructor(semana, detalle) {
    super(`Semana ${semana} aún no publicada en Datawalt (${detalle})`);
    this.name = "SemanaNoPublicadaError";
  }
}

export async function scrapeCausasQuiebre({
  anio,
  mes,
  semana,
  datawaltUser,
  datawaltPass,
  downloadDir,
  esSemanaActual = false,
  waitMultiplier = 1,
}) {
  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: VIEWPORT, acceptDownloads: true });
  const page = await context.newPage();

  try {
    await page.goto(REPORT_URL);
    await page.waitForLoadState("networkidle").catch(() => {});
    console.log(`URL tras goto: ${page.url()}`);

    await loginDatawalt(page, datawaltUser, datawaltPass);

    await page.goto(REPORT_URL);
    await page.waitForTimeout(10000 * waitMultiplier);
    await debugShot(page, downloadDir, "01-report-loaded");

    const frame = page.frameLocator("iframe");

    // Ítem "Causas del quiebre" del menú lateral del reporte.
    const menu = frame.getByText("Causas del quiebre", { exact: true }).first();
    await menu.waitFor({ state: "visible", timeout: 20000 });
    await menu.click();
    await page.waitForTimeout(8000 * waitMultiplier);
    await debugShot(page, downloadDir, "02-causas-quiebre");

    await selectWeek(frame, page, { anio, mes, semana, esSemanaActual }, downloadDir, waitMultiplier);

    const tabla = await ubicarTabla(frame);
    await bajarHastaTabla(tabla, page, downloadDir);
    // Los botones de la tabla (incluido "…") aparecen recién cuando el mouse
    // pasa por encima del visual (ver red-sync: revelarHeaderTabla).
    await tabla.hover();
    await page.waitForTimeout(800);
    await debugShot(page, downloadDir, "04-tabla");

    // La tabla llega colapsada a nivel Sala (⊞ en cada fila). El botón ↓
    // (drill-down-level-btn) NO sirve: baja de nivel y reemplaza la sala por
    // el SKU (corrida 37837679385: el export traía Sku-Item sin Sala). Hace
    // falta "Expandir todo un nivel" (⇊), que abre los SKU dentro de cada sala.
    const expandir = await ubicarBotonExpandir(frame);
    await expandir.click();
    await page.waitForTimeout(5000 * waitMultiplier);
    await debugShot(page, downloadDir, "04b-tabla-expandida");
    await tabla.hover();
    await page.waitForTimeout(800);

    await frame.locator('[data-testid="visual-more-options-btn"]:visible').first().click();
    await page.waitForTimeout(1500);
    await debugShot(page, downloadDir, "05a-menu-abierto");

    await frame.locator('[data-testid="pbimenu-item.Exportar datos"]').click();
    await page.waitForTimeout(2500);
    await debugShot(page, downloadDir, "05-dialogo-exportar");

    const [download] = await Promise.all([
      page.waitForEvent("download"),
      frame.locator('[data-testid="export-btn"]').click(),
    ]);

    const filePath = `${downloadDir}/causas-quiebre-${anio}-${semana}.xlsx`;
    await download.saveAs(filePath);
    return filePath;
  } catch (err) {
    if (err instanceof SemanaNoPublicadaError) {
      await debugShot(page, downloadDir, "03d-semana-no-publicada");
      throw err;
    }
    await debugShot(page, downloadDir, "99-error");
    try {
      writeFileSync(`${downloadDir}/debug-99-error.html`, await page.content());
      writeFileSync(`${downloadDir}/debug-99-error-iframe.html`, await page.frameLocator("iframe").locator("html").evaluate((e) => e.outerHTML));
    } catch {
      // sin HTML de diagnóstico, no pasa nada
    }
    throw err;
  } finally {
    await browser.close();
  }
}

// La página "Causas del quiebre" es más alta que la pantalla y se desplaza
// por dentro del iframe de Power BI: scrollIntoView de Playwright no llega
// (el hover vencía a los 30 s con la tabla fuera de pantalla — corrida
// 37834694993), así que se baja con la rueda hasta que la tabla asome.
async function bajarHastaTabla(tabla, page, downloadDir) {
  const centro = { x: VIEWPORT.width / 2, y: VIEWPORT.height / 2 };
  for (let intento = 0; intento < 20; intento++) {
    const box = await tabla.boundingBox().catch(() => null);
    console.log(`Tabla: y=${box?.y} alto=${box?.height}`);
    if (box && box.height > 0 && box.y > 140 && box.y < VIEWPORT.height - 120) return;
    await page.mouse.move(centro.x, centro.y);
    await page.mouse.wheel(0, 400);
    await page.waitForTimeout(500);
  }
  await debugShot(page, downloadDir, "03d-tabla-no-visible");
  console.warn("No se logró dejar la tabla a la vista tras bajar el reporte.");
}

// El <visual-container> de Power BI mide 0 de alto (corrida 37837032220:
// y=104 alto=0), así que no sirve para hacer scroll ni hover. En cambio el
// encabezado de columna sí es un elemento real con tamaño: "Última Causa
// Quiebre" solo existe en esta tabla (el slicer se llama "Causa quiebre").
async function ubicarBotonExpandir(frame) {
  const candidatos = frame.locator('[data-testid*="level"]:visible, [data-testid*="expand"]:visible, [data-testid*="drill"]:visible');
  const n = await candidatos.count();
  const info = [];
  for (let i = 0; i < n; i++) {
    const b = candidatos.nth(i);
    info.push({
      i,
      testid: await b.getAttribute("data-testid"),
      label: (await b.getAttribute("aria-label")) || (await b.getAttribute("title")) || "",
    });
  }
  console.log(`Botones de jerarquía visibles: ${JSON.stringify(info)}`);
  // Por nombre: el testid o la etiqueta dicen "expand".
  const porNombre = info.find((b) => /expand/i.test(`${b.testid} ${b.label}`));
  if (porNombre) return candidatos.nth(porNombre.i);
  // Por posición: en la cabecera el orden es ↑ ↓ ⇊ — el que sigue a drill-down.
  const abajo = info.findIndex((b) => b.testid === "drill-down-level-btn");
  if (abajo >= 0 && info[abajo + 1]) return candidatos.nth(abajo + 1);
  throw new Error(`No se encontró el botón "Expandir todo un nivel". Botones: ${JSON.stringify(info)}`);
}

async function ubicarTabla(frame) {
  const encabezado = frame.getByText("Última Causa Quiebre").first();
  await encabezado.waitFor({ state: "attached", timeout: 15000 });
  return encabezado;
}

// Slicer "Año > Mes > Semana": mismo árbol que en Red (cada fila es un
// .slicerItemContainer con aria-level 1=año, 2=mes, 3=semana). Las semanas
// se agrupan bajo el mes de su JUEVES (ver isoWeekOwnerMonth).
async function abrirFiltroSemana(frame, page) {
  const candidatos = [
    frame.locator('visual-container:has-text("Año > Mes > Semana") .slicer-dropdown-menu').first(),
    frame.locator('.slicer-dropdown-menu:has-text("(Año)")').first(),
  ];
  for (const c of candidatos) {
    if (await c.isVisible({ timeout: 3000 }).catch(() => false)) {
      await c.click();
      return;
    }
  }
  console.warn("No apareció el dropdown de semana por selector — usando coordenadas de respaldo.");
  await page.mouse.click(FALLBACK_WEEK_DROPDOWN.x, FALLBACK_WEEK_DROPDOWN.y);
}

async function selectWeek(frame, page, { anio, mes, semana, esSemanaActual }, downloadDir, waitMultiplier = 1) {
  await abrirFiltroSemana(frame, page);
  await page.waitForTimeout(1000 * waitMultiplier);
  await debugShot(page, downloadDir, "03-filtro-abierto");

  // Vaciar el árbol mirando el estado real (ver red-sync): "Seleccionar
  // todo" alterna nada→todo / parcial→todo / todo→nada.
  const selectAll = frame.locator('.slicerItemContainer[title="Seleccionar todo"] .slicerCheckbox');
  for (let intento = 0; intento < 4; intento++) {
    const estado = await checkboxState(selectAll);
    console.log(`Filtro de semana — "Seleccionar todo": ${estado}`);
    if (estado === "none") break;
    await selectAll.click();
    await page.waitForTimeout(700 * waitMultiplier);
  }

  const yearItem = frame.locator(`.slicerItemContainer[title="${anio}"][aria-level="1"]`);
  const faltante = { page, semana, esSemanaActual, waitMultiplier };
  await buscarEnFiltro(yearItem, frame.locator('.slicerItemContainer[aria-level="1"]'), anio, `el año ${anio}`, faltante);
  const yearId = await yearItem.getAttribute("data-row-id");
  await expandirSiHaceFalta(yearItem, page, waitMultiplier);

  const monthItem = frame.locator(`.slicerItemContainer[title="${mes}"][aria-level="2"]`);
  // El árbol es virtualizado: con 11+ meses, el último no está en el DOM
  // hasta scrollear (desde noviembre 2026 el bot no encontraba el mes 11).
  await buscarEnFiltro(monthItem, hijosDe(frame, yearId, 2), mes, `el mes ${mes}`, faltante);
  const monthId = await monthItem.getAttribute("data-row-id");
  await expandirSiHaceFalta(monthItem, page, waitMultiplier);
  await debugShot(page, downloadDir, "03a-filtro-mes-expandido");

  const weekItem = frame.locator(`.slicerItemContainer[title="${semana}"][aria-level="3"]`);
  await buscarEnFiltro(weekItem, hijosDe(frame, monthId, 3), semana, `la semana ${semana}`, faltante);
  await weekItem.locator(".slicerCheckbox").click();
  await page.waitForTimeout(1500 * waitMultiplier);
  await debugShot(page, downloadDir, "03b-filtro-semana");
  await verifyOnlyWeekSelected(frame, { mes, semana });

  await page.keyboard.press("Escape");
  await page.waitForTimeout(500 * waitMultiplier);
  await cerrarDropdownSemana(frame, page, waitMultiplier);
  await page.waitForTimeout(3000 * waitMultiplier);
  await debugShot(page, downloadDir, "03c-filtro-cerrado");
}

// Solo clickea el chevron si el ítem está colapsado: este reporte puede
// abrir con el año/mes ya expandidos, y un click de más los cerraría.
async function expandirSiHaceFalta(item, page, waitMultiplier) {
  const expandido = await item.getAttribute("aria-expanded").catch(() => null);
  if (expandido === "true") return;
  await item.locator(".expandButton").click();
  await page.waitForTimeout(500 * waitMultiplier);
}

// Cada fila trae en data-row-id su ruta en el árbol ("0:4,1:12,2:1" = año,
// mes, semana), así que los hijos comparten el prefijo del padre.
function hijosDe(frame, padreId, nivel) {
  return frame.locator(`.slicerItemContainer[aria-level="${nivel}"][data-row-id^="${padreId},"]`);
}

/**
 * Scrollea el popup hasta que aparezca `item`. Si no aparece, distingue dos
 * casos: si se vieron TODOS sus hermanos (aria-posinset completa
 * aria-setsize) y todos son anteriores al buscado, la semana en curso no está
 * publicada; si la lista quedó incompleta o la semana ya pasó, es una falla
 * de verdad (así se vio en noviembre, cuando el bot no llegaba al mes 11).
 */
export async function buscarEnFiltro(item, hermanos, valor, nombre, { page, semana, esSemanaActual, waitMultiplier = 1 }) {
  const scrollPoint = { x: 1750, y: 400 };
  const vistos = new Map(); // aria-posinset -> título
  let total = 0;
  for (let intento = 0; intento < 12; intento++) {
    if (await item.isVisible().catch(() => false)) return;
    const filas = await hermanos.evaluateAll((els) =>
      els.map((e) => [e.getAttribute("aria-posinset"), e.getAttribute("title"), e.getAttribute("aria-setsize")]),
    );
    for (const [pos, titulo, n] of filas) {
      if (!pos) continue;
      vistos.set(pos, titulo);
      total = Number(n);
    }
    await page.mouse.move(scrollPoint.x, scrollPoint.y);
    await page.mouse.wheel(0, 120);
    await page.waitForTimeout(200 * waitMultiplier);
  }
  if (await item.isVisible().catch(() => false)) return;

  const numeros = [...vistos.values()].map(Number).filter(Number.isFinite);
  const detalle = `no está ${nombre}; el filtro muestra: ${numeros.join(", ") || "nada"}`;
  const completo = total > 0 && vistos.size === total;
  if (esSemanaActual && completo && numeros.length > 0 && numeros.every((x) => x < valor)) {
    throw new SemanaNoPublicadaError(semana, detalle);
  }
  throw new Error(`Filtro de semana: ${detalle} (${vistos.size} de ${total} opciones leídas).`);
}

async function checkboxState(checkbox) {
  const cls = (await checkbox.first().getAttribute("class").catch(() => "")) || "";
  if (/\bpartiallySelected\b/.test(cls)) return "partial";
  if (/\bselected\b/.test(cls)) return "all";
  return "none";
}

// Red de seguridad: antes de exportar, la semana pedida tiene que ser la
// ÚNICA marcada. Es preferible una corrida en rojo a cargar números de
// otras semanas con la etiqueta de ésta.
async function verifyOnlyWeekSelected(frame, { mes, semana }) {
  const problemas = [];
  const semanaEstado = await checkboxState(
    frame.locator(`.slicerItemContainer[title="${semana}"][aria-level="3"] .slicerCheckbox`),
  );
  if (semanaEstado !== "all") problemas.push(`la semana ${semana} quedó "${semanaEstado}"`);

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

// Hay varios slicers con dropdown en el reporte: se cuentan los popups
// VISIBLES (el estricto de Playwright revienta con más de uno).
async function popupsAbiertos(frame) {
  return frame.locator(".slicer-dropdown-popup:visible").count().catch(() => 0);
}

async function cerrarDropdownSemana(frame, page, waitMultiplier) {
  for (let intento = 0; intento < 3; intento++) {
    if ((await popupsAbiertos(frame)) === 0) return;
    await abrirFiltroSemana(frame, page); // toggle: el mismo control que lo abrió
    await page.waitForTimeout(800 * waitMultiplier);
  }
  if ((await popupsAbiertos(frame)) > 0) {
    console.warn("El dropdown del filtro de semana sigue abierto — puede tapar la tabla.");
  }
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
