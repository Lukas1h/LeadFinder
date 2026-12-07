import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { bookings, bookingLineItems, listings, agents, shooters, type NewBookingLineItem } from "@/db/schema";
import { estimateDriveTime } from "@/lib/driveTime";
import { normalizePhone, normalizeName } from "@/lib/normalize";
import { attributeBookingToSend } from "@/lib/agentIdentity";
import { refreshBookingAirspace } from "@/lib/airspace";
import { geocodeBooking } from "@/lib/geocode";
import { reportBookedForAgent } from "@/lib/meta";
import { after } from "next/server";
import { text, errorText } from "./shared";
import { applyDateTentative, initialStage, reopenBookingStage, setBookingStage } from "@/lib/bookingStage";
import { BOOKING_STAGES } from "@/lib/bookingStages";
import { setBookingEditor, setBookingShooter, setEditorPaid, setShooterPaid } from "@/lib/shooters";

async function joinedBooking(bookingId: string) {
  const [booking] = await db.select().from(bookings).where(eq(bookings.id, bookingId));
  if (!booking) return null;

  const [linkedListing, contact, lineItems] = await Promise.all([
    booking.listingId ? db.select().from(listings).where(eq(listings.id, booking.listingId)).then((r) => r[0] ?? null) : null,
    booking.contactAgentId
      ? db.select().from(agents).where(eq(agents.id, booking.contactAgentId)).then((r) => r[0] ?? null)
      : null,
    db.select().from(bookingLineItems).where(eq(bookingLineItems.bookingId, bookingId)),
  ]);

  const city = linkedListing?.city ?? booking.city;
  const total = lineItems.reduce((sum, li) => sum + li.amount, 0);

  return {
    ...booking,
    address: linkedListing?.address ?? booking.address,
    city,
    state: linkedListing?.state ?? booking.state,
    listing: linkedListing,
    contact,
    lineItems,
    total,
    driveTime: city ? estimateDriveTime(city) : null,
  };
}

/** Same lazy find-or-create-by-phone pattern used elsewhere (findOrCreateAgentByPhone in booked/actions.ts, touchAgentContact in actions.ts). */
async function findOrCreateAgentByPhone(phone: string, name: string): Promise<string | null> {
  const normalizedPhone = normalizePhone(phone);
  if (!normalizedPhone) return null;

  const [existing] = await db.select({ id: agents.id }).from(agents).where(eq(agents.phone, normalizedPhone));
  if (existing) return existing.id;

  const [row] = await db
    .insert(agents)
    .values({ phone: normalizedPhone, name: name.trim() ? normalizeName(name) : null })
    .returning({ id: agents.id });
  return row?.id ?? null;
}

const lineItemSchema = z.object({ description: z.string(), amount: z.number().int().describe("Whole dollars; negative for a deduction or discount") });

export function registerBookingTools(server: McpServer): void {
  server.registerTool(
    "search_bookings",
    {
      title: "Search/filter bookings",
      description: "Filters bookings by completion status (completed = paid; an invoice-sent booking still counts as not completed), city, and job-date range. Sorted by job date.",
      inputSchema: {
        completed: z.boolean().optional().describe("true = only completed (paid, the last stage), false = only not yet completed (tentative, scheduled, editing or waiting for payment)"),
        city: z.string().optional(),
        fromDate: z.string().datetime({ offset: true }).optional().describe("Only bookings with jobDate on/after this. ISO 8601, read as UTC when no offset is given"),
        toDate: z.string().datetime({ offset: true }).optional().describe("Only bookings with jobDate on/before this. ISO 8601, read as UTC when no offset is given"),
        sortBy: z.enum(["job_date_asc", "job_date_desc", "newest"]).default("job_date_asc"),
        limit: z.number().int().min(1).max(200).default(50),
      },
    },
    async ({ completed, city, fromDate, toDate, sortBy, limit }) => {
      let rows = await db.select().from(bookings);

      if (completed === true) rows = rows.filter((b) => b.stage === "completed");
      if (completed === false) rows = rows.filter((b) => b.stage !== "completed");
      if (city) rows = rows.filter((b) => b.city === city);
      if (fromDate) {
        const from = new Date(fromDate).getTime();
        rows = rows.filter((b) => b.jobDate != null && b.jobDate.getTime() >= from);
      }
      if (toDate) {
        const to = new Date(toDate).getTime();
        rows = rows.filter((b) => b.jobDate != null && b.jobDate.getTime() <= to);
      }

      const sorted = [...rows].sort((a, b) => {
        switch (sortBy) {
          case "job_date_desc":
            return (b.jobDate?.getTime() ?? -Infinity) - (a.jobDate?.getTime() ?? -Infinity);
          case "newest":
            return b.createdAt.getTime() - a.createdAt.getTime();
          case "job_date_asc":
          default:
            return (a.jobDate?.getTime() ?? Infinity) - (b.jobDate?.getTime() ?? Infinity);
        }
      });

      return text(sorted.slice(0, limit));
    }
  );

  server.registerTool(
    "get_booking",
    {
      title: "Get booking detail",
      description:
        "Full detail for one booking — line items with total, linked listing (if any), and contact agent (if any). " +
        "`airspace` is the drone airspace at the address: when its status is \"controlled\" (Class B/C/D or a Class E surface area), warn Lukas with its `summary` — he needs LAANC or DroneZone authorization before flying there. Null = no street address or the check failed.",
      inputSchema: { id: z.string().uuid() },
    },
    async ({ id }) => {
      const joined = await joinedBooking(id);
      if (!joined) return errorText("No booking with that id");
      return text(joined);
    }
  );

  server.registerTool(
    "create_booking",
    {
      title: "Create a booking",
      description:
        "Books a job — either tied to an existing listing (pass listingId, which also flips that listing's status to 'booked') or a standalone booking with no listing (pass address/city/state instead). The contact is looked up or created by phone. " +
        "Note: unlike the app's own booking form, this does not bump the agent's relationship status or resolve message-send outcomes — those are cosmetic and can be set separately via update_agent if needed. " +
        "The result includes `airspace`, a drone airspace check of the address: if its status is \"controlled\", tell Lukas its `summary` (he needs LAANC or DroneZone authorization before flying there).",
      inputSchema: {
        listingId: z.string().uuid().optional(),
        address: z.string().optional(),
        city: z.string().optional(),
        state: z.string().optional(),
        contactName: z.string().default(""),
        contactPhone: z.string().default(""),
        jobDate: z.string().datetime({ offset: true }).optional().describe("When the shoot is. ISO 8601. Read as UTC when no offset is given — if you are copying a time off a screenshot, an email header, or a chat log, include the local offset (e.g. 2026-09-24T10:50:00-07:00 for Pacific) instead of appending Z, or the record lands hours off."),
        dateTentative: z.boolean().optional().describe("True when the agent has agreed to the job but the day isn't settled (\"I'll let you know when\", \"probably mid-November\"): jobDate is then only a placeholder, or omitted. Set this instead of writing TENTATIVE in the notes; it puts the booking under \"Tentative\" on the Booked page. Set it to false once the day is confirmed."),
        lockboxCode: z.string().optional(),
        notes: z.string().optional().describe("Internal notes — never shown to the client."),
        invoiceNote: z.string().optional().describe("Client-facing note printed on the invoice."),
        lineItems: z.array(lineItemSchema).default([]),
        shooterName: z
          .string()
          .optional()
          .describe("The subcontracted photographer shooting this job instead of Lukas (e.g. a Portland job), by name. One is found or created on the shooters list."),
        shooterPay: z.number().optional().describe("What Lukas agreed to pay that shooter, in whole dollars."),
      },
    },
    async ({ listingId, address, city, state, contactName, contactPhone, jobDate, dateTentative, lockboxCode, notes, invoiceNote, lineItems, shooterName, shooterPay }) => {
      if (!listingId && !city?.trim()) return errorText("Enter at least a city for a booking with no linked listing");

      const contactAgentId =
        contactName.trim() || contactPhone.trim() ? await findOrCreateAgentByPhone(contactPhone, contactName) : null;

      const [booking] = await db
        .insert(bookings)
        .values({
          listingId: listingId ?? null,
          address: listingId ? null : address?.trim() || null,
          city: listingId ? null : city?.trim() || null,
          state: listingId ? null : state?.trim() || null,
          contactAgentId,
          jobDate: jobDate ? new Date(jobDate) : null,
          dateTentative: dateTentative ?? false,
          stage: initialStage(dateTentative ?? false),
          lockboxCode: lockboxCode?.trim() || null,
          notes: notes?.trim() || null,
          invoiceNote: invoiceNote?.trim() || null,
        })
        .returning({ id: bookings.id });
      if (!booking) return errorText("Couldn't create the booking");

      // Credit the outreach that won the job — see attributeBookingToSend.
      await attributeBookingToSend(booking.id, contactAgentId, jobDate ? new Date(jobDate) : new Date());

      const validLineItems: NewBookingLineItem[] = lineItems
        .filter((li) => li.description.trim())
        .map((li) => ({ bookingId: booking.id, description: li.description.trim(), amount: li.amount }));
      if (validLineItems.length > 0) await db.insert(bookingLineItems).values(validLineItems);

      // The subcontracted photographer (Portland jobs), if one was named.
      if (shooterName?.trim()) {
        const shooterResult = await setBookingShooter(booking.id, { name: shooterName, pay: shooterPay ?? null });
        if (shooterResult.error) return errorText(shooterResult.error);
      }

      if (listingId) {
        await db
          .update(listings)
          .set({ status: "booked", statusChangedAt: new Date(), bookingId: booking.id })
          .where(eq(listings.id, listingId));
      }

      // Awaited, unlike the app's form, so the reply can carry the warning.
      await refreshBookingAirspace(booking.id);
      // The booking's map position, for the "Shot one near you" feed: after
      // the reply, so a slow map lookup doesn't hold it up.
      after(() => geocodeBooking(booking.id));
      // A Meta lead who booked: tell Meta (lib/meta.ts).
      after(() => reportBookedForAgent(contactAgentId));

      const joined = await joinedBooking(booking.id);
      return text(joined);
    }
  );

  server.registerTool(
    "update_booking",
    {
      title: "Update a booking",
      description:
        "Edits an existing booking's contact, job date, lockbox code, internal notes, invoice note, line items, or lifecycle stage. Passing lineItems replaces the full set (not a merge/diff) — omit it to leave line items untouched. " +
        "Changing the address re-checks the drone airspace (`airspace` in the result): warn Lukas if it's \"controlled\".",
      inputSchema: {
        id: z.string().uuid(),
        contactName: z.string().optional(),
        contactPhone: z.string().optional(),
        address: z.string().optional(),
        city: z.string().optional(),
        state: z.string().optional(),
        jobDate: z.string().datetime({ offset: true }).nullable().optional().describe("When the shoot is, or null to clear. ISO 8601. Read as UTC when no offset is given — if you are copying a time off a screenshot, an email header, or a chat log, include the local offset (e.g. 2026-09-24T10:50:00-07:00 for Pacific) instead of appending Z, or the record lands hours off."),
        dateTentative: z.boolean().optional().describe("True when the agent has agreed to the job but the day isn't settled (\"I'll let you know when\", \"probably mid-November\"): jobDate is then only a placeholder, or omitted. Set this instead of writing TENTATIVE in the notes; it puts the booking under \"Tentative\" on the Booked page. Set it to false once the day is confirmed. Only affects a booking that hasn't been shot yet."),
        stage: z
          .enum(BOOKING_STAGES)
          .optional()
          .describe(
            "Where the booking is in its lifecycle, one state at a time: " +
              "tentative (agent said yes, day not settled) → scheduled (day set, not shot yet) → " +
              "editing (shot, photos not delivered yet) → invoice_sent (gallery/invoice went out, waiting for payment) → " +
              "completed (PAID — never mark completed while unpaid; Square does it automatically and cash/check/$0 jobs use complete_booking). " +
              "Moving forward stamps the step timestamps; moving back clears the ones it hasn't reached."
          ),
        shot: z.boolean().optional().describe("Shorthand for stage: true moves the booking to \"editing\" (shot, photos still being edited); false steps it back one stage. Prefer `stage`."),
        lockboxCode: z.string().optional(),
        notes: z.string().optional().describe("Internal notes — never shown to the client."),
        invoiceNote: z.string().optional().describe("Client-facing note printed on the invoice."),
        lineItems: z.array(lineItemSchema).optional(),
        shooterName: z
          .string()
          .optional()
          .describe("The subcontracted photographer (Portland jobs), by name — one is found or created. Send \"\" to clear the shooter and their pay."),
        shooterPay: z.number().optional().describe("What Lukas agreed to pay that shooter, in whole dollars."),
        editorCost: z
          .number()
          .nullable()
          .optional()
          .describe("What the photo editor cost for this contracted job, whole dollars (usually 15-18). null = back to the default ($18 for an HDR shooter, $0 flambient)."),
        editorName: z.string().optional().describe("Who edited this contracted job (e.g. \"Pixlmob\"). \"\" clears it."),
      },
    },
    async ({ id, contactName, contactPhone, address, city, state, jobDate, dateTentative, stage, shot, lockboxCode, notes, invoiceNote, lineItems, shooterName, shooterPay, editorCost, editorName }) => {
      const [existing] = await db.select().from(bookings).where(eq(bookings.id, id));
      if (!existing) return errorText("No booking with that id");

      const patch: Partial<typeof bookings.$inferInsert> = {};
      if (address !== undefined) patch.address = address.trim() || null;
      if (city !== undefined) patch.city = city.trim() || null;
      if (state !== undefined) patch.state = state.trim() || null;
      if (jobDate !== undefined) patch.jobDate = jobDate ? new Date(jobDate) : null;
      if (lockboxCode !== undefined) patch.lockboxCode = lockboxCode.trim() || null;
      if (notes !== undefined) patch.notes = notes.trim() || null;
      if (invoiceNote !== undefined) patch.invoiceNote = invoiceNote.trim() || null;
      if (contactName !== undefined || contactPhone !== undefined) {
        const name = contactName ?? "";
        const phone = contactPhone ?? "";
        patch.contactAgentId = name.trim() || phone.trim() ? await findOrCreateAgentByPhone(phone, name) : null;
      }

      if (Object.keys(patch).length > 0) {
        await db.update(bookings).set(patch).where(eq(bookings.id, id));
      }

      if (lineItems !== undefined) {
        await db.delete(bookingLineItems).where(eq(bookingLineItems.bookingId, id));
        const validLineItems: NewBookingLineItem[] = lineItems
          .filter((li) => li.description.trim())
          .map((li) => ({ bookingId: id, description: li.description.trim(), amount: li.amount }));
        if (validLineItems.length > 0) await db.insert(bookingLineItems).values(validLineItems);
      }

      // Stage moves go through lib/bookingStage, the only writer of stage and
      // the step timestamps: the tentative flag flips tentative ⇄ scheduled
      // while the job is still to shoot, and `stage` sets the state outright.
      if (dateTentative !== undefined) await applyDateTentative(id, dateTentative);
      if (shot !== undefined) {
        if (shot) await setBookingStage(id, "editing");
        else await reopenBookingStage(id);
      }
      if (stage !== undefined) await setBookingStage(id, stage);

      // The shooter (Portland jobs): a name attaches or changes them, "" clears
      // them and their pay. A bare shooterPay keeps the shooter already on file.
      if (shooterName !== undefined || shooterPay !== undefined) {
        let name = shooterName;
        if (name === undefined) {
          const [currentShooter] = existing.shooterId
            ? await db.select({ name: shooters.name }).from(shooters).where(eq(shooters.id, existing.shooterId))
            : [];
          name = currentShooter?.name ?? "";
        }
        if (!name.trim()) {
          if (shooterPay !== undefined) return errorText("Set a shooter name too");
          const cleared = await setBookingShooter(id, null);
          if (cleared.error) return errorText(cleared.error);
        } else {
          const pay = shooterPay === undefined ? (existing.shooterPay ?? null) : shooterPay;
          const saved = await setBookingShooter(id, { name, pay });
          if (saved.error) return errorText(saved.error);
        }
      }

      if (editorCost !== undefined || editorName !== undefined) {
        const editorResult = await setBookingEditor(id, { cost: editorCost, name: editorName });
        if (editorResult.error) return errorText(editorResult.error);
      }

      // A no-op unless the address changed.
      if (address !== undefined || city !== undefined || state !== undefined) await refreshBookingAirspace(id);

      const joined = await joinedBooking(id);
      return text(joined);
    }
  );

  server.registerTool(
    "complete_booking",
    {
      title: "Mark a booking paid (completed)",
      description:
        "Marks the job paid: moves the booking to \"completed\", the final stage, stamping completedAt and paidAt to now. Use it for cash, check, Venmo or $0 jobs — a Square payment marks it automatically. Never do this while the money is still owed. Optionally records the job's editing/shooting/logistics hours. Drive time, miles and costs aren't recorded here: they come from the job's trips and expenses on the Finances page.",
      inputSchema: {
        id: z.string().uuid(),
        editingHours: z.number().min(0).optional(),
        shootingHours: z.number().min(0).optional(),
        logisticsHours: z.number().min(0).optional(),
      },
    },
    async ({ id, ...completion }) => {
      const updated = await setBookingStage(id, "completed", completion);
      if (!updated) return errorText("No booking with that id");
      return text(updated);
    }
  );

  server.registerTool(
    "mark_shooter_paid",
    {
      title: "Mark a shooter paid (or unpaid)",
      description:
        "Logs what Lukas agreed to pay the subcontracted photographer on a booking as a Subcontractors expense on that job, or removes the expense again with paid: false. Paying needs a shooter and their pay set first. The expense takes the pay off the job's profit and onto that shooter's year total for the 1099-NEC.",
      inputSchema: {
        id: z.string().uuid(),
        paid: z.boolean().describe("true = pay them now (logs the expense), false = remove the payment and mark them unpaid again"),
      },
    },
    async ({ id, paid }) => {
      const result = await setShooterPaid(id, paid);
      if (result.error) return errorText(result.error);
      const joined = await joinedBooking(id);
      return text(joined);
    }
  );

  server.registerTool(
    "mark_editor_paid",
    {
      title: "Mark a booking's photo editor paid (or unpaid)",
      description:
        "Like mark_shooter_paid, for the photo editor on a contracted job: via \"expense\" (default) logs the editor's cost (recorded, else $18 for an HDR shooter) as a Subcontractors expense on that job. via \"balance\" records a payment from the prepaid Pixlmob balance (exact amountCents, optional editorName and Pixlmob order reference) with NO expense, since the balance top-ups are the expenses; the cost still comes off the job's real revenue/profit. paid: false undoes either.",
      inputSchema: {
        id: z.string().uuid(),
        paid: z.boolean().describe("true = mark paid, false = undo"),
        via: z.enum(["expense", "balance"]).optional().describe("expense (default) logs an expense; balance = paid from the Pixlmob balance, no expense"),
        amountCents: z.number().int().positive().optional().describe("balance only: exact amount charged in cents, e.g. 402"),
        editorName: z.string().optional().describe("balance only: the editor's name, e.g. Pixlmob"),
        reference: z.string().optional().describe("balance only: the Pixlmob order id"),
      },
    },
    async ({ id, paid, via, amountCents, editorName, reference }) => {
      const result = await setEditorPaid(id, paid, { via, amountCents, editorName, reference });
      if (result.error) return errorText(result.error);
      return text(await joinedBooking(id));
    }
  );

  server.registerTool(
    "reopen_booking",
    {
      title: "Reopen a booking (back one stage)",
      description:
        "Steps a booking back one stage: completed (paid) → invoice_sent (waiting for payment) → editing (shot) → scheduled/tentative (upcoming), clearing the timestamps of the step it left.",
      inputSchema: { id: z.string().uuid() },
    },
    async ({ id }) => {
      const updated = await reopenBookingStage(id);
      if (!updated) return errorText("No booking with that id");
      return text(updated);
    }
  );
}
