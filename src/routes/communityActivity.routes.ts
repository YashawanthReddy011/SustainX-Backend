import { Router } from "express";
import { z } from "zod";
import { auth, optionalAuth, requireRole } from "../middleware/auth";
import { validate } from "../middleware/validate";
import { getCommunityActivity, getCommunityActivityStats, listAdminCommunityActivities, listCommunityActivities, listCommunityActivityRegistrations, listMyCommunityRegistrations, markCommunityActivityAttendance, registerForCommunityActivity, reviewCommunityActivityEvidence, saveCommunityActivity, submitCommunityActivityEvidence, updateCommunityActivity } from "../controllers/communityActivity.controller";

const router = Router();
const sdgNumbers = z.array(z.number().int().min(1).max(17)).max(17).refine((items) => new Set(items).size === items.length, "SDG numbers must be unique.");
const safeUrl = z.string().url().refine((value) => ["http:", "https:"].includes(new URL(value).protocol), "URL must use HTTP or HTTPS.");
const activityInput = z.object({
	title: z.string().trim().min(3).max(150), description: z.string().trim().min(10).max(3000),
	sdgNumbers: sdgNumbers.default([]), location: z.string().trim().min(2).max(180),
	relatedProjectIds: z.array(z.string().trim().min(1).max(120)).max(50).optional(), relatedChallengeIds: z.array(z.string().trim().min(1).max(120)).max(50).optional(),
	eventDate: z.string().datetime(), registrationDeadline: z.string().datetime(),
	maxParticipants: z.number().int().positive().max(10000).nullable().optional(),
	requiredMaterials: z.array(z.string().trim().min(1).max(100)).max(30).optional(),
	safetyInstructions: z.array(z.string().trim().min(1).max(500)).max(30).optional(),
	coverImageUrl: safeUrl.optional().or(z.literal("")), organizerName: z.string().trim().max(120).optional(),
	rewardPoints: z.number().int().min(0).max(10000).optional(), status: z.enum(["DRAFT", "PUBLISHED", "ONGOING", "COMPLETED", "CANCELLED"]).optional(),
});

router.get("/", optionalAuth, listCommunityActivities);
router.get("/stats", optionalAuth, getCommunityActivityStats);
router.get("/my", auth, requireRole("STUDENT"), listMyCommunityRegistrations);
router.get("/admin/stats", auth, requireRole("ADMIN"), getCommunityActivityStats);
router.get("/admin", auth, requireRole("ADMIN"), listAdminCommunityActivities);
router.get("/admin/registrations", auth, requireRole("ADMIN"), listCommunityActivityRegistrations);
router.patch("/admin/registrations/:registrationId/attendance", auth, requireRole("ADMIN"), markCommunityActivityAttendance);
router.post("/admin", auth, requireRole("ADMIN"), validate(activityInput), saveCommunityActivity);
router.patch("/admin/:id", auth, requireRole("ADMIN"), validate(activityInput.partial().refine((input) => Object.keys(input).length > 0, "Provide activity fields to update.")), updateCommunityActivity);
router.patch("/admin/:id/status", auth, requireRole("ADMIN"), validate(z.object({ status: z.enum(["DRAFT", "PUBLISHED", "ONGOING", "COMPLETED", "CANCELLED"]) })), updateCommunityActivity);
router.get("/admin/:id/registrations", auth, requireRole("ADMIN"), listCommunityActivityRegistrations);
router.patch("/admin/evidence/:evidenceId/review", auth, requireRole("ADMIN"), validate(z.object({ status: z.enum(["VERIFIED", "CHANGES_REQUESTED", "REJECTED"]), reviewComment: z.string().trim().max(1000).optional() })), reviewCommunityActivityEvidence);
router.get("/:id", optionalAuth, getCommunityActivity);
router.post("/:id/register", auth, requireRole("STUDENT"), registerForCommunityActivity);
router.post("/:id/evidence", auth, requireRole("STUDENT"), validate(z.object({ description: z.string().trim().min(10).max(2000), evidenceUrls: z.array(safeUrl).max(5).default([]) })), submitCommunityActivityEvidence);

export default router;
