import { Router } from "express";
import { z } from "zod";
import { createAdminAccount } from "../controllers/auth.controller";
import { auth, requireRole } from "../middleware/auth";
import { validate } from "../middleware/validate";
import { adminActivities, adminOverview, adminUsers, dashboard, myCertificates, publicSummary, reviewActivity, updateAdminUser, verifyCertificate } from "../controllers/platform.controller";
import { archiveChallenge, createChallenge, getAdminChallengeStats, getAdminChallengeSubmissions, getAdminChallenges, getAllAdminChallengeSubmissions, getChallengeParticipants, reviewChallengeSubmission, updateChallenge } from "../controllers/challenge.controller";
import { getAdminProjectActivities, getAdminProjectMemberships, getAdminProjectStats, getAdminProjects, listAdminProjectEvidence, reviewProject, reviewProjectEvidence, updateProjectMembership } from "../controllers/project.controller";
import { getAdminFrontendPages, getPublicFrontendPages, setFrontendPageVisibility } from "../controllers/sitePage.controller";
import { getAdminHomePage, getPublicHomePage, homePageContentSchema, publishHomePage, saveHomePageDraft } from "../controllers/homePage.controller";
import { listAdminCertificates, reviewAdminCertificate } from "../controllers/certificate.controller";
import { adminPointsTransactions, adminRewardSettings, myBadges, myRewards, publicBadges, updateAdminRewardSettings } from "../controllers/reward.controller";

const router = Router();
const safeHttpUrl = z.string().url().refine((value) => {
	try { return ["http:", "https:"].includes(new URL(value).protocol); }
	catch { return false; }
}, "URL must use HTTP or HTTPS.");
const rewardRulesSchema = z.object({
	activityVerification: z.object({ pointsPerUnit: z.number().int().min(0).max(10000), minimum: z.number().int().min(0).max(10000), maximum: z.number().int().min(0).max(10000) }).refine((value) => value.minimum <= value.maximum, "Minimum points cannot exceed maximum points."),
	ecoGuardVerification: z.number().int().min(0).max(10000),
	challengeCompletion: z.number().int().min(0).max(10000),
	projectParticipation: z.number().int().min(0).max(10000),
	communityReportResolved: z.number().int().min(0).max(10000),
	sdgLearningCompletion: z.number().int().min(0).max(10000),
});
const rewardBadgeSchema = z.object({
	slug: z.string().trim().min(2).max(80).optional(),
	name: z.string().trim().min(2).max(100),
	description: z.string().trim().min(5).max(500),
	icon: z.string().trim().min(1).max(40),
	pointsRequired: z.number().int().min(0).max(1000000),
	isActive: z.boolean(),
});
const challengeSdgNumbers = z.array(z.number().int().min(1).max(17)).min(1).max(17).refine((values) => new Set(values).size === values.length, "SDG numbers must be unique.");
const challengeInput = z.object({
	title: z.string().trim().min(3).max(150),
	description: z.string().trim().min(10).max(3000),
	instructions: z.array(z.string().trim().min(3).max(500)).min(1).max(20),
	requirements: z.array(z.string().trim().min(3).max(500)).min(1).max(20),
	coverImageUrl: safeHttpUrl.optional().or(z.literal("")),
	objective: z.string().trim().max(1000).optional(),
	termsAndSafety: z.string().trim().max(3000).optional(),
	tasks: z.array(z.object({ title: z.string().trim().min(2).max(160), instructions: z.string().trim().min(3).max(700), evidenceType: z.enum(["PHOTO_AND_DESCRIPTION", "PHOTO", "DESCRIPTION", "DOCUMENT", "DAILY_LOG"]).optional() })).max(30).optional(),
	category: z.enum(["Water", "Water Conservation", "Environment", "Education", "Energy", "Waste", "Climate", "Community", "Health", "Technology", "Agriculture", "Other"]).optional(),
	evidenceType: z.enum(["PHOTO_AND_DESCRIPTION", "PHOTO", "DESCRIPTION", "DOCUMENT", "DAILY_LOG"]).optional(),
	sdgNumbers: challengeSdgNumbers,
	difficulty: z.enum(["Easy", "Medium", "Hard"]),
	points: z.number().int().min(0).max(10000),
	startDate: z.string().datetime(),
	endDate: z.string().datetime(),
	durationDays: z.number().int().min(1).max(3650).optional(),
	requiredSubmissions: z.number().int().min(1).max(20).optional(),
	maxParticipants: z.number().int().min(1).max(1000000).nullable().optional(),
	relatedProjectId: z.string().max(100).optional().or(z.literal("")),
	relatedProjectIds: z.array(z.string().trim().min(1).max(100)).max(20).optional(),
	status: z.enum(["DRAFT", "PENDING_REVIEW", "ACTIVE", "PAUSED", "COMPLETED"]).optional(),
});
const challengeUpdateInput = challengeInput.partial().refine((values) => Object.keys(values).length > 0, "At least one challenge field is required.");

router.get("/summary", publicSummary);
router.get("/site/pages", getPublicFrontendPages);
router.get("/home-page", getPublicHomePage);
router.get("/dashboard/me", auth, dashboard);
router.get("/points/mine", auth, myRewards);
router.get("/badges", publicBadges);
router.get("/badges/mine", auth, myBadges);
router.get("/certificates/mine", auth, myCertificates);
router.get("/certificates/verify/:id", verifyCertificate);
router.get("/admin/overview", auth, requireRole("ADMIN"), adminOverview);
router.get("/admin/rewards", auth, requireRole("ADMIN"), adminRewardSettings);
router.patch("/admin/rewards", auth, requireRole("ADMIN"), validate(z.object({ rules: rewardRulesSchema, badges: z.array(rewardBadgeSchema).min(1).max(100) })), updateAdminRewardSettings);
router.get("/admin/points/transactions", auth, requireRole("ADMIN"), adminPointsTransactions);
router.get("/admin/site-pages", auth, requireRole("ADMIN"), getAdminFrontendPages);
router.patch("/admin/site-pages/:pageId", auth, requireRole("ADMIN"), validate(z.object({ visible: z.boolean() })), setFrontendPageVisibility);
router.get("/admin/home-page", auth, requireRole("ADMIN"), getAdminHomePage);
router.put("/admin/home-page/draft", auth, requireRole("ADMIN"), validate(homePageContentSchema), saveHomePageDraft);
router.post("/admin/home-page/publish", auth, requireRole("ADMIN"), validate(z.object({})), publishHomePage);
router.get("/admin/activities", auth, requireRole("ADMIN"), adminActivities);
router.get("/admin/certificates", auth, requireRole("ADMIN"), listAdminCertificates);
router.patch("/admin/certificates/:id/review", auth, requireRole("ADMIN"), validate(z.object({ decision: z.enum(["APPROVE", "REJECT"]), reviewNote: z.string().trim().max(1000).optional() })), reviewAdminCertificate);
router.patch("/admin/activities/:id/review", auth, requireRole("ADMIN"), validate(z.object({ status: z.enum(["VERIFIED", "REJECTED"]), reviewNote: z.string().max(1000).optional() })), reviewActivity);
router.get("/admin/users", auth, requireRole("ADMIN"), adminUsers);
router.post("/admin/users", auth, requireRole("ADMIN"), validate(z.object({ name: z.string().trim().min(2).max(100), email: z.string().trim().email().max(254), password: z.string().min(12).max(128), role: z.enum(["STUDENT", "COMMUNITY", "ADMIN"]), phoneNumber: z.string().trim().max(40).optional(), department: z.string().trim().max(100).optional() })), createAdminAccount);
router.patch("/admin/users/:id", auth, requireRole("ADMIN"), validate(z.object({ role: z.enum(["STUDENT", "COMMUNITY", "ADMIN"]).optional(), status: z.enum(["ACTIVE", "SUSPENDED"]).optional() }).refine((value) => Object.keys(value).length > 0, "Provide a role or status to update.")), updateAdminUser);
router.get("/admin/challenges/stats", auth, requireRole("ADMIN"), getAdminChallengeStats);
router.get("/admin/challenge-submissions", auth, requireRole("ADMIN"), getAllAdminChallengeSubmissions);
router.get("/admin/challenges", auth, requireRole("ADMIN"), getAdminChallenges);
router.get("/admin/challenges/:id/participants", auth, requireRole("ADMIN"), getChallengeParticipants);
router.get("/admin/challenges/:id/submissions", auth, requireRole("ADMIN"), getAdminChallengeSubmissions);
router.patch("/admin/challenges/:id/submissions/:submissionId/review", auth, requireRole("ADMIN"), validate(z.object({ status: z.enum(["VERIFIED", "REJECTED", "NEEDS_INFO"]), reviewNote: z.string().trim().max(1000).optional() }).refine((value) => value.status === "VERIFIED" || (value.reviewNote?.length ?? 0) >= 5, { message: "Add at least 5 characters of feedback for a correction or rejection.", path: ["reviewNote"] })), reviewChallengeSubmission);
router.post("/admin/challenges", auth, requireRole("ADMIN"), validate(challengeInput), createChallenge);
router.patch("/admin/challenges/:id", auth, requireRole("ADMIN"), validate(challengeUpdateInput), updateChallenge);
router.delete("/admin/challenges/:id", auth, requireRole("ADMIN"), archiveChallenge);
router.get("/admin/projects/stats", auth, requireRole("ADMIN"), getAdminProjectStats);
router.get("/admin/projects", auth, requireRole("ADMIN"), getAdminProjects);
router.get("/admin/projects/:id/memberships", auth, requireRole("ADMIN"), getAdminProjectMemberships);
router.patch("/admin/projects/:id/memberships/:memberId", auth, requireRole("ADMIN"), validate(z.object({ status: z.enum(["APPROVED", "REJECTED", "REMOVED"]), role: z.enum(["MEMBER", "LEADER"]).optional() })), updateProjectMembership);
router.get("/admin/projects/:id/activities", auth, requireRole("ADMIN"), getAdminProjectActivities);
router.patch("/admin/projects/:id/review", auth, requireRole("ADMIN"), validate(z.object({ decision: z.enum(["APPROVE", "PUBLISH", "REQUEST_CHANGES", "REJECT", "ARCHIVE"]), reviewNote: z.string().trim().max(1000).optional() }).refine((data) => !["REQUEST_CHANGES", "REJECT"].includes(data.decision) || (data.reviewNote?.trim().length ?? 0) >= 5, { message: "Add at least 5 characters of feedback for this decision.", path: ["reviewNote"] })), reviewProject);
router.get("/admin/project-evidence", auth, requireRole("ADMIN"), listAdminProjectEvidence);
router.patch("/admin/project-evidence/:id/review", auth, requireRole("ADMIN"), validate(z.object({ status: z.enum(["APPROVED", "CHANGES_REQUESTED", "REJECTED"]), reviewComment: z.string().trim().max(1000).optional() })), reviewProjectEvidence);

export default router;
