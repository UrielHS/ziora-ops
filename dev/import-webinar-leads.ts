/**
 * Importa a ops.contacts los leads de un webinar exportados de Luma (CSV con respuestas del formulario).
 * Por defecto es un DRY-RUN: no escribe nada. Con --apply escribe todo en una sola transacción.
 *
 *   npx tsx --env-file=.env dev/import-webinar-leads.ts <ruta.csv> [--apply] [--report=<ruta.json>]
 *
 * Reglas:
 * - Solo filas con estatus_luma = approved.
 * - Dedupe por email (minúsculas, sin espacios) y luego por teléfono en E.164, contra la base y dentro del archivo.
 *   Si coincide por teléfono con otro correo, ese correo se guarda como details.email_alterno.
 * - Si el contacto ya existe: solo se llenan columnas vacías, se agregan etiquetas y se suma el evento a details.eventos.
 *   Nunca se pisa nada que ya tenga.
 * - Sin consentimiento de correo: registrarse en Luma no es opt-in de marketing.
 * El CSV tiene datos personales: no lo pongas en el repo.
 */
import { readFileSync, writeFileSync } from "node:fs";
import postgres from "postgres";
import { parseCsv } from "../src/domain/marketing";
import { normalizeEmail, toCity } from "../src/domain/contacts";
import { normalizePhoneE164 } from "../src/domain/phone";

const EVENT = {
  slug: "webinar-riesgos-ia-2026-12-10",
  nombre: "Riesgos de usar IA… (Ziora Copilot)",
  fecha: "2026-12-10",
  lumaUrl: "https://luma.com/mlip8brd",
  lumaEventId: "evt-YLqk1hYKtCTUM1X",
};

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith("--"));
const apply = args.includes("--apply");
const reportPath = args.find((a) => a.startsWith("--report="))?.slice(9);
if (!file) throw new Error("Falta la ruta del CSV");

// ---------- normalización ----------
export function toE164(raw?: string | null): string | null {
  if (!raw?.trim()) return null;
  const plus = raw.trim().startsWith("+");
  const d = raw.replace(/\D/g, "");
  if (plus) {
    if (/^521\d{10}$/.test(d)) return `+52${d.slice(3)}`; // prefijo móvil mexicano antiguo
    return d.length >= 8 && d.length <= 15 ? `+${d}` : null;
  }
  if (d.length === 10) return `+52${d}`;
  if (/^52\d{10}$/.test(d)) return `+${d}`;
  if (/^521\d{10}$/.test(d)) return `+52${d.slice(3)}`;
  return null;
}

const PARTICLES = new Set(["de", "del", "la", "las", "los", "y", "e", "da", "van", "von"]);
export function titleCase(name: string): string {
  return name.trim().replace(/\s+/g, " ").toLocaleLowerCase("es-MX").split(" ").map((w, i) =>
    i > 0 && PARTICLES.has(w) ? w : w.split("-").map((p) => p.charAt(0).toLocaleUpperCase("es-MX") + p.slice(1)).join("-"),
  ).join(" ");
}

function perfil(situacion: string): "estudiante" | "clinica" | "privada" {
  if (situacion.includes("Estudiante sin pacientes")) return "estudiante";
  if (situacion.includes("consultorio compartido") || situacion.includes("Director/a o coordinador/a de clínica")) return "clinica";
  return "privada";
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
type Issue = { line: number; email: string; nombre: string; nivel: "error" | "warning"; motivo: string };

type Existing = {
  id: string; name: string; email: string | null; phone: string | null; job_title: string | null; city: string | null;
  city_name: string | null; patients_per_week: string | null; approach: string | null; documentation: string | null;
  ai_usage: string | null; details: Record<string, unknown>; tags: string[]; phone_e164: string | null;
};
const FILL_COLS = ["phone", "job_title", "city", "city_name", "patients_per_week", "approach", "documentation", "ai_usage"] as const;
type FillCol = (typeof FILL_COLS)[number];

type Plan = {
  line: number; action: "create" | "link"; targetKey: string; existingId?: string;
  values: Record<FillCol, string | null> & { name: string; email: string };
  fill: Partial<Record<FillCol, string>>;
  tags: string[];
  eventData: Record<string, unknown>;
  topDetails: Record<string, unknown>; // solo se escriben si la llave no existe
};

/** phone_e164 es único: si el número ya es de otro contacto se deja vacío (como upsertContact). */
function e164Free(tx: postgres.TransactionSql, phone: string | null) {
  const e164 = normalizePhoneE164(phone);
  return tx`(select ${e164}::text where not exists (select 1 from ops.contacts where phone_e164 = ${e164}::text))`;
}

async function main() {
  const sql = postgres(process.env.DATABASE_URL!, { max: 1 });
  try {
    const [header, ...data] = parseCsv(readFileSync(file!, "utf8"));
    const h = header.map((x) => x.trim());
    const get = (r: string[], k: string) => (r[h.indexOf(k)] ?? "").trim();

    const existing = await sql<Existing[]>`
      select c.id, c.name, c.email, c.phone, c.job_title, c.city::text as city, c.city_name, c.patients_per_week, c.approach,
             c.documentation, c.ai_usage, c.details, c.phone_e164,
             coalesce(array_agg(t.tag::text) filter (where t.tag is not null), '{}') as tags
      from ops.contacts c left join ops.contact_tags t on t.contact_id = c.id
      group by c.id`;
    const byEmail = new Map(existing.filter((e) => e.email).map((e) => [normalizeEmail(e.email!), e]));
    const byPhone = new Map<string, Existing>();
    // Mismo formato que phone_e164 en la base (solo dígitos, p. ej. 525512345678).
    for (const e of existing) { const p = e.phone_e164 ?? normalizePhoneE164(e.phone); if (p && !byPhone.has(p)) byPhone.set(p, e); }

    const issues: Issue[] = [];
    const plans: Plan[] = [];
    const planByEmail = new Map<string, Plan>();
    const planByPhone = new Map<string, Plan>();
    let skippedPending = 0;

    data.forEach((r, idx) => {
      const line = idx + 2;
      const rawName = get(r, "nombre");
      const email = normalizeEmail(get(r, "email"));
      const issue = (nivel: Issue["nivel"], motivo: string) => issues.push({ line, email, nombre: rawName, nivel, motivo });
      if (get(r, "estatus_luma") !== "approved") { skippedPending++; return; }
      if (!EMAIL.test(email)) return issue("error", `correo inválido (${email || "vacío"})`);

      const phone = toE164(get(r, "telefono"));
      const wa = toE164(get(r, "whatsapp")) ?? phone; // whatsapp vacío → teléfono
      if (get(r, "telefono") && !phone) issue("error", `teléfono no se pudo pasar a E.164 (${get(r, "telefono")}); se importa sin teléfono`);
      if (phone && !phone.startsWith("+52")) issue("warning", `teléfono fuera de México (${phone})`);
      if (wa && phone && wa !== phone) issue("warning", `WhatsApp distinto al teléfono (${phone} / ${wa}); se guardan los dos`);

      const nameIsEmail = EMAIL.test(rawName.trim());
      if (nameIsEmail) issue("warning", "el nombre es un correo; se deja así y se marca para revisar");
      const name = nameIsEmail ? rawName.trim() : titleCase(rawName);
      const p = perfil(get(r, "situacion_profesional"));
      const asistio = get(r, "asistio_en_vivo") === "si";
      const cityName = get(r, "ciudad") || null;

      const tags = ["lead"];
      if (p !== "estudiante") tags.push("psychologist");
      if (p === "clinica") tags.push("clinic");
      if (asistio) tags.push("attendee");

      const eventData = {
        nombre: EVENT.nombre, fecha: EVENT.fecha, luma_event_id: EVENT.lumaEventId, luma_url: EVENT.lumaUrl,
        asistencia: asistio ? "asistio" : "no-asistio", perfil: p, estatus_luma: get(r, "estatus_luma"),
        registrado_en: get(r, "registrado_en") || null, situacion_profesional: get(r, "situacion_profesional") || null,
        que_quiere_aprender: get(r, "que_quiere_aprender") || null, como_se_entero: get(r, "como_se_entero") || null,
      };
      // La fuente solo se pone a los contactos nuevos (ver el insert); a los que ya existían se les suma el evento.
      const topDetails: Record<string, unknown> = {};
      if (wa && wa !== phone) topDetails.whatsapp = wa;
      if (nameIsEmail) topDetails.revisar = "el nombre es un correo";

      const values = {
        name, email, phone, job_title: get(r, "situacion_profesional") || null, city: toCity(cityName), city_name: cityName,
        patients_per_week: get(r, "pacientes_semana") || null, approach: get(r, "enfoque") || null,
        documentation: get(r, "documentacion_actual") || null, ai_usage: get(r, "uso_ia") || null,
      };

      // Duplicado dentro del archivo (mismo teléfono, otro correo): se une a la fila anterior como correo alterno.
      const prev = planByEmail.get(email) ?? (phone ? planByPhone.get(phone) : undefined);
      if (prev) {
        issue("warning", `mismo teléfono que la fila ${prev.line} (${prev.values.email}); se une como un contacto y este correo queda como alterno`);
        if (prev.values.email !== email) prev.topDetails.email_alterno = email;
        for (const t of tags) if (!prev.tags.includes(t)) prev.tags.push(t);
        return;
      }

      const match = byEmail.get(email) ?? (normalizePhoneE164(phone) ? byPhone.get(normalizePhoneE164(phone)!) : undefined);
      const plan: Plan = { line, action: match ? "link" : "create", targetKey: match?.id ?? email, existingId: match?.id, values, fill: {}, tags, eventData, topDetails };
      if (match) {
        if (normalizeEmail(match.email ?? "") !== email) {
          issue("warning", `ya existía con otro correo (${match.email}) y el mismo teléfono; se liga y este correo queda como alterno`);
          plan.topDetails.email_alterno = email;
        }
        for (const c of FILL_COLS) if (!match[c] && values[c]) plan.fill[c] = values[c]!;
        if (match.details?.eventos && (match.details.eventos as Record<string, unknown>)[EVENT.slug]) {
          issue("warning", "este contacto ya estaba ligado a este webinar (¿importación repetida?)");
        }
      }
      plans.push(plan);
      planByEmail.set(email, plan);
      if (phone) planByPhone.set(phone, plan);
    });

    const creates = plans.filter((p) => p.action === "create");
    const links = plans.filter((p) => p.action === "link");
    const withFill = links.filter((p) => Object.keys(p.fill).length > 0);
    const errors = issues.filter((i) => i.nivel === "error");
    const warnings = issues.filter((i) => i.nivel === "warning");
    const tagCount: Record<string, number> = {};
    for (const p of plans) for (const t of p.tags) tagCount[t] = (tagCount[t] ?? 0) + 1;
    const count = (k: string, v: string) => plans.filter((p) => p.eventData[k] === v).length;

    console.log(apply ? "== IMPORTACIÓN ==" : "== DRY-RUN (no se escribe nada) ==");
    console.log(`Filas en el CSV: ${data.length} · pendientes de aprobación saltadas: ${skippedPending}`);
    console.log(`Contactos resultantes: ${plans.length}`);
    console.log(`  Se crearían: ${creates.length}`);
    console.log(`  Ya existían y se ligarían: ${links.length} (con datos vacíos por completar: ${withFill.length})`);
    console.log(`  Asistencia: asistio ${count("asistencia", "asistio")} · no-asistio ${count("asistencia", "no-asistio")}`);
    console.log(`  Perfil: privada ${count("perfil", "privada")} · clinica ${count("perfil", "clinica")} · estudiante ${count("perfil", "estudiante")}`);
    console.log(`  Etiquetas: ${JSON.stringify(tagCount)}`);
    console.log(`Errores: ${errors.length} · Warnings: ${warnings.length}`);
    for (const i of issues) console.log(`  [${i.nivel}] fila ${i.line} · ${i.nombre} <${i.email}>: ${i.motivo}`);
    for (const p of withFill) console.log(`  [completar] fila ${p.line} · ${p.values.email}: ${Object.keys(p.fill).join(", ")}`);
    if (reportPath) writeFileSync(reportPath, JSON.stringify({ apply, plans, issues }, null, 2));

    if (!apply) return;
    await sql.begin(async (tx) => {
      for (const p of plans) {
        let id = p.existingId;
        const eventJson = { [EVENT.slug]: p.eventData };
        if (!id) {
          const v = p.values;
          const [row] = await tx`
            insert into ops.contacts (name, email, phone, phone_e164, lead_status, status_changed_at, job_title, city, city_name, patients_per_week, approach, documentation, ai_usage, source, details)
            values (${v.name}, ${v.email}, ${v.phone}, ${e164Free(tx, v.phone)}, 'nuevo', now(), ${v.job_title}, ${v.city}::ops.city, ${v.city_name}, ${v.patients_per_week},
                    ${v.approach}, ${v.documentation}, ${v.ai_usage}, 'csv_import',
                    ${tx.json({ fuente: EVENT.slug, ...p.topDetails, eventos: eventJson } as never)})
            returning id`;
          id = row.id as string;
        } else {
          const f = p.fill;
          // coalesce: lo que ya tenía gana. details: llaves existentes ganan; el evento se agrega a details.eventos.
          await tx`
            update ops.contacts set
              phone = coalesce(phone, ${f.phone ?? null}), job_title = coalesce(job_title, ${f.job_title ?? null}),
              city = coalesce(city, ${f.city ?? null}::ops.city), city_name = coalesce(city_name, ${f.city_name ?? null}),
              patients_per_week = coalesce(patients_per_week, ${f.patients_per_week ?? null}),
              approach = coalesce(approach, ${f.approach ?? null}), documentation = coalesce(documentation, ${f.documentation ?? null}),
              ai_usage = coalesce(ai_usage, ${f.ai_usage ?? null}),
              phone_e164 = coalesce(phone_e164, ${e164Free(tx, f.phone ?? null)}),
              -- Registrarse al webinar lo vuelve lead; si ya lo era, su estado no se toca.
              status_changed_at = case when lead_status is null then now() else status_changed_at end,
              lead_status = coalesce(lead_status, 'nuevo'),
              details = jsonb_set(${tx.json(p.topDetails as never)}::jsonb || details, '{eventos}',
                                  coalesce(details->'eventos', '{}'::jsonb) || ${tx.json(eventJson as never)}::jsonb),
              updated_at = now()
            where id = ${id}`;
        }
        for (const tag of p.tags) {
          await tx`insert into ops.contact_tags (contact_id, tag) values (${id}, ${tag}::ops.contact_tag) on conflict do nothing`;
        }
      }
    });
    console.log("Importación aplicada.");
  } finally {
    await sql.end();
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
