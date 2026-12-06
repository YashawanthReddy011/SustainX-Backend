import { Router } from "express";
import { z } from "zod";

import { auth, optionalAuth, requireRole } from "../middleware/auth";
import { validate } from "../middleware/validate";
import {
  createActivity,
  listActivities,
  myActivities,
} from "../controllers/activity.controller";
import { reviewActivity } from "../controllers/platform.controller";
import { getActivityById } from "../controllers/apiV1.controller";

const router = Router();
const safeHttpUrl = z.string().url().refine((value) => {
  try { return ["http:", "https:"].includes(new URL(value).protocol); }
  catch { return false; }
}, "URL must use HTTP or HTTPS.");

const schema = z.object({
  title: z.string().min(3),
  description: z.string().min(10),
  location: z.string().min(2),
  evidenceUrl: safeHttpUrl.optional().or(z.literal("")),
  evidenceUrls: z.array(safeHttpUrl).max(5).optional(),
  measurableResult: z.string().trim().max(1000).optional(),
  completionDate: z.string().datetime().optional(),
  completedTaskIds: z.array(z.string().trim().min(1).max(100)).max(30).optional(),
  quantity: z.number().int().positive(),
  sdgId: z.number().int().min(1).max(17),
  challengeId: z.string().optional(),
  category: z.string().max(80).optional(),
  latitude: z.number().min(-90).max(90).optional(),
  longitude: z.number().min(-180).max(180).optional(),
  projectId: z.string().optional(),
});

const reviewSchema = z.object({
  status: z.enum(["VERIFIED", "REJECTED"]),
  reviewNote: z.string().max(1000).optional(),
});

router.get("/", optionalAuth, listActivities);

router.get("/mine", auth, myActivities);
router.get("/:id", auth, getActivityById);

router.post("/", auth, validate(schema), createActivity);
router.patch("/:id/review", auth, requireRole("ADMIN"), validate(reviewSchema), reviewActivity);

export default router;
