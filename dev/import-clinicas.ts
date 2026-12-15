/**
 * Importa clínicas (prospectos B2B) a Ventas → Cuentas: una cuenta por fila, con responsable, contacto general
 * (si trae correo) y una oportunidad en etapa "prospect". Por defecto es DRY-RUN; con --apply escribe en una transacción.
 *
 *   npx tsx dev/import-clinicas.ts <ruta.csv> --owner=<correo o parte del nombre> [--apply] [--report=<ruta.json>]
 *
 * Reglas:
 * - Dedupe contra cuentas existentes por nombre (sin acentos ni mayúsculas) o por dominio del sitio web.
 *   Si ya existe: solo se llenan campos vacíos; nunca se cambia el responsable si ya tiene uno.
 * - El correo se guarda como contacto general (ops.contacts, etiquetas clinic + lead), sin permiso de marketing.
 * - Se crea una oportunidad "prospect" solo si la cuenta no tiene ya una abierta.
 */
import { readFileSync, writeFileSync } from "node:fs";
import postgres from "postgres";
import { parseCsv } from "../src/domain/marketing";
import { normalizeEmail, toCity } from "../src/domain/contacts";
import { normalizePhoneE164 } from "../src/domain/phone";

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith("--"));
const apply = args.includes("--apply");
const ownerQuery = args.find((a) => a.startsWith("--owner="))?.slice(8);
const reportPath = args.find((a) => a.startsWith("--report="))?.slice(9);
if (!file || !ownerQuery) throw new Error("Uso: import-clinicas.ts <csv> --owner=<correo o nombre> [--apply]");

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const key = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const SOCIAL = /(instagram|facebook|doctoralia|canva\.site)\./i;
function domain(url?: string | null): string | null {
  if (!url?.trim() || SOCIAL.test(url)) return null; // un perfil de red social no identifica a la clínica
  try { return new URL(url.trim()).hostname.replace(/^www\./, "").toLowerCase(); } catch { return null; }
}

/** Todos los teléfonos de 10 dígitos de la celda, en E.164, con su etiqueta (WhatsApp/Tel) si la trae. */
export function phones(cell: string): { e164: string; whatsapp: boolean }[] {
  const out: { e164: string; whatsapp: boolean }[] = [];
  for (const part of cell.split(/[;/]|\(lista previa|\(directorio\)/)) {
    const m = part.replace(/ext\.?\s*\d+/i, "").match(/(\+?52)?[\s-]*((?:\d[\s-]*){10})/);
    if (!m) continue;
    const d = m[2].replace(/\D/g, "");
    if (d.length === 10 && !out.some((p) => p.e164 === `+52${d}`)) out.push({ e164: `+52${d}`, whatsapp: /whatsapp/i.test(part) });
  }
  return out;
}

async function main() {
  const sql = postgres(process.env.DATABASE_URL!, { max: 1 });
  try {
    // Nombre comparado sin acentos ni mayúsculas ("Euridice" encuentra a "Eurídice").
    const q = key(ownerQuery!);
    const owners = (await sql<{ id: string; name: string; email: string }[]>`select id, name, email from public.users where active`)
      .filter((u) => u.email.toLowerCase() === ownerQuery!.toLowerCase() || key(u.name).includes(q) || key(u.email).includes(q));
    if (owners.length !== 1) {
      throw new Error(`Responsable "${ownerQuery}": ${owners.length} coincidencias (${owners.map((o) => `${o.name} <${o.email}>`).join(", ") || "ninguna"}). Usa su correo.`);
    }
    const owner = owners[0];

    const [header, ...data] = parseCsv(readFileSync(file!, "utf8"));
    const h = header.map((x) => x.trim());
    const get = (r: string[], k: string) => (r[h.indexOf(k)] ?? "").trim();

    const existing = await sql<{ id: string; name: string; city: string | null; website: string | null; owner_id: string | null; therapists_count: number | null; notes: string | null; open_deals: number }[]>`
      select a.id, a.name, a.city, a.website, a.owner_id, a.therapists_count, a.notes,
             (select count(*)::int from ops.deals d where d.account_id = a.id and d.stage not in ('won','lost')) as open_deals
      from ops.accounts a`;
    const byName = new Map(existing.map((a) => [key(a.name), a]));
    const byDomain = new Map(existing.filter((a) => domain(a.website)).map((a) => [domain(a.website)!, a]));
    const existingEmails = new Set((await sql<{ email: string }[]>`select email from ops.contacts where email is not null`).map((r) => r.email));

    type Issue = { line: number; nombre: string; nivel: "error" | "warning"; motivo: string };
    const issues: Issue[] = [];
    const plans: Record<string, unknown>[] = [];
    const seenNames = new Set<string>();
    const seenEmails = new Set<string>();

    data.forEach((r, idx) => {
      const line = idx + 2;
      const name = get(r, "Nombre");
      const issue = (nivel: Issue["nivel"], motivo: string) => issues.push({ line, nombre: name, nivel, motivo });
      if (!name) return issue("error", "sin nombre; se salta");
      if (seenNames.has(key(name))) return issue("error", "nombre repetido en el archivo; se salta");
      seenNames.add(key(name));

      const website = get(r, "Sitio web") || null;
      const tel = phones(get(r, "Teléfono/WhatsApp"));
      const rawEmail = get(r, "Email");
      let email = rawEmail ? normalizeEmail(rawEmail) : null;
      if (email && !EMAIL.test(email)) { issue("warning", `correo inválido (${rawEmail}); no se crea contacto`); email = null; }
      if (email && seenEmails.has(email)) { issue("warning", `correo repetido en el archivo (${email}); solo se liga a la primera clínica`); email = null; }
      if (email) seenEmails.add(email);
      if (!email && !tel.length) issue("warning", "sin correo ni teléfono");
      const fuente = get(r, "Fuente contacto");
      if (/por confirmar/i.test(get(r, "Teléfono/WhatsApp"))) issue("warning", `teléfono por confirmar (${get(r, "Teléfono/WhatsApp")})`);
      if (/sin ficha|sin coincidencia|sin sitio|devolvió 404/i.test(fuente)) issue("warning", `clínica por verificar (${fuente})`);

      const size = get(r, "Tamaño equipo");
      const therapists = size.match(/\d+/) ? Number(size.match(/\d+/)![0]) : null;
      const notes = [
        `Zona: ${get(r, "Zona")}`,
        get(r, "Dirección") && `Dirección: ${get(r, "Dirección")}`,
        get(r, "Teléfono/WhatsApp") && `Teléfonos: ${get(r, "Teléfono/WhatsApp")}`,
        rawEmail && `Correo: ${rawEmail}`,
        size && `Equipo: ${size}`,
        get(r, "Servicios / notas") && `Servicios: ${get(r, "Servicios / notas")}`,
        get(r, "Dato único / hito") && `Dato único: ${get(r, "Dato único / hito")}`,
        fuente && `Fuente: ${fuente}`,
        "Importado de la lista de clínicas privadas ZMG y Puerto Vallarta (dic-2026).",
      ].filter(Boolean).join("\n");

      const match = byName.get(key(name)) ?? (domain(website) ? byDomain.get(domain(website)!) : undefined);
      if (match && key(match.name) !== key(name)) issue("warning", `mismo sitio web que la cuenta existente "${match.name}"; se completa esa`);
      if (match?.owner_id && match.owner_id !== owner.id) issue("warning", "la cuenta ya tiene otro responsable; no se cambia");

      const contactPhone = (tel.find((t) => t.whatsapp) ?? tel[0])?.e164 ?? null;
      plans.push({
        line, name, action: match ? "complete" : "create", accountId: match?.id,
        account: { name, city: get(r, "Municipio") || null, website, therapists_count: therapists, notes },
        fill: match ? Object.fromEntries(Object.entries({ city: get(r, "Municipio") || null, website, therapists_count: therapists, notes, owner_id: owner.id })
          .filter(([k, v]) => v != null && (match as Record<string, unknown>)[k] == null)) : null,
        contact: email ? { email, phone: contactPhone, existed: existingEmails.has(email), city: toCity(get(r, "Municipio").split("/")[0]), cityName: get(r, "Municipio") } : null,
        createDeal: !match || match.open_deals === 0,
      });
    });

    const P = plans as { action: string; contact: { existed: boolean } | null; createDeal: boolean; fill: Record<string, unknown> | null; line: number; name: string }[];
    const errors = issues.filter((i) => i.nivel === "error");
    console.log(apply ? "== IMPORTACIÓN ==" : "== DRY-RUN (no se escribe nada) ==");
    console.log(`Responsable: ${owner.name} <${owner.email}>`);
    console.log(`Filas: ${data.length} · cuentas: ${P.length}`);
    console.log(`  Cuentas nuevas: ${P.filter((p) => p.action === "create").length}`);
    console.log(`  Ya existían (se completan): ${P.filter((p) => p.action === "complete").length}`);
    console.log(`  Contactos generales (con correo): ${P.filter((p) => p.contact).length} · de ellos ya existían: ${P.filter((p) => p.contact?.existed).length}`);
    console.log(`  Oportunidades "prospect" nuevas: ${P.filter((p) => p.createDeal).length}`);
    console.log(`Errores: ${errors.length} · Warnings: ${issues.length - errors.length}`);
    for (const i of issues) console.log(`  [${i.nivel}] fila ${i.line} · ${i.nombre}: ${i.motivo}`);
    for (const p of P.filter((x) => x.fill && Object.keys(x.fill).length)) console.log(`  [completar] fila ${p.line} · ${p.name}: ${Object.keys(p.fill!).join(", ")}`);
    if (reportPath) writeFileSync(reportPath, JSON.stringify({ owner, plans, issues }, null, 2));
    if (!apply) return;

    await sql.begin(async (tx) => {
      for (const p of plans as Record<string, any>[]) {
        let id: string = p.accountId;
        if (!id) {
          const a = p.account;
          [{ id }] = await tx`
            insert into ops.accounts (name, type, city, website, owner_id, therapists_count, notes)
            values (${a.name}, 'clinic', ${a.city}, ${a.website}, ${owner.id}, ${a.therapists_count}, ${a.notes}) returning id`;
        } else if (p.fill && Object.keys(p.fill).length) {
          const f = p.fill;
          await tx`
            update ops.accounts set city = coalesce(city, ${f.city ?? null}), website = coalesce(website, ${f.website ?? null}),
              therapists_count = coalesce(therapists_count, ${f.therapists_count ?? null}), notes = coalesce(notes, ${f.notes ?? null}),
              owner_id = coalesce(owner_id, ${f.owner_id ?? null}), updated_at = now()
            where id = ${id}`;
        }
        if (p.contact) {
          const c = p.contact;
          const [row] = await tx`
            insert into ops.contacts (name, email, phone, phone_e164, owner_id, company, job_title, city, city_name, source, details)
            values (${p.name}, ${c.email}, ${c.phone},
                    (select ${normalizePhoneE164(c.phone)}::text where not exists (select 1 from ops.contacts where phone_e164 = ${normalizePhoneE164(c.phone)}::text)),
                    ${owner.id}, ${p.name}, 'Contacto general', ${c.city}::ops.city, ${c.cityName}, 'csv_import',
                    ${tx.json({ fuente: "clinicas-privadas-zmg-pv-2026-12" })})
            on conflict (email) do update set
              phone = coalesce(ops.contacts.phone, excluded.phone), owner_id = coalesce(ops.contacts.owner_id, excluded.owner_id), company = coalesce(ops.contacts.company, excluded.company),
              city = coalesce(ops.contacts.city, excluded.city), city_name = coalesce(ops.contacts.city_name, excluded.city_name)
            returning id`;
          for (const tag of ["clinic", "lead"]) {
            await tx`insert into ops.contact_tags (contact_id, tag) values (${row.id}, ${tag}::ops.contact_tag) on conflict do nothing`;
          }
          await tx`insert into ops.account_contacts (account_id, contact_id, title) values (${id}, ${row.id}, 'Contacto general') on conflict do nothing`;
        }
        if (p.createDeal) {
          await tx`
            insert into ops.deals (account_id, name, stage, owner_id, notes)
            values (${id}, ${"Ziora para " + p.name}, 'prospect', ${owner.id}, 'Prospecto de la lista de clínicas privadas ZMG y Puerto Vallarta.')`;
        }
      }
    });
    console.log("Importación aplicada.");
  } finally {
    await sql.end();
  }
}

main().catch((e) => { console.error(e.message ?? e); process.exit(1); });
