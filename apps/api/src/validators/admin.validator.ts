import { z } from '@hono/zod-openapi';

export const AdminMeResponseSchema = z
  .object({
    userId: z.string().uuid().openapi({ example: '00000000-0000-0000-0000-000000000000' }),
    grantedAt: z.string().datetime().openapi({ example: '2026-04-20T10:30:00Z' }),
    assuranceLevel: z.literal('aal2').openapi({ example: 'aal2' }),
  })
  .openapi('AdminMeResponse', {
    description:
      'The calling platform administrator: their user id, when the platform admin capability ' +
      'was granted, and the assurance level of the session (always aal2, the gate admits ' +
      'nothing else). Never carries an email, the grant operator or the list of admins.',
  });

export type AdminMeResponse = z.infer<typeof AdminMeResponseSchema>;
