// Aviso por correo cuando DEC (Identidad Digital) avisa que la clave del bot
// está por vencer o ya venció. Mismo SMTP de Gmail que informes-sync
// (secreto GMAIL_APP_PASSWORD). Destinatario: AVISO_CLAVE_PARA (workflow).
import nodemailer from "nodemailer";

const REMITENTE = "supervisionecrapp@gmail.com";
const BOT = "dec-documentos-sync";
export const MARCA_AVISO = "Aviso clave DEC:";

// Una vez por día (hora de Chile): el bot corre dos veces al día y el aviso
// dura varios días. La marca queda en bot_runs.error_message.
export async function yaAvisadoHoy(supabase) {
  const hoyChile = new Date(Date.now() - 4 * 3600 * 1000).toISOString().slice(0, 10);
  const desde = new Date(`${hoyChile}T04:00:00Z`).toISOString();
  const { data, error } = await supabase
    .from("bot_runs")
    .select("id")
    .eq("bot", BOT)
    .gte("started_at", desde)
    .ilike("error_message", `%${MARCA_AVISO}%correo enviado%`)
    .limit(1);
  if (error) {
    console.error("No se pudo revisar si ya se avisó hoy:", error.message);
    return false;
  }
  return (data?.length ?? 0) > 0;
}

export async function enviarAvisoClave(aviso) {
  const para = process.env.AVISO_CLAVE_PARA;
  const pass = (process.env.GMAIL_APP_PASSWORD || "").replace(/\s+/g, "");
  if (!para || !pass) throw new Error("Falta AVISO_CLAVE_PARA o GMAIL_APP_PASSWORD");

  const asunto = aviso.vencida
    ? "DEC: la clave del bot de documentos VENCIÓ — el bot está detenido"
    : `DEC: la clave del bot de documentos vence en ${aviso.dias ?? "pocos"} día${aviso.dias === 1 ? "" : "s"}`;

  const estadoBot = aviso.vencida
    ? "<p><b>El bot no puede entrar</b> hasta que se cambie la clave y se actualice el secreto.</p>"
    : "<p>Por ahora el bot sigue funcionando (pasa el aviso con «Continuar»), pero dejará de entrar cuando la clave venza.</p>";

  const html = `
    <p>Al entrar a DEC por Identidad Digital apareció este aviso:</p>
    <blockquote style="border-left:3px solid #0066b3;padding-left:10px;color:#444">${escapar(aviso.texto).slice(0, 500)}</blockquote>
    ${estadoBot}
    <p><b>Para cambiarla:</b></p>
    <ol>
      <li>Entra a <a href="https://5.dec.cl/portal">5.dec.cl/portal</a> → <i>Identidad Digital</i> → Chile → RUT de la cuenta del bot → clave actual.</li>
      <li>En el aviso pulsa <b>Reestablecer contraseña</b> y define la nueva.</li>
      <li>Actualiza el secreto <code>DEC_IDD_PASS</code> del repo
        <a href="https://github.com/supervisionecrapp-tech/app-supervision-bots/settings/secrets/actions">app-supervision-bots</a>
        (o pídeselo a Claude) y vuelve a correr <i>DEC Documentos Sync 1.1</i>.</li>
    </ol>
    <p style="color:#888;font-size:12px">Correo automático del bot ${BOT}. Se envía como máximo una vez al día mientras dure el aviso.</p>`;

  const transporte = nodemailer.createTransport({
    host: "smtp.gmail.com",
    port: 465,
    secure: true,
    auth: { user: REMITENTE, pass },
  });
  const info = await transporte.sendMail({
    from: `"Bots Supervisión ECR" <${REMITENTE}>`,
    to: para,
    subject: asunto,
    html,
  });
  console.log(`Aviso de clave enviado: ${info.messageId}`);
}

function escapar(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
}
