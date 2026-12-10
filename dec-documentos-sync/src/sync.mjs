import { mkdirSync } from "node:fs";
import { createClient } from "@supabase/supabase-js";
import { scrapeDecReporte } from "./scrape.mjs";
import { uploadDecReporte } from "./upload.mjs";
import { enviarAvisoClave, yaAvisadoHoy, MARCA_AVISO } from "./correo.mjs";

async function main() {
  const decUser = requireEnv("DEC_IDD_USER");
  const decPass = requireEnv("DEC_IDD_PASS");
  const supabaseUrl = process.env.SUPABASE_URL || "https://lbwwnrsbgaxjulpfbwdz.supabase.co";
  const supabaseServiceKey = requireEnv("SUPABASE_SERVICE_ROLE_KEY");
  const supabase = createClient(supabaseUrl, supabaseServiceKey);

  const downloadDir = process.env.DOWNLOAD_DIR || "./downloads";
  mkdirSync(downloadDir, { recursive: true });

  console.log("Sincronizando Documentos Pendientes de Firma (DEC)…");
  const startedAt = new Date().toISOString();
  // Compartido entre intentos: scrape.mjs anota acá el aviso de clave.
  const estado = {};

  try {
    // El login por Identidad Digital (Acepta) es la parte más frágil del
    // flujo (reCAPTCHA, timing) — reintenta con esperas crecientes, mismo
    // patrón que red-sync.
    const MAX_INTENTOS = 3;
    let xlsxPath;
    let ultimoError;
    for (let intento = 1; intento <= MAX_INTENTOS; intento++) {
      try {
        if (intento > 1) console.log(`Reintento ${intento}/${MAX_INTENTOS}…`);
        xlsxPath = await scrapeDecReporte({
          decUser,
          decPass,
          downloadDir,
          waitMultiplier: intento,
          estado,
        });
        ultimoError = null;
        break;
      } catch (err) {
        ultimoError = err;
        // Con la clave vencida reintentar no sirve.
        if (estado.avisoClave?.vencida) {
          console.error(`Intento ${intento} falló: ${err instanceof Error ? err.message : err}`);
          break;
        }
        console.error(`Intento ${intento} falló: ${err instanceof Error ? err.message : err}`);
      }
    }
    if (ultimoError) throw ultimoError;
    console.log(`Reporte descargado y descomprimido: ${xlsxPath}`);

    const result = await uploadDecReporte({ xlsxPath, supabaseUrl, supabaseServiceKey });
    console.log(`Listo: ${result.cargadas}/${result.total} filas cargadas (${result.descartadas} descartadas).`);

    const notaAviso = await avisarClave(supabase, estado);
    await logRun(supabase, { startedAt, status: "success", filasCargadas: result.cargadas, errorMessage: notaAviso });
  } catch (err) {
    const notaAviso = await avisarClave(supabase, estado);
    // Se registra el error en Supabase ANTES de relanzarlo — mismo criterio
    // que los demás bots (el step de GitHub Actions también queda rojo).
    await logRun(supabase, {
      startedAt,
      status: "error",
      errorMessage: [notaAviso, String(err instanceof Error ? err.message : err)].filter(Boolean).join(" | ").slice(0, 2000),
    });
    throw err;
  }
}

// Devuelve la nota que queda en bot_runs (sirve también de marca para no
// repetir el correo el mismo día), o null si no hubo aviso.
async function avisarClave(supabase, estado) {
  const aviso = estado.avisoClave;
  if (!aviso) return null;
  const resumen = aviso.vencida ? "clave vencida" : `vence en ${aviso.dias ?? "?"} días`;
  if (await yaAvisadoHoy(supabase)) {
    console.log("Aviso de clave ya enviado hoy, no se repite el correo.");
    return `${MARCA_AVISO} ${resumen} (correo ya enviado hoy)`;
  }
  try {
    await enviarAvisoClave(aviso);
    return `${MARCA_AVISO} ${resumen} (correo enviado)`;
  } catch (e) {
    console.error("No se pudo enviar el correo de aviso de clave:", e instanceof Error ? e.message : e);
    return `${MARCA_AVISO} ${resumen} (falló el correo)`;
  }
}

async function logRun(supabase, { startedAt, status, errorMessage, filasCargadas }) {
  const { error } = await supabase.from("bot_runs").insert({
    bot: "dec-documentos-sync",
    status,
    error_message: errorMessage ?? null,
    filas_cargadas: filasCargadas ?? null,
    started_at: startedAt,
  });
  if (error) console.error("No se pudo registrar la corrida en bot_runs:", error.message);
}

function requireEnv(name) {
  const v = process.env[name];
  if (!v) throw new Error(`Falta la variable de entorno ${name}`);
  return v;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
