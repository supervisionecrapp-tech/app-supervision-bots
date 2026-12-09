// Descarga las marcas de GeoVictoria de uno o más días (FECHAS=yyyyMMdd,yyyyMMdd)
// a marcas-<fecha>.json, para armar el informe "MARCAS" (quién marcó ese día,
// con turno, entrada, salida). Uso manual vía workflow marcas-dia.yml.
//
// Las marcas salen de Punch/ListByUsersDates y no de AttendanceBook: el libro
// no trae el día de quien marcó sin turno planificado ("No Planificado"), y en
// un feriado son la mayoría. AttendanceBook se usa sólo para el turno, el
// permiso y las horas trabajadas de los que sí tenían turno.
import { writeFileSync } from "node:fs";
import { gvLogin, gvActiveUsers, gvUserList, gvAttendanceBookAll, normalizeRut } from "./gv.mjs";

const GV_BASE = "https://customerapi.geovictoria.com/api/v1";
const LOTE = 190; // límite GV: 200 usuarios por llamada

const key = process.env.GEOVICTORIA_KEY;
const secret = process.env.GEOVICTORIA_SECRET;
if (!key || !secret) throw new Error("Faltan GEOVICTORIA_KEY / GEOVICTORIA_SECRET");
const fechas = (process.env.FECHAS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
if (!fechas.length || fechas.some((f) => !/^\d{8}$/.test(f))) throw new Error("FECHAS debe ser yyyyMMdd[,yyyyMMdd]");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function marcasDelDia(token, ruts, fecha) {
  const todas = [];
  for (let i = 0; i < ruts.length; i += LOTE) {
    if (i > 0) await sleep(400);
    const res = await fetch(`${GV_BASE}/Punch/ListByUsersDates`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        UserIds: ruts.slice(i, i + LOTE).join(","),
        StartDate: `${fecha}000000`,
        EndDate: `${fecha}235959`,
      }),
    });
    if (!res.ok) throw new Error(`GV Punch/ListByUsersDates falló: ${res.status} — ${await res.text()}`);
    todas.push(...(await res.json()));
  }
  // "-hla" en Origin = marca eliminada; no cuenta.
  return todas.filter((p) => !String(p.Origin ?? "").includes("-hla"));
}

const token = await gvLogin(key, secret);
const activos = await gvActiveUsers(token);
let lista = [];
try { lista = await gvUserList(token); } catch (e) { console.warn(String(e)); }
const porRut = new Map();
for (const u of [...lista, ...activos]) {
  if (!u.Identifier) continue;
  const rut = normalizeRut(u.Identifier);
  porRut.set(rut, { ...(porRut.get(rut) ?? {}), ...u });
}
console.log(`usuarios: ${porRut.size} (activos ${activos.length}, lista ${lista.length})`);

for (const fecha of fechas) {
  const marcas = await marcasDelDia(token, [...porRut.keys()], fecha);
  const marcasPorRut = new Map();
  for (const p of marcas) {
    const rut = normalizeRut(p.UserIdentifier ?? "");
    if (!marcasPorRut.has(rut)) marcasPorRut.set(rut, []);
    marcasPorRut.get(rut).push({ Type: p.Type, Date: p.Date, GroupDescription: p.GroupDescription });
  }
  const conMarca = [...marcasPorRut.keys()];
  const libro = await gvAttendanceBookAll(token, conMarca, { desde: fecha, hasta: fecha });
  const libroPorRut = new Map(libro.map((u) => [normalizeRut(u.Identifier ?? ""), u]));

  const salida = conMarca.map((rut) => {
    const extra = porRut.get(rut) ?? {};
    const lb = libroPorRut.get(rut) ?? {};
    const dia = (lb.PlannedInterval ?? [])[0] ?? null;
    return {
      Identifier: extra.Identifier ?? rut,
      Name: lb.Name ?? extra.Name,
      LastName: lb.LastName ?? extra.LastName,
      GroupDescription: lb.GroupDescription ?? extra.GroupDescription,
      PositionDescription: lb.PositionDescription ?? extra.PositionDescription,
      Enabled: extra.Enabled,
      Punches: marcasPorRut.get(rut).sort((a, b) => a.Date.localeCompare(b.Date)),
      Shifts: (dia?.Shifts ?? []).map((s) => ({ ShiftDisplay: s.ShiftDisplay, Type: s.Type, Begins: s.Begins, Ends: s.Ends })),
      TimeOffs: (dia?.TimeOffs ?? []).map((t) => t.TimeOffTypeDescription),
      WorkedHours: dia?.WorkedHours ?? null,
      Holiday: dia?.Holiday ?? null,
      DiaEnLibro: Boolean(dia),
    };
  });
  writeFileSync(`marcas-${fecha}.json`, JSON.stringify(salida, null, 1));
  console.log(`${fecha}: ${marcas.length} marcas, ${salida.length} personas con marca`);
}
