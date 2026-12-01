import { getGlobalPrisma } from '../../infrastructure/prisma.js';
import type { DataGovernanceDto, SupportTicketDto } from './control_plane.service.js';

/**
 * Storage for support tickets and privacy requests, both of which customers create themselves.
 *
 * With a database connected, PostgreSQL is the only copy: every read and write goes to it, so nothing is lost on a
 * restart and several server instances agree. A failed write throws, so nobody is told something was saved when it
 * was not. Without a database (local development and tests) the records live in memory.
 */

const memoryTickets = new Map<string, SupportTicketDto>();
const memoryGovernance = new Map<string, DataGovernanceDto>();

const MAX_ROWS = 500;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Cuts a value to the size of its database column. */
const fit = (value: string, max: number) => value.slice(0, max);

export type TicketMessage = SupportTicketDto['messages'][number];
export type TicketChanges = Partial<Pick<SupportTicketDto, 'status' | 'priority' | 'assignedAgent'>>;

const withMessages = { messages: { orderBy: { createdAt: 'asc' as const } } };

function toTicket(row: any): SupportTicketDto {
  return {
    id: row.id,
    tenantId: row.tenantId ?? undefined,
    requesterName: row.requesterName,
    requesterEmail: row.requesterEmail,
    subject: row.subject,
    category: row.category,
    priority: row.priority,
    status: row.status,
    assignedAgent: row.assignedAgent ?? undefined,
    relatedJobId: row.relatedJobId ?? undefined,
    messages: row.messages.map((m: any) => ({
      id: m.id,
      sender: m.sender,
      senderRole: m.senderRole,
      body: m.body,
      internal: m.internal,
      createdAt: m.createdAt.toISOString(),
    })),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

const toMessageRow = (m: TicketMessage) => ({
  id: m.id,
  sender: fit(m.sender, 128),
  senderRole: fit(m.senderRole, 64),
  body: m.body,
  internal: m.internal,
  createdAt: new Date(m.createdAt),
});

export const ticketStore = {
  /** Newest first. `requester` narrows the list to one person's tickets, plus their shop's if they have one. */
  async list(requester?: { email: string; tenantId?: string }): Promise<SupportTicketDto[]> {
    const prisma = getGlobalPrisma();
    if (prisma) {
      const rows = await prisma.supportTicket.findMany({
        where: requester
          ? {
              OR: [
                { requesterEmail: { equals: requester.email, mode: 'insensitive' } },
                // Prisma treats `tenantId: undefined` as "any tenant", so the clause is left out entirely.
                ...(requester.tenantId ? [{ tenantId: requester.tenantId }] : []),
              ],
            }
          : undefined,
        include: withMessages,
        orderBy: { createdAt: 'desc' },
        take: MAX_ROWS,
      });
      return rows.map(toTicket);
    }
    const all = Array.from(memoryTickets.values()).reverse();
    if (!requester) return all;
    const email = requester.email.toLowerCase();
    return all.filter(
      (t) => t.requesterEmail.toLowerCase() === email || (Boolean(requester.tenantId) && t.tenantId === requester.tenantId),
    );
  },

  async create(ticket: SupportTicketDto): Promise<SupportTicketDto> {
    const prisma = getGlobalPrisma();
    if (!prisma) {
      memoryTickets.set(ticket.id, ticket);
      return ticket;
    }
    const row = await prisma.supportTicket.create({
      data: {
        id: ticket.id,
        tenantId: ticket.tenantId ?? null,
        requesterName: fit(ticket.requesterName, 128),
        requesterEmail: fit(ticket.requesterEmail, 255),
        subject: fit(ticket.subject, 255),
        category: fit(ticket.category, 64),
        priority: ticket.priority,
        status: ticket.status,
        createdAt: new Date(ticket.createdAt),
        updatedAt: new Date(ticket.updatedAt),
        messages: { create: ticket.messages.map(toMessageRow) },
      },
      include: withMessages,
    });
    return toTicket(row);
  },

  /** Applies field changes and/or adds a reply in one write. Returns null when the ticket does not exist. */
  async update(id: string, changes: TicketChanges, reply?: TicketMessage): Promise<SupportTicketDto | null> {
    const updatedAt = new Date();
    const prisma = getGlobalPrisma();
    if (!prisma) {
      const ticket = memoryTickets.get(id);
      if (!ticket) return null;
      Object.assign(ticket, changes, { updatedAt: updatedAt.toISOString() });
      if (reply) ticket.messages.push(reply);
      return ticket;
    }
    if (!(await prisma.supportTicket.findUnique({ where: { id }, select: { id: true } }))) return null;
    const row = await prisma.supportTicket.update({
      where: { id },
      data: { ...changes, updatedAt, ...(reply ? { messages: { create: toMessageRow(reply) } } : {}) },
      include: withMessages,
    });
    return toTicket(row);
  },
};

function toGovernance(row: any): DataGovernanceDto {
  return {
    id: row.id,
    tenantId: row.tenantId ?? undefined,
    type: row.type,
    requester: row.requester,
    status: row.status,
    retentionDeadline: row.retentionDeadline.toISOString(),
    createdAt: row.createdAt.toISOString(),
  };
}

export const governanceStore = {
  async list(): Promise<DataGovernanceDto[]> {
    const prisma = getGlobalPrisma();
    if (!prisma) return Array.from(memoryGovernance.values()).reverse();
    const rows = await prisma.dataGovernanceRequest.findMany({ orderBy: { createdAt: 'desc' }, take: MAX_ROWS });
    return rows.map(toGovernance);
  },

  async create(request: DataGovernanceDto): Promise<DataGovernanceDto> {
    const prisma = getGlobalPrisma();
    if (!prisma) {
      memoryGovernance.set(request.id, request);
      return request;
    }
    const row = await prisma.dataGovernanceRequest.create({
      data: {
        ...request,
        requester: fit(request.requester, 255),
        retentionDeadline: new Date(request.retentionDeadline),
        createdAt: new Date(request.createdAt),
      },
    });
    return toGovernance(row);
  },

  async setStatus(id: string, status: DataGovernanceDto['status']): Promise<DataGovernanceDto | null> {
    const prisma = getGlobalPrisma();
    if (!prisma) {
      const request = memoryGovernance.get(id);
      if (!request) return null;
      request.status = status;
      return request;
    }
    // The id column is a UUID; PostgreSQL rejects anything else with an error rather than "not found".
    if (!UUID.test(id)) return null;
    if (!(await prisma.dataGovernanceRequest.findUnique({ where: { id }, select: { id: true } }))) return null;
    return toGovernance(await prisma.dataGovernanceRequest.update({ where: { id }, data: { status } }));
  },
};
