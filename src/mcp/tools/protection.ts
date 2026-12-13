import { z } from 'zod';
import { getPositionProtections } from '../../db/queries';
import { closeProtection } from '../../services/trading';

const protectionsSchema = z.object({
  userId: z.string().uuid(),
  status: z.enum(['pending_entry', 'active', 'triggered', 'cancelled', 'completed']).optional(),
}).strict();
const closeSchema = z.object({ userId: z.string().uuid(), protectionId: z.string().uuid() }).strict();

export async function get_protections(params: z.infer<typeof protectionsSchema>) {
  const { userId, status } = protectionsSchema.parse(params);
  const protections = await getPositionProtections(userId, status);
  return { protections, total: protections.length };
}

export async function close_protection(params: z.infer<typeof closeSchema>) {
  const { userId, protectionId } = closeSchema.parse(params);
  return closeProtection(userId, protectionId);
}
