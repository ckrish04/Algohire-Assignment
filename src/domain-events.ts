export type DomainEventHandlerName = "aggregate-committed" | "result-read-model";

type EventDefinition = {
  versions: Readonly<Record<number, DomainEventHandlerName>>;
};

const eventDefinitions: Record<string, EventDefinition> = {
  "admit-card.requested": { versions: { 1: "aggregate-committed" } },
  "admit-card.generated": { versions: { 1: "aggregate-committed" } },
  "admit-card.failed": { versions: { 1: "aggregate-committed" } },
  "admit-card.invalidated": { versions: { 1: "aggregate-committed" } },
  "applicant.photo-updated": { versions: { 1: "aggregate-committed" } },
  "sheet.uploaded": { versions: { 1: "aggregate-committed" } },
  "attendance.reconciled": { versions: { 1: "aggregate-committed" } },
  "sheet.reviewed": { versions: { 1: "aggregate-committed" } },
  "answer-key.saved": { versions: { 1: "aggregate-committed" } },
  "normalization.version-created": { versions: { 1: "aggregate-committed" } },
  "scoring.completed": { versions: { 1: "aggregate-committed" } },
  "result.schedule-set": { versions: { 1: "aggregate-committed" } },
  "result.published": { versions: { 1: "result-read-model" } },
  "result.revised": { versions: { 1: "result-read-model" } },
  "notification.delivered": { versions: { 1: "aggregate-committed" } },
  "notification.failed": { versions: { 1: "aggregate-committed" } },
  "department.delivery-failed": { versions: { 1: "aggregate-committed" } },
  "department.delivery-succeeded": { versions: { 1: "aggregate-committed" } },
  "centre.saved": { versions: { 1: "aggregate-committed" } },
  "allocation.completed": { versions: { 1: "aggregate-committed" } },
  "application.created": { versions: { 1: "aggregate-committed" } },
  "payment.confirmed": { versions: { 1: "aggregate-committed" } },
  "objection.fee-paid": { versions: { 1: "aggregate-committed" } },
  "objection.refunded": { versions: { 1: "aggregate-committed" } },
  "objection.rejected": { versions: { 1: "aggregate-committed" } }
};

export function resolveDomainEventHandler(eventType: string, eventVersion: number): DomainEventHandlerName {
  const definition = eventDefinitions[eventType];
  if (!definition) throw new Error(`unsupported domain event type: ${eventType}`);
  const handler = definition.versions[eventVersion];
  if (!handler) throw new Error(`unsupported ${eventType} event version: ${eventVersion}`);
  return handler;
}

export async function dispatchDomainEvent(
  handler: DomainEventHandlerName,
  rebuildCurrentResultReadModel: () => Promise<void>
) {
  if (handler === "result-read-model") await rebuildCurrentResultReadModel();
}
