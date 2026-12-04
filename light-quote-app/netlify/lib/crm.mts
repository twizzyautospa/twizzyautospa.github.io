import { getSetting, j, setSetting, sql } from "./db.mts";
import {
  addNote,
  addTags,
  createContactField,
  createOpportunity,
  findOpportunity,
  ghlReady,
  listContactFields,
  removeTags,
  setContactFields,
  updateOpportunity,
  upsertContact,
} from "./ghl.mts";
import type { Installer, Lead } from "./leads.mts";
import { env } from "./util.mts";
import { FOLLOW_UP_TAG, type CrmConfig, type LeadCrm } from "./crm-config.mts";

export { cleanCrmConfig, FOLLOW_UP_TAG, suggestStages, type CrmConfig, type LeadCrm } from "./crm-config.mts";

/**
 * One-way sync from an installer's leads to their CRM pipeline.
 *
 * A new request creates (or links to) a contact and an opportunity; quotes, bookings and status changes
 * move the opportunity to the matching stage and set its value.
 * Nothing is read back: changes made in the CRM do not come into Lumiquote. The one follow-on job is tagging
 * the contacts of quotes that have gone unanswered, which runs when the installer opens their leads.
 */
export const crmActive = (installer: Installer): installer is Installer & { crm: CrmConfig } =>
  installer.crm !== null && ghlReady();

const usd = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;

function requestNote(lead: Lead, origin: string): string {
  const s = lead.selections;
  const wants = { roofline: "Roofline", trees: "Trees and shrubs", full: "Full house" }[s.service];
  const needs = {
    full: "Lights supplied, installed and taken down",
    installTakedown: "Installation and takedown (customer has lights)",
    install: "Installation only (customer has lights)",
    other: `Custom request: ${s.planNote || "see notes"}`,
  }[s.plan];
  const lines = [`Lumiquote request: ${wants}.`, `Needs: ${needs}.`];
  if (lead.address) lines.push(`Address: ${lead.address}`);
  if (lead.estimate) lines.push(`Estimate shown: ${usd(lead.estimate.low)} to ${usd(lead.estimate.high)}`);
  if (s.notes) lines.push(`Customer note: ${s.notes}`);
  lines.push(`Open in Lumiquote: ${origin}/app#lead=${lead.id}`);
  return lines.join("\n");
}

/** Which CRM stage a lead's current status belongs in. "new" is only used when the opportunity is first created. */
function stageFor(status: string, config: CrmConfig): string | undefined {
  if (status === "quoted") return config.stages.quoted;
  if (status === "booked") return config.stages.booked;
  if (status === "completed") return config.stages.completed;
  if (status === "declined" || status === "lost") return config.stages.lost;
  return undefined;
}

/**
 * Contact fields a reminder message can use: {{contact.lumiquote_quote_link}}, {{contact.lumiquote_quote_total}}
 * and {{contact.lumiquote_company}}. Created in the CRM account the first time they are needed.
 */
const QUOTE_FIELDS = { link: "Lumiquote quote link", total: "Lumiquote quote total", company: "Lumiquote company" } as const;
type QuoteFieldIds = Record<keyof typeof QUOTE_FIELDS, string>;

/** Ids of the fields, by name. A field that is missing and cannot be created is left out, and looked for again next time. */
async function quoteFieldIds(): Promise<Partial<QuoteFieldIds>> {
  const saved = await getSetting<QuoteFieldIds>("crmQuoteFields");
  if (saved?.link && saved.total && saved.company) return saved;
  const existing = await listContactFields();
  const ids: Partial<QuoteFieldIds> = {};
  for (const key of Object.keys(QUOTE_FIELDS) as (keyof typeof QUOTE_FIELDS)[]) {
    const name = QUOTE_FIELDS[key];
    const found = existing.find((field) => field.name.toLowerCase() === name.toLowerCase())?.id;
    // The CRM token may not be allowed to add fields. They can be added by hand under the same names.
    ids[key] = found ?? (await createContactField(name).catch(() => undefined));
  }
  if (ids.link && ids.total && ids.company) await setSetting("crmQuoteFields", ids);
  return ids;
}

/** Put the quote's link, total and the installer's name on the contact, for the reminder message to use. */
async function saveQuoteFields(contactId: string, installer: Installer, lead: Lead, origin: string): Promise<void> {
  if (!lead.quote) return;
  const ids = await quoteFieldIds();
  const fields = [
    { id: ids.link, value: `${origin}/r/${lead.publicToken}` },
    { id: ids.total, value: usd(lead.quote.total) },
    { id: ids.company, value: installer.companyName },
  ].filter((field): field is { id: string; value: string } => Boolean(field.id));
  await setContactFields(contactId, fields);
}

export type CrmEvent = "lead.created" | "quote.sent" | "quote.accepted" | "quote.declined" | "status.changed";

/** Push one lead's current state to the CRM. Never throws: the result, or the error, is saved on the lead. */
export async function pushLeadToCrm(installer: Installer, lead: Lead, event: CrmEvent, origin: string): Promise<void> {
  if (!crmActive(installer)) return;
  const config = installer.crm;
  const crm: LeadCrm = { ...(lead.crm ?? {}) };
  try {
    if (!crm.opportunityId) {
      if (!lead.customerEmail && !lead.customerPhone) throw new Error("No phone or email to match a CRM contact");
      const contactId =
        crm.contactId ??
        (await upsertContact({ name: lead.customerName, email: lead.customerEmail, phone: lead.customerPhone, address: lead.address }));
      crm.contactId = contactId;
      const existing = await findOpportunity(config.pipelineId, contactId);
      if (existing) {
        crm.opportunityId = existing.id;
        crm.linkedExisting = true;
      } else {
        crm.opportunityId = await createOpportunity({
          pipelineId: config.pipelineId,
          stageId: config.stages.new,
          contactId,
          name: `${lead.customerName} - Holiday lighting`,
          value: lead.quote?.total ?? lead.estimate?.mid ?? 0,
        });
      }
      await addNote(contactId, requestNote(lead, origin)).catch((err) => console.warn("CRM note failed:", err.message));
    }

    const stageId = stageFor(lead.status, config);
    const value = lead.quote?.total;
    if (stageId || value !== undefined) await updateOpportunity(crm.opportunityId, { stageId, value });

    if (crm.contactId && lead.quote && (event === "quote.sent" || event === "lead.created")) {
      await saveQuoteFields(crm.contactId, installer, lead, origin).catch((err) => console.warn("CRM quote fields failed:", err.message));
    }
    // The customer answered, the job moved on, or a new quote restarts the clock: take the reminder tag off.
    if (crm.contactId && crm.followUpAt && (lead.status !== "quoted" || event === "quote.sent")) {
      try {
        await removeTags(crm.contactId, [FOLLOW_UP_TAG]);
        delete crm.followUpAt;
      } catch (err) {
        // Left in place for the next follow-up run to retry; a stuck tag must not mark the whole lead as unsynced.
        console.warn(`CRM follow-up tag not removed for lead ${lead.id}:`, (err as Error).message);
      }
    }
    if (crm.contactId && event === "quote.sent" && lead.quote) {
      await addNote(crm.contactId, `Quote sent through Lumiquote: ${usd(lead.quote.total)}.\nCustomer page: ${origin}/r/${lead.publicToken}`).catch(() => {});
    }
    if (crm.contactId && event === "quote.accepted" && lead.quote) {
      const when = lead.booking?.date ? ` Install date: ${lead.booking.date}.` : "";
      await addNote(crm.contactId, `Customer accepted the ${usd(lead.quote.total)} quote in Lumiquote.${when}`).catch(() => {});
    }
    delete crm.error;
  } catch (err) {
    crm.error = String((err as Error).message || err).slice(0, 200);
    console.error(`CRM push failed for lead ${lead.id}:`, crm.error);
  }
  crm.syncedAt = new Date().toISOString();
  await sql()`UPDATE leads SET crm = ${j(crm)}::jsonb WHERE id = ${lead.id}`;
}

/**
 * Tag the contact of every quote that has sat unanswered for the installer's follow-up period, so a CRM workflow
 * can send the reminder. Each quote is chased once. Also retries taking the tag off contacts whose job has since
 * moved on, in case that failed when the status changed. Returns how many were tagged.
 */
export async function followUpQuotes(installer: Installer): Promise<number> {
  if (!crmActive(installer)) return 0;
  const config = installer.crm;
  const save = (id: string, crm: LeadCrm) => sql()`UPDATE leads SET crm = ${j(crm)}::jsonb WHERE id = ${id}`;

  const stale = await sql()`
    SELECT id, crm FROM leads
    WHERE installer_id = ${installer.id} AND status <> 'quoted' AND crm->>'followUpAt' IS NOT NULL AND crm->>'contactId' IS NOT NULL
    LIMIT 25`;
  for (const row of stale) {
    const crm: LeadCrm = { ...row.crm };
    try {
      await removeTags(crm.contactId!, [FOLLOW_UP_TAG]);
      delete crm.followUpAt;
      await save(row.id, crm);
    } catch (err) {
      console.warn(`CRM follow-up tag not removed for lead ${row.id}:`, (err as Error).message);
    }
  }

  if (!(config.followUpDays > 0)) return 0;
  const due = await sql()`
    SELECT id, crm, quote->>'sentAt' AS sent_at, (quote->>'total')::numeric AS total FROM leads
    WHERE installer_id = ${installer.id} AND status = 'quoted'
      AND crm->>'contactId' IS NOT NULL AND crm->>'followUpAt' IS NULL
      AND quote->>'sentAt' IS NOT NULL
      AND (quote->>'sentAt')::timestamptz <= now() - (${config.followUpDays}::int * interval '1 day')
      AND (quote->>'sentAt')::timestamptz >= ${config.since}::timestamptz
      AND crm->>'followUpFor' IS DISTINCT FROM quote->>'sentAt'
    ORDER BY created_at
    LIMIT 25`;
  let tagged = 0;
  for (const row of due) {
    const crm: LeadCrm = { ...row.crm };
    try {
      await addTags(crm.contactId!, [FOLLOW_UP_TAG]);
      crm.followUpAt = new Date().toISOString();
      crm.followUpFor = row.sent_at;
      await save(row.id, crm);
      tagged += 1;
      const days = `${config.followUpDays} day${config.followUpDays === 1 ? "" : "s"}`;
      await addNote(crm.contactId!, `Lumiquote: the ${usd(Number(row.total))} quote has had no answer for ${days}. Tagged "${FOLLOW_UP_TAG}" for a reminder.`).catch(() => {});
    } catch (err) {
      console.warn(`CRM follow-up tag failed for lead ${row.id}:`, (err as Error).message);
    }
  }
  return tagged;
}

const lastFollowUp = new Map<string, number>();
/** An hour, unless FOLLOW_UP_EVERY_MS says otherwise (used by local tests). */
const followUpEvery = () => Number(env("FOLLOW_UP_EVERY_MS")) || 60 * 60_000;

/** Run the follow-ups for an installer at most once an hour, from wherever they happen to be using the dashboard. */
export async function followUpQuotesSometimes(installer: Installer): Promise<void> {
  if (!crmActive(installer) || Date.now() - (lastFollowUp.get(installer.id) ?? 0) < followUpEvery()) return;
  lastFollowUp.set(installer.id, Date.now());
  await followUpQuotes(installer).catch((err) => console.error(`CRM follow-ups failed for ${installer.companyName}:`, err.message));
}
