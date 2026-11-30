import { Router, Request, Response, NextFunction } from 'express';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import { z } from 'zod';
import prisma from '../utils/prisma';
import { env } from '../utils/env';
import { authLoginLimiter, authRefreshLimiter } from '../middleware/rateLimiter';
import authMiddleware from '../middleware/auth';
import { hashToken } from '../utils/hash';
import {
  STUDENT_SESSION_INCLUDE,
  newRefreshToken,
  signStudentAccessToken,
  studentSessionView,
} from '../utils/studentSession';
import { PASSWORD_MAX } from '../utils/passwordPolicy';

const router = Router();

// Pre-computed bcrypt hash (cost 12) used to equalize response time when an
// account is not found, so login timing can't be used to enumerate accounts.
const DUMMY_HASH = '$2b$12$LJ3m4ys3Lf0YOm/.0RqRC.6TYnKLkRFMGpdVHw1P6W5yBxJvzNDtC';

// Limiters are attached per route rather than router-wide: /refresh is hit by
// every cold start and must not share the tight login budget.
const loginSchema = z.object({
  studentId: z.string().min(1).max(20).trim(),
  // The longest password a student can set (PATCH /student/password), so a
  // password set there can always be used here.
  password: z.string().min(1).max(PASSWORD_MAX),
});

const refreshSchema = z.object({
  refreshToken: z.string().uuid(),
});

const logoutSchema = z.object({
  refreshToken: z.string().uuid(),
});

router.post('/login', authLoginLimiter, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Student ID and password are required' });
      return;
    }

    const { studentId, password } = parsed.data;

    const student = await prisma.student.findFirst({
      where: {
        studentIdDisplay: {
          equals: studentId.trim(),
          mode: 'insensitive',
        },
      },
      include: STUDENT_SESSION_INCLUDE,
    });

    if (!student) {
      // Equalize timing vs. the found-account path (which runs bcrypt.compare).
      await bcrypt.compare(password, DUMMY_HASH);
      res.status(401).json({ error: 'Invalid credentials' });
      return;
    }

    const now = new Date();

    if (student.lockedUntil) {
      if (student.lockedUntil > now) {
        res.status(423).json({ error: 'Account locked', lockedUntil: student.lockedUntil });
        return;
      }
      await prisma.student.update({
        where: { id: student.id },
        data: { lockedUntil: null, failedLoginAttempts: 0 },
      });
      student.lockedUntil = null;
      student.failedLoginAttempts = 0;
    }

    const passwordValid = await bcrypt.compare(password, student.passwordHash);

    if (!passwordValid) {
      const newAttempts = student.failedLoginAttempts + 1;
      const updateData: { failedLoginAttempts: number; lockedUntil?: Date } = {
        failedLoginAttempts: newAttempts,
      };

      if (newAttempts >= 3) {
        updateData.lockedUntil = new Date(now.getTime() + 5 * 60 * 1000);
      }

      await prisma.student.update({
        where: { id: student.id },
        data: updateData,
      });

      // The attempt that locks the account answers as locked, with the time it
      // unlocks — the same 423 a further attempt would get. Answering 401 with
      // "0 attempts left" here told the student nothing about the lock, and
      // the countdown only appeared on a fourth try.
      if (updateData.lockedUntil) {
        res.status(423).json({ error: 'Account locked', lockedUntil: updateData.lockedUntil });
        return;
      }

      res.status(401).json({ error: 'Invalid credentials', attemptsLeft: 3 - newAttempts });
      return;
    }

    // Correct password, but the account must still be active. Checked after
    // the password so a wrong password on a suspended account can't be told
    // apart from a wrong password on an active one.
    if (student.status !== 'ACTIVE') {
      res.status(403).json({ error: 'Account suspended or inactive' });
      return;
    }

    await prisma.student.update({
      where: { id: student.id },
      data: { failedLoginAttempts: 0, lockedUntil: null },
    });

    const accessToken = signStudentAccessToken(student.id);
    const refresh = newRefreshToken(student.id, req.headers['user-agent'], now);
    await prisma.refreshToken.create({ data: refresh.data });

    res.status(200).json({
      accessToken,
      refreshToken: refresh.plain,
      student: studentSessionView(student),
    });
  } catch (err) {
    next(err);
  }
});

router.post('/refresh', authRefreshLimiter, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = refreshSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Refresh token required' });
      return;
    }

    const { refreshToken } = parsed.data;
    const tokenHash = hashToken(refreshToken);
    const now = new Date();

    const storedToken = await prisma.refreshToken.findFirst({
      where: {
        tokenHash,
        isRevoked: false,
        expiresAt: { gt: now },
      },
    });

    if (!storedToken) {
      res.status(401).json({ error: 'Invalid refresh token' });
      return;
    }

    // Checked before the rotation below, so a suspended student's token is
    // neither revoked nor replaced — nothing is issued to an inactive account.
    const student = await prisma.student.findUnique({
      where: { id: storedToken.studentId },
      select: { status: true },
    });

    if (!student || student.status !== 'ACTIVE') {
      res.status(403).json({ error: 'Account suspended or inactive' });
      return;
    }

    // Claim the token: revoke it only if it is still live, in one statement.
    // The check above and this write used to be separate, so two refreshes
    // sent at once with the same token both passed the check and both got a
    // new token pair — one stolen refresh token turned into two sessions. The
    // database serialises this update, so exactly one caller sees count 1.
    const claimed = await prisma.refreshToken.updateMany({
      where: { id: storedToken.id, isRevoked: false },
      data: { isRevoked: true },
    });
    if (claimed.count !== 1) {
      res.status(401).json({ error: 'Invalid refresh token' });
      return;
    }

    const accessToken = jwt.sign(
      { studentId: storedToken.studentId, type: 'access' },
      env.JWT_SECRET,
      { expiresIn: '15m' }
    );

    const newPlainRefreshToken = crypto.randomUUID();
    const newTokenHash = hashToken(newPlainRefreshToken);
    const expiresAt = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);

    await prisma.refreshToken.create({
      data: {
        studentId: storedToken.studentId,
        tokenHash: newTokenHash,
        deviceName: storedToken.deviceName,
        issuedAt: now,
        expiresAt,
        isRevoked: false,
      },
    });

    res.status(200).json({
      accessToken,
      refreshToken: newPlainRefreshToken,
    });
  } catch (err) {
    next(err);
  }
});

router.post('/logout', authMiddleware, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = logoutSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Refresh token required' });
      return;
    }

    const { refreshToken } = parsed.data;
    const tokenHash = hashToken(refreshToken);

    const storedToken = await prisma.refreshToken.findFirst({
      where: {
        tokenHash,
        studentId: req.studentId,
        isRevoked: false,
      },
    });

    if (!storedToken) {
      res.status(404).json({ error: 'Token not found' });
      return;
    }

    await prisma.refreshToken.update({
      where: { id: storedToken.id },
      data: { isRevoked: true },
    });

    res.status(204).send();
  } catch (err) {
    next(err);
  }
});

export default router;
