import { graphql } from "@keystone-6/core";
import type { Context } from ".keystone/types";
import { permissions } from "../access";
import { evidenceHash, requireActorPractice, validIdempotencyKey } from "../workflowAuth";
import { serializableWorkflow } from "./serializableWorkflow";
import { resolveAuthorizedClient } from "./bookAppointment";

type Result = { success: boolean; clientId: string | null; error: string | null };
const SAFE = new Set([
  "This visit already belongs to a client",
  "This visit has no guest contact to make a client from",
  "That email belongs to a staff account. Book the visit again under the client's own email",
  "Appointment not found",
  "A valid request key is required",
  "Scheduling access is required",
]);

function guestContact(metadata: unknown) {
  const guest = metadata && typeof metadata === "object" ? (metadata as Record<string, any>).guest : null;
  const name = typeof guest?.name === "string" ? guest.name.trim().slice(0, 120) : "";
  const email = typeof guest?.email === "string" ? guest.email.trim().toLowerCase().slice(0, 254) : "";
  const phone = typeof guest?.phone === "string" ? guest.phone.trim().slice(0, 40) : "";
  return name && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? { name, email, phone } : null;
}

/**
 * A storefront guest request has no client record, so nothing clinical can be recorded on it.
 * Staff who can schedule turn the guest's own contact into a client (or the existing client with
 * that email) and attach this one visit, the same way the front desk books a new client.
 */
export async function createClientFromGuestVisitTransaction(context: Context, args: { appointmentId: string; idempotencyKey: string }): Promise<Result> {
  let actor;
  try { actor = requireActorPractice(context, permissions.canSchedule, "Scheduling access is required"); } catch { return { success: false, clientId: null, error: "Scheduling access is required" }; }
  if (!validIdempotencyKey(args.idempotencyKey)) return { success: false, clientId: null, error: "A valid request key is required" };
  try {
    return await serializableWorkflow(context, "medspa-appointment-transition", [`appointment:${args.appointmentId}`], async (tx) => {
      const sudo = tx.sudo();
      const appointment = await sudo.query.Appointment.findOne({ where: { id: args.appointmentId }, query: "id practice { id } location { id } revision metadata client { id }" });
      if (!appointment || appointment.practice?.id !== actor.practiceId) throw new Error("Appointment not found");
      const prior = (await sudo.query.AuditEvent.findMany({ where: { practice: { id: { equals: actor.practiceId } }, action: { equals: "appointment.guest_client_attached.v1" }, correlationId: { equals: args.idempotencyKey } }, take: 1, query: "resourceId evidence" }))[0];
      if (prior && prior.resourceId === appointment.id) return { success: true, clientId: String((prior.evidence as any)?.clientId || appointment.client?.id || ""), error: null };
      if (appointment.client?.id) throw new Error("This visit already belongs to a client");
      const contact = guestContact(appointment.metadata);
      if (!contact) throw new Error("This visit has no guest contact to make a client from");
      const sameEmail = (await sudo.query.User.findMany({ where: { email: { equals: contact.email }, practice: { id: { equals: actor.practiceId } } }, take: 1, query: "id role { id } providerProfile { id }" }))[0];
      if (sameEmail && (sameEmail.role?.id || sameEmail.providerProfile?.id)) throw new Error("That email belongs to a staff account. Book the visit again under the client's own email");
      const client = await resolveAuthorizedClient(sudo, contact, undefined, true, actor.practiceId, tx);
      if (!client?.id) throw new Error("The client record could not be created");
      const metadata = appointment.metadata && typeof appointment.metadata === "object" ? appointment.metadata as Record<string, any> : {};
      await sudo.query.Appointment.updateOne({
        where: { id: appointment.id },
        data: { client: { connect: { id: client.id } }, revision: Number(appointment.revision || 1) + 1, metadata: { ...metadata, guestClientAttached: { clientId: client.id, actorId: actor.actorId, at: new Date().toISOString() } } },
        query: "id",
      });
      const occurredAt = new Date().toISOString();
      const evidence = { appointmentId: appointment.id, clientId: client.id, reusedExistingClient: Boolean(sameEmail), actorId: actor.actorId, occurredAt };
      await sudo.query.AuditEvent.createOne({ data: { practice: { connect: { id: actor.practiceId } }, location: appointment.location?.id ? { connect: { id: appointment.location.id } } : undefined, actor: { connect: { id: actor.actorId } }, action: "appointment.guest_client_attached.v1", resourceType: "Appointment", resourceId: appointment.id, correlationId: args.idempotencyKey, evidence, evidenceHash: evidenceHash(evidence), occurredAt }, query: "id" });
      return { success: true, clientId: client.id, error: null };
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    return { success: false, clientId: null, error: SAFE.has(message) ? message : "The client record could not be created. Nothing was changed." };
  }
}

const ResultType = graphql.object<Result>()({
  name: "GuestVisitClientResult",
  fields: {
    success: graphql.field({ type: graphql.nonNull(graphql.Boolean) }),
    clientId: graphql.field({ type: graphql.ID }),
    error: graphql.field({ type: graphql.String }),
  },
});

export const createClientFromGuestVisit = graphql.field({
  type: ResultType,
  args: { appointmentId: graphql.arg({ type: graphql.nonNull(graphql.ID) }), idempotencyKey: graphql.arg({ type: graphql.nonNull(graphql.String) }) },
  resolve(_source, args, context: Context) { return createClientFromGuestVisitTransaction(context, args); },
});
