/**
 * In-app notifications to a farm's owner and the admins (cameras, security
 * events, drone missions). Urgent messages also reach admins by email/SMS
 * (when configured) through notifyAllAdminsUrgent.
 */
import { NotificationType, RelatedEntityType } from '@prisma/client';
import { prisma } from '../lib/prisma';
import logger from '../config/logger';
import { notifyAllAdminsUrgent } from '../utils/notificationService';

export interface FarmMessage {
  type: NotificationType;
  title: string;
  message: string;
  entity: RelatedEntityType;
  related_id: string;
}

export async function notifyFarmOwnerAndAdmins(
  farm: { farmer_id: string } | null,
  msg: FarmMessage,
  opts: { urgent?: boolean; owner?: boolean; admins?: boolean } = {}
): Promise<void> {
  const { urgent = false, owner = true, admins = true } = opts;
  try {
    const recipients = new Set<string>();
    if (owner && farm) recipients.add(farm.farmer_id);
    if (admins && !urgent) {
      const rows = await prisma.user.findMany({ where: { role: 'admin', status: 'active' }, select: { id: true } });
      rows.forEach((a) => recipients.add(a.id));
    }
    if (recipients.size) {
      await prisma.notification.createMany({
        data: [...recipients].map((recipient_id) => ({
          recipient_id,
          type: msg.type,
          title: msg.title,
          message: msg.message,
          related_entity_id: msg.related_id,
          related_entity_type: msg.entity,
        })),
      });
    }
    if (admins && urgent) await notifyAllAdminsUrgent(msg.title, msg.message, msg.related_id);
  } catch (error) {
    logger.error(`Notification failed (${msg.title}): ${error}`);
  }
}
