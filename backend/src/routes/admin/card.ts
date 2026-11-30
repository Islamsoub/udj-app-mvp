import { Router, Request, Response, NextFunction } from 'express';
import { AdminRole, Prisma } from '@prisma/client';
import prisma from '../../utils/prisma';
import adminAuth from '../../middleware/adminAuth';
import { rbac, facultyScopeWhere } from '../../middleware/rbac';
import { verifyCard } from '../../utils/studentCard';

/**
 * POST /admin/card/verify — the admin portal's scanner ("Vérifier une carte").
 *
 * Same check as the public /verify/card, with two differences:
 *  - a suspended or graduated student's card names the student and the
 *    status (the public check only says "not valid");
 *  - `studentId`, for the portal's link to the record, is returned only to a
 *    role that can open student records (as GET /admin/students/:id), and for
 *    a faculty admin only within their faculty — decided by a scoped query,
 *    not by filtering the answer.
 * Open to every role: whether a card is valid is not a secret.
 */
const router = Router();

const CAN_OPEN_STUDENTS: AdminRole[] = [AdminRole.SUPER_ADMIN, AdminRole.REGISTRAR, AdminRole.FACULTY_ADMIN];

router.post(
  '/verify',
  adminAuth,
  rbac(AdminRole.SUPER_ADMIN, AdminRole.FACULTY_ADMIN, AdminRole.REGISTRAR, AdminRole.NEWS_EDITOR),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      res.setHeader('Cache-Control', 'private, no-store');
      const { verdict, holder } = await verifyCard(req.body?.code, { revealInactive: true });

      let studentId: string | null = null;
      if (holder && req.admin && CAN_OPEN_STUDENTS.includes(req.admin.role as AdminRole)) {
        const inScope = await prisma.student.count({
          where: {
            id: holder.id,
            ...(facultyScopeWhere(req, ['programme']) as Prisma.StudentWhereInput),
          },
        });
        if (inScope === 1) studentId = holder.id;
      }

      res.status(200).json({ ...verdict, studentId });
    } catch (err) {
      next(err);
    }
  }
);

export default router;
