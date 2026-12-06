import { Router } from "express";
import { z } from "zod";
import { auth, requireRole } from "../middleware/auth";
import { validate } from "../middleware/validate";
import { addGroupMembers, blockUser, getBlockedUsers, getConversations, getMessages, getMessagesByConversation, getModerationReports, moderateReport, muteConversation, openChallengeChat, openCommunityChat, openProjectChat, openSdgChat, readConversation, removeGroupMember, renameGroup, reportMessage, searchMessages, searchUsers, sendMessageHttp, startDirectConversation, startGroupConversation, unblockUser, unreadChatCount } from "../controllers/chat.controller";
import { addOfficialGroupMembers, createChatRestriction, createOfficialGroupAdmin, getAdminChatSettings, getAdminConversation, getCommunicationOverview, listAdminConversations, listChatModerationHistory, listChatRestrictions, listOfficialGroups, listReportedChatFiles, removeAdminConversationMember, removeOfficialGroupMember, reviewChatRestriction, saveAdminChatSettings, updateAdminConversation, updateOfficialGroup } from "../controllers/chatAdmin.controller";
import { uploadChatAttachment, parseChatAttachmentUpload } from "../controllers/chatMedia.controller";

const router = Router();
const idSchema = z.string().trim().min(1).max(120);
const attachmentType = z.enum(["image/jpeg", "image/png", "image/webp", "image/gif", "application/pdf", "text/plain", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"]);
const messageReportAction = z.enum(["DISMISS", "REMOVE_MESSAGE", "WARN_USER", "RESTRICT_USER", "ESCALATE"]);
const restrictionSchema = z.object({
	userId: idSchema,
	type: z.enum(["WARNING", "TEMPORARY_MESSAGING_RESTRICTION", "GROUP_RESTRICTION", "COMMUNICATION_SUSPENSION", "PERMANENT_COMMUNICATION_BAN"]),
	reason: z.string().trim().min(5).max(1000),
	startsAt: z.string().datetime().optional(),
	expiresAt: z.string().datetime().optional(),
	conversationId: idSchema.optional(),
}).superRefine((value, context) => {
	if (value.type === "GROUP_RESTRICTION" && !value.conversationId) context.addIssue({ code: z.ZodIssueCode.custom, path: ["conversationId"], message: "Conversation ID is required for group restrictions." });
	if (value.expiresAt && new Date(value.expiresAt) <= (value.startsAt ? new Date(value.startsAt) : new Date())) context.addIssue({ code: z.ZodIssueCode.custom, path: ["expiresAt"], message: "Expiry must be after the start date." });
	if (["TEMPORARY_MESSAGING_RESTRICTION", "GROUP_RESTRICTION"].includes(value.type) && !value.expiresAt) context.addIssue({ code: z.ZodIssueCode.custom, path: ["expiresAt"], message: "Temporary restrictions require an expiry date." });
});
const officialGroupSchema = z.object({
	title: z.string().trim().min(2).max(100),
	description: z.string().trim().max(1000),
	category: z.string().trim().min(2).max(80),
	imageUrl: z.string().url().max(2000).optional().or(z.literal("")),
	visibility: z.enum(["PUBLIC", "PRIVATE"]),
	joinPermission: z.enum(["OPEN", "INVITE_ONLY", "REQUEST"]),
	messagePermission: z.enum(["ALL_MEMBERS", "ADMINS_ONLY"]),
	memberIds: z.array(idSchema).max(199),
});
const chatSettingsSchema = z.object({
	maxMessageLength: z.number().int().min(100).max(4000),
	messagesPerMinute: z.number().int().min(1).max(300),
	maxAttachmentSizeMb: z.number().int().min(1).max(10),
	allowedAttachmentTypes: z.array(attachmentType).min(1).max(7),
	allowDirectMessages: z.boolean(),
	allowGroupCreation: z.boolean(),
});

router.use(auth);
router.get("/conversations", getConversations);
router.get("/messages", getMessagesByConversation);
router.post("/messages", validate(z.object({ conversationId: idSchema, content: z.string().max(4000), attachmentId: idSchema.optional(), clientMessageId: z.string().uuid().optional() })), sendMessageHttp);
router.post("/direct", validate(z.object({ userId: idSchema })), startDirectConversation);
router.post("/groups", validate(z.object({ title: z.string().trim().min(2).max(100), memberIds: z.array(idSchema).min(1).max(49) })), startGroupConversation);
router.patch("/groups/:id", validate(z.object({ title: z.string().trim().min(2).max(100) })), renameGroup);
router.post("/groups/:id/members", validate(z.object({ memberIds: z.array(idSchema).min(1).max(49) })), addGroupMembers);
router.delete("/groups/:id/members/:userId", removeGroupMember);
router.patch("/conversations/:id/mute", validate(z.object({ muted: z.boolean() })), muteConversation);
router.post("/attachments", parseChatAttachmentUpload, uploadChatAttachment);
router.post("/community/open", openCommunityChat);
router.post("/sdgs/:sdgId/open", openSdgChat);
router.post("/projects/:projectId/open", openProjectChat);
router.post("/challenges/:challengeId/open", openChallengeChat);
router.get("/users", searchUsers);
router.get("/blocks", getBlockedUsers);
router.post("/users/:userId/block", blockUser);
router.delete("/users/:userId/block", unblockUser);
router.get("/notifications/unread-count", unreadChatCount);
router.get("/conversations/:id/messages/search", searchMessages);
router.get("/conversations/:id/messages", getMessages);
router.post("/conversations/:id/read", validate(z.object({ messageId: idSchema })), readConversation);
router.post("/messages/:messageId/report", validate(z.object({
	reason: z.string().trim().min(5).max(1000),
	category: z.enum(["HARASSMENT", "SPAM", "INAPPROPRIATE_CONTENT", "THREATS", "IMPERSONATION", "SUSPICIOUS_LINKS", "OTHER"]).optional(),
})), reportMessage);
router.get("/admin/overview", requireRole("ADMIN"), getCommunicationOverview);
router.get("/admin/conversations", requireRole("ADMIN"), listAdminConversations);
router.get("/admin/conversations/:id", requireRole("ADMIN"), getAdminConversation);
router.patch("/admin/conversations/:id", requireRole("ADMIN"), validate(z.object({ status: z.enum(["ACTIVE", "RESTRICTED", "ARCHIVED"]), reason: z.string().trim().min(5).max(1000) })), updateAdminConversation);
router.delete("/admin/conversations/:id/members/:userId", requireRole("ADMIN"), validate(z.object({ reason: z.string().trim().min(5).max(1000) })), removeAdminConversationMember);
router.get("/admin/groups", requireRole("ADMIN"), listOfficialGroups);
router.post("/admin/groups", requireRole("ADMIN"), validate(officialGroupSchema), createOfficialGroupAdmin);
router.patch("/admin/groups/:id", requireRole("ADMIN"), validate(officialGroupSchema.partial().omit({ memberIds: true }).extend({ groupAdminIds: z.array(idSchema).max(199).optional(), reason: z.string().trim().min(5).max(1000).optional() })), updateOfficialGroup);
router.post("/admin/groups/:id/members", requireRole("ADMIN"), validate(z.object({ memberIds: z.array(idSchema).min(1).max(199), reason: z.string().trim().min(5).max(1000) })), addOfficialGroupMembers);
router.delete("/admin/groups/:id/members/:userId", requireRole("ADMIN"), validate(z.object({ reason: z.string().trim().min(5).max(1000) })), removeOfficialGroupMember);
router.get("/admin/reports", requireRole("ADMIN"), getModerationReports);
router.patch("/admin/reports/:reportId", requireRole("ADMIN"), validate(z.object({
	action: messageReportAction,
	note: z.string().trim().min(5).max(1000),
	restrictionHours: z.number().int().min(1).max(720).optional(),
})), moderateReport);
router.get("/admin/restrictions", requireRole("ADMIN"), listChatRestrictions);
router.post("/admin/restrictions", requireRole("ADMIN"), validate(restrictionSchema), createChatRestriction);
router.patch("/admin/restrictions/:id", requireRole("ADMIN"), validate(z.object({
	status: z.enum(["ACTIVE", "REVOKED"]).optional(),
	appealStatus: z.enum(["NONE", "PENDING", "ACCEPTED", "REJECTED"]).optional(),
	reason: z.string().trim().min(5).max(1000),
}).refine((value) => value.status !== undefined || value.appealStatus !== undefined, "Choose a status or appeal decision.")), reviewChatRestriction);
router.get("/admin/files", requireRole("ADMIN"), listReportedChatFiles);
router.get("/admin/history", requireRole("ADMIN"), listChatModerationHistory);
router.get("/admin/settings", requireRole("ADMIN"), getAdminChatSettings);
router.put("/admin/settings", requireRole("ADMIN"), validate(chatSettingsSchema), saveAdminChatSettings);

export default router;
