import { Router } from "express";
import { z } from "zod";
import {
	archiveSdg,
	createSdg,
	getSdg,
	getSdgStats,
	listAdminSdgs,
	listSdgs,
	restoreSdg,
	reviewSdg,
	saveSdgDraft,
	submitSdgForReview,
} from "../controllers/sdg.controller";
import { sdgProgress } from "../controllers/apiV1.controller";
import { auth, requireRole } from "../middleware/auth";
import { validate } from "../middleware/validate";

const router = Router();
const textList = z.array(z.string().trim().min(2).max(1000)).max(30);
const urlList = z.array(z.string().trim().url().max(2000)).max(30);
const translatedContentInput = z.object({
	title: z.string().trim().max(180).optional(),
	shortDescription: z.string().trim().max(600).optional(),
	overview: z.string().trim().max(8000).optional(),
	problems: textList.optional(),
	examples: textList.optional(),
	causes: textList.optional(),
	affectedGroups: textList.optional(),
	consequences: textList.optional(),
	whyItMatters: z.string().trim().max(4000).optional(),
	solutions: textList.optional(),
	projectIdeas: textList.optional(),
	targets: textList.optional(),
	references: urlList.optional(),
});
const sdgContentInput = z.object({
	title: z.string().trim().min(3).max(180),
	shortDescription: z.string().trim().min(5).max(600),
	bannerImageUrl: z.string().trim().max(2000).url().or(z.literal("")),
	overview: z.string().trim().min(5).max(8000),
	problems: textList,
	examples: textList,
	causes: textList,
	affectedGroups: textList,
	consequences: textList,
	whyItMatters: z.string().trim().min(5).max(4000),
	solutions: textList,
	projectIdeas: textList,
	targets: textList,
	references: urlList,
	language: z.literal("en").optional(),
	kannadaContent: translatedContentInput.optional(),
});

router.get("/", listSdgs);
router.get("/stats", getSdgStats);
router.get("/admin", auth, requireRole("ADMIN"), listAdminSdgs);
router.post("/", auth, requireRole("ADMIN"), validate(z.object({ goalNumber: z.number().int().min(1).max(17), content: sdgContentInput })), createSdg);

router.get("/:id/progress", sdgProgress);
router.get("/:id", getSdg);
router.patch("/:id", auth, requireRole("ADMIN"), validate(sdgContentInput), saveSdgDraft);
router.post("/:id/submit", auth, requireRole("ADMIN"), validate(z.object({})), submitSdgForReview);
router.post("/:id/review", auth, requireRole("ADMIN"), validate(z.object({ decision: z.enum(["APPROVE", "REJECT"]), reviewNote: z.string().trim().max(1000).optional() })), reviewSdg);
router.post("/:id/archive", auth, requireRole("ADMIN"), validate(z.object({})), archiveSdg);
router.post("/:id/restore", auth, requireRole("ADMIN"), validate(z.object({})), restoreSdg);

export default router;
