/** Corre con RUN_DB_TESTS=1 y DATABASE_URL apuntando a una base con ambos schemas (public de Event Ops y ops). */
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";

const enabled = !!process.env.DATABASE_URL && process.env.RUN_DB_TESTS === "1";

describe.runIf(enabled)("contactos propios e importación de Event Ops", () => {
  it("copia una vez, no duplica, completa lo que falta y no toca Event Ops", async () => {
    const { db } = await import("@/db");
    const { contacts, contactTags } = await import("@/db/schema");
    const { eoContacts, eoContactTags, organizations } = await import("@/db/shared");
    const { importFromEventOps, upsertContact } = await import("./contacts");
    const t = Date.now();

    const [org] = await db.insert(organizations).values({ name: `Clínica Prueba ${t}` }).returning();
    const [a] = await db.insert(eoContacts).values({ type: "person", name: "Ana EO", email: `ana.eo${t}@example.com`, phone: "+52 55 1111 2222", city: "cdmx", organizationId: org.id, source: "luma" }).returning();
    const [b] = await db.insert(eoContacts).values({ type: "person", name: "Beto EO", email: `beto.eo${t}@example.com`, phone: "+52 33 3333 4444", city: "gdl", source: "manual" }).returning();
    const [sinCorreo] = await db.insert(eoContacts).values({ type: "person", name: "Sin correo", source: "manual" }).returning();
    await db.insert(eoContactTags).values([{ contactId: a.id, tag: "attendee" }, { contactId: a.id, tag: "venue" }]);

    // Beto ya existía en Ziora Ops con otro teléfono: se conserva el suyo y se completa la ciudad.
    await upsertContact(db, { name: "Beto Ziora", email: `BETO.EO${t}@example.com`, phone: "+52 81 0000 0000", source: "manual", tags: ["lead"] });

    const r = await importFromEventOps(db, [a.id, b.id, sinCorreo.id]);
    expect(r).toEqual({ created: 1, completed: 1, skipped: 1 });

    const [ana] = await db.select().from(contacts).where(eq(contacts.eventOpsContactId, a.id));
    expect(ana).toMatchObject({ name: "Ana EO", company: org.name, city: "cdmx", source: "event_ops" });
    const anaTags = (await db.select().from(contactTags).where(eq(contactTags.contactId, ana.id))).map((x) => x.tag);
    expect(anaTags).toEqual(["attendee"]); // "venue" no existe en Ziora Ops y se ignora

    const [beto] = await db.select().from(contacts).where(eq(contacts.email, `beto.eo${t}@example.com`));
    expect(beto).toMatchObject({ name: "Beto Ziora", phone: "+52 81 0000 0000", city: "gdl", eventOpsContactId: b.id });

    // Importar de nuevo no duplica.
    expect(await importFromEventOps(db, [a.id])).toEqual({ created: 0, completed: 1, skipped: 0 });
    expect((await db.select().from(contacts).where(eq(contacts.eventOpsContactId, a.id))).length).toBe(1);

    // Editar en Ziora Ops no cambia Event Ops.
    await db.update(contacts).set({ name: "Ana editada" }).where(eq(contacts.id, ana.id));
    const [anaEo] = await db.select().from(eoContacts).where(eq(eoContacts.id, a.id));
    expect(anaEo.name).toBe("Ana EO");
  });

  it("importa la hoja de leads: crea, completa sin pisar y no duplica", async () => {
    const { db } = await import("@/db");
    const { contacts, contactTags } = await import("@/db/schema");
    const { upsertContact } = await import("./contacts");
    const { importLeadSheet, parseLeadSheet } = await import("./lead-sheet");
    const t = Date.now();
    await upsertContact(db, { name: "Dani Ya Existía", email: `dani${t}@example.com`, phone: "+52 1", source: "manual", tags: [] });
    const csv = `Prioridad,Nombre,Email,Teléfono,Rol,Pacientes/sem,Ciudad,Asistió Panel
2,Dani Hoja,dani${t}@example.com,52999,Psicólogo/a en clínica o consultorio,6 a 10,Cdmx,Sí
3,Eli Hoja,eli${t}@example.com,52888,Otro,0,Monterrey,`;
    const { rows } = parseLeadSheet(csv);
    expect(await importLeadSheet(db, rows)).toEqual({ created: 1, completed: 1 });
    expect(await importLeadSheet(db, rows)).toEqual({ created: 0, completed: 2 });

    const [dani] = await db.select().from(contacts).where(eq(contacts.email, `dani${t}@example.com`));
    expect(dani).toMatchObject({ name: "Dani Ya Existía", phone: "+52 1", jobTitle: "Psicólogo/a en clínica o consultorio", patientsPerWeek: "6 a 10", city: "cdmx", cityName: "Cdmx" });
    expect(dani.details).toEqual({}); // Prioridad y Asistió Panel no se guardan
    const tags = (await db.select().from(contactTags).where(eq(contactTags.contactId, dani.id))).map((x) => x.tag).sort();
    expect(tags).toEqual(["lead", "psychologist"]);
    const [eli] = await db.select().from(contacts).where(eq(contacts.email, `eli${t}@example.com`));
    expect(eli).toMatchObject({ source: "sheet_import", city: "mty", cityName: "Monterrey", jobTitle: "Otro" });
  });

  it("filtra por webinar y asistencia (details.eventos)", async () => {
    const { db } = await import("@/db");
    const { contacts } = await import("@/db/schema");
    const { and, eq, like } = await import("drizzle-orm");
    const { contactEventFilter, listContactEvents } = await import("./contacts");
    const t = Date.now();
    const slug = `webinar-prueba-${t}`;
    const ev = (asistencia: string) => ({ eventos: { [slug]: { nombre: "Webinar de prueba", fecha: "2026-12-10", asistencia } } });
    await db.insert(contacts).values([
      { name: "Fue", email: `fue${t}@example.com`, details: ev("asistio") },
      { name: "No fue", email: `nofue${t}@example.com`, details: ev("no-asistio") },
      { name: "Otro", email: `otro${t}@example.com`, details: { eventos: "no es objeto" } }, // no debe romper el listado
    ]);
    const mine = like(contacts.email, `%${t}@example.com`);

    const w = (await listContactEvents(db)).find((x) => x.slug === slug);
    expect(w).toMatchObject({ nombre: "Webinar de prueba", fecha: "2026-12-10", total: 2 });
    const names = async (asistencia?: "asistio" | "no-asistio") =>
      (await db.select({ name: contacts.name }).from(contacts).where(and(mine, contactEventFilter(slug, asistencia)))).map((r) => r.name).sort();
    expect(await names()).toEqual(["Fue", "No fue"]);
    expect(await names("asistio")).toEqual(["Fue"]);
    expect(await names("no-asistio")).toEqual(["No fue"]);
    expect((await db.select().from(contacts).where(eq(contacts.email, `otro${t}@example.com`))).length).toBe(1);
  });
});
