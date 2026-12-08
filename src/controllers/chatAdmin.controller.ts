import { randomUUID } from "node:crypto";
import type { Request, Response } from "express";
import { getCollection, toApiDocument } from "../config/db";
import { createChatAttachmentUrl } from "../utils/chatAttachment";
import {
	createOfficialGroup,
	getChatSettings,
	recordChatAuditAction,
	type ChatRestrictionType,
} from "../services/chat.service";

const startOfUtcDay = (date: Date) => new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));

export async function getCommunicationOverview(_req: Request, res: Response) {
	const now = new Date();
	const today = startOfUtcDay(now);
	const weekStart = new Date(today.getTime() - 6 * 24 * 60 * 60 * 1000);
	const activeUsersSince = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
	const [
		totalConversations,
		activeGroups,
		messagesToday,
		pendingReports,
		messagesPerDayRows,
		conversationTypeRows,
		activeUserIds,
		reportCategoryRows,
		responseTimeRows,
		groupParticipationRows,
		uploadTypeRows,
	] = await Promise.all([
		(await getCollection("Conversation")).countDocuments({ isDemo: { $ne: true } }),
		(await getCollection("Conversation")).countDocuments({ type: "GROUP", status: { $nin: ["RESTRICTED", "ARCHIVED"] }, isDemo: { $ne: true } }),
		(await getCollection("Message")).countDocuments({ createdAt: { $gte: today }, moderationStatus: { $ne: "REMOVED" }, isDemo: { $ne: true } }),
		(await getCollection("MessageReport")).countDocuments({ status: "OPEN", isDemo: { $ne: true } }),
		(await getCollection("Message")).aggregate([
			{ $match: { createdAt: { $gte: weekStart }, moderationStatus: { $ne: "REMOVED" }, isDemo: { $ne: true } } },
			{ $group: { _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt", timezone: "UTC" } }, count: { $sum: 1 } } },
			{ $sort: { _id: 1 } },
		]).toArray(),
		(await getCollection("Conversation")).aggregate([
			{ $match: { isDemo: { $ne: true } } },
			{ $group: { _id: "$type", count: { $sum: 1 } } },
			{ $sort: { _id: 1 } },
		]).toArray(),
		(await getCollection("Message")).distinct("userId", { createdAt: { $gte: activeUsersSince }, isDemo: { $ne: true } }),
		(await getCollection("MessageReport")).aggregate([
			{ $match: { isDemo: { $ne: true } } },
			{ $group: { _id: { $ifNull: ["$category", "OTHER"] }, count: { $sum: 1 } } },
			{ $sort: { _id: 1 } },
		]).toArray(),
		(await getCollection("MessageReport")).aggregate([
			{ $match: { createdAt: { $type: "date" }, moderatedAt: { $type: "date" }, isDemo: { $ne: true } } },
			{ $group: { _id: null, averageMs: { $avg: { $subtract: ["$moderatedAt", "$createdAt"] } } } },
		]).toArray(),
		(await getCollection("ConversationMember")).aggregate([
			{ $match: { joinedAt: { $gte: weekStart } } },
			{ $lookup: { from: "Conversation", localField: "conversationId", foreignField: "_id", as: "conversation" } },
			{ $unwind: "$conversation" },
			{ $match: { "conversation.type": "GROUP", "conversation.isDemo": { $ne: true } } },
			{ $group: { _id: { $dateToString: { format: "%Y-%m-%d", date: "$joinedAt", timezone: "UTC" } }, count: { $sum: 1 } } },
			{ $sort: { _id: 1 } },
		]).toArray(),
		(await getCollection("Media")).aggregate([
			{ $match: { category: "CHAT_ATTACHMENT" } },
			{ $group: { _id: { $ifNull: ["$mimeType", "unknown"] }, count: { $sum: 1 } } },
			{ $sort: { count: -1 } },
		]).toArray(),
	]);
	return res.json({
		stats: {
			totalConversations,
			activeGroups,
			messagesToday,
			pendingReports,
			activeUsersLast30Days: activeUserIds.length,
			averageModerationResponseMinutes: Number(responseTimeRows[0]?.averageMs ?? 0) / 60_000,
		},
		messagesPerDay: messagesPerDayRows.map((row) => ({ date: row._id, count: Number(row.count) })),
		conversationsByType: conversationTypeRows.map((row) => ({ type: String(row._id ?? "OTHER"), count: Number(row.count) })),
		reportsByCategory: reportCategoryRows.map((row) => ({ category: String(row._id ?? "OTHER"), count: Number(row.count) })),
		groupParticipationByDay: groupParticipationRows.map((row) => ({ date: row._id, count: Number(row.count) })),
		fileUploadsByType: uploadTypeRows.map((row) => ({ type: String(row._id ?? "unknown"), count: Number(row.count) })),
	});
}

export async function listAdminConversations(_req: Request, res: Response) {
	const conversations = await (await getCollection("Conversation")).find(
		{},
		{ projection: { title: 1, type: 1, groupType: 1, createdBy: 1, createdAt: 1, updatedAt: 1, status: 1, contextId: 1, category: 1, isDemo: 1 } },
	).sort({ updatedAt: -1, createdAt: -1 }).limit(200).toArray();
	const ids = conversations.map((item) => String(item._id));
	const creatorIds = [...new Set(conversations.map((item) => String(item.createdBy ?? "" )).filter(Boolean))];
	const [members, creators] = await Promise.all([
		ids.length ? (await getCollection("ConversationMember")).aggregate([
			{ $match: { conversationId: { $in: ids } } },
			{ $group: { _id: "$conversationId", count: { $sum: 1 } } },
		]).toArray() : [],
		creatorIds.length ? (await getCollection("User")).find({ _id: { $in: creatorIds } }, { projection: { name: 1 } }).toArray() : [],
	]);
	const memberCounts = new Map(members.map((item) => [String(item._id), Number(item.count)]));
	const creatorNames = new Map(creators.map((item) => [String(item._id), String(item.name ?? "Unknown")]));
	return res.json(conversations.map((item) => ({
		id: String(item._id),
		name: String(item.title || item.type || "Conversation"),
		type: String(item.groupType ?? item.type ?? "OTHER"),
		members: memberCounts.get(String(item._id)) ?? 0,
		createdBy: creatorNames.get(String(item.createdBy ?? "")) ?? "Unknown",
		createdAt: item.createdAt,
		status: String(item.status ?? "ACTIVE"),
		isDemo: item.isDemo === true,
	})));
}

export async function getAdminConversation(req: Request, res: Response) {
	const conversationId = String(req.params.id);
	const conversation = await (await getCollection("Conversation")).findOne(
		{ _id: conversationId },
		{ projection: { title: 1, type: 1, groupType: 1, createdBy: 1, createdAt: 1, updatedAt: 1, status: 1, category: 1, description: 1, visibility: 1, joinPermission: 1, messagePermission: 1, groupAdminIds: 1, isDemo: 1 } },
	);
	if (!conversation) return res.status(404).json({ error: "Conversation not found." });
	await recordChatAuditAction(req.user!.id, "CONVERSATION_METADATA_ACCESSED", "CONVERSATION", conversationId);
	const memberRows = await (await getCollection("ConversationMember")).find({ conversationId }, { projection: { userId: 1, joinedAt: 1 } }).toArray();
	const userIds = memberRows.map((item) => String(item.userId));
	const users = userIds.length ? await (await getCollection("User")).find({ _id: { $in: userIds } }, { projection: { name: 1, role: 1 } }).toArray() : [];
	const usersById = new Map(users.map((item) => [String(item._id), item]));
	return res.json({
		conversation: { id: String(conversation._id), name: String(conversation.title || conversation.type), type: conversation.groupType ?? conversation.type, status: conversation.status ?? "ACTIVE", createdAt: conversation.createdAt, createdBy: String(conversation.createdBy ?? ""), category: conversation.category, description: conversation.description, visibility: conversation.visibility, joinPermission: conversation.joinPermission, messagePermission: conversation.messagePermission, groupAdminIds: Array.isArray(conversation.groupAdminIds) ? conversation.groupAdminIds : [], isDemo: conversation.isDemo === true },
		members: memberRows.map((item) => ({ id: String(item.userId), name: usersById.get(String(item.userId))?.name ?? "Unknown", role: usersById.get(String(item.userId))?.role ?? "UNKNOWN", joinedAt: item.joinedAt })),
	});
}

export async function updateAdminConversation(req: Request, res: Response) {
	const conversationId = String(req.params.id);
	const conversations = await getCollection("Conversation");
	const conversation = await conversations.findOne({ _id: conversationId }, { projection: { type: 1 } });
	if (!conversation) return res.status(404).json({ error: "Conversation not found." });
	if (req.body.status === "ARCHIVED" && conversation.type !== "GROUP") {
		return res.status(400).json({ error: "Only groups can be archived." });
	}
	await conversations.updateOne({ _id: conversationId }, { $set: { status: req.body.status, statusReason: req.body.reason, statusChangedBy: req.user!.id, statusChangedAt: new Date(), updatedAt: new Date() } });
	await recordChatAuditAction(req.user!.id, `CONVERSATION_${req.body.status}`, "CONVERSATION", conversationId, req.body.reason);
	if (req.body.status !== "ACTIVE") req.app.get("io")?.in(`conversation:${conversationId}`).socketsLeave(`conversation:${conversationId}`);
	req.app.get("io")?.to(`conversation:${conversationId}`).emit("conversation:updated", { conversationId });
	return res.json({ id: conversationId, status: req.body.status });
}

export async function removeAdminConversationMember(req: Request, res: Response) {
	const conversationId = String(req.params.id);
	const userId = String(req.params.userId);
	const conversation = await (await getCollection("Conversation")).findOne({ _id: conversationId }, { projection: { type: 1, createdBy: 1, groupAdminIds: 1 } });
	if (!conversation) return res.status(404).json({ error: "Conversation not found." });
	if (conversation.type !== "GROUP") return res.status(400).json({ error: "Only group members can be removed." });
	if (String(conversation.createdBy ?? "") === userId) return res.status(400).json({ error: "The group creator cannot be removed." });
	const removed = await (await getCollection("ConversationMember")).deleteOne({ conversationId, userId });
	if (!removed.deletedCount) return res.status(404).json({ error: "Conversation member not found." });
	if (Array.isArray(conversation.groupAdminIds)) {
		await (await getCollection("Conversation")).updateOne({ _id: conversationId }, { $set: { groupAdminIds: conversation.groupAdminIds.filter((adminId: unknown) => adminId !== userId) } });
	}
	await recordChatAuditAction(req.user!.id, "CONVERSATION_MEMBER_REMOVED", "CONVERSATION", conversationId, req.body.reason);
	req.app.get("io")?.in(`user:${userId}`).socketsLeave(`conversation:${conversationId}`);
	req.app.get("io")?.to(`user:${userId}`).emit("conversation:updated", { conversationId });
	req.app.get("io")?.to(`conversation:${conversationId}`).emit("conversation:updated", { conversationId });
	return res.json({ conversationId, removedUserId: userId });
}

export async function listOfficialGroups(_req: Request, res: Response) {
	const groups = await (await getCollection("Conversation")).find({ type: "GROUP", groupType: "OFFICIAL" }).sort({ createdAt: -1 }).limit(200).toArray();
	const ids = groups.map((item) => String(item._id));
	const memberRows = ids.length ? await (await getCollection("ConversationMember")).aggregate([
		{ $match: { conversationId: { $in: ids } } },
		{ $group: { _id: "$conversationId", count: { $sum: 1 } } },
	]).toArray() : [];
	const counts = new Map(memberRows.map((item) => [String(item._id), Number(item.count)]));
	return res.json(groups.map((item) => ({ ...toApiDocument(item), memberCount: counts.get(String(item._id)) ?? 0 })));
}

export async function createOfficialGroupAdmin(req: Request, res: Response) {
	const group = await createOfficialGroup(req.user!.id, req.body);
	await recordChatAuditAction(req.user!.id, "OFFICIAL_GROUP_CREATED", "CONVERSATION", String(group.id), "Created official communication group.");
	return res.status(201).json(group);
}

export async function updateOfficialGroup(req: Request, res: Response) {
	const id = String(req.params.id);
	const groups = await getCollection("Conversation");
	const existing = await groups.findOne({ _id: id, type: "GROUP", groupType: "OFFICIAL" });
	if (!existing) return res.status(404).json({ error: "Official group not found." });
	const { reason, ...updates } = req.body;
	if (updates.groupAdminIds) {
		const requestedAdmins = [...new Set([String(existing.createdBy), ...(updates.groupAdminIds as string[])])];
		const members = await (await getCollection("ConversationMember")).find({ conversationId: id, userId: { $in: requestedAdmins } }, { projection: { userId: 1 } }).toArray();
		if (members.length !== requestedAdmins.length) return res.status(400).json({ error: "Group administrators must be existing group members." });
		updates.groupAdminIds = requestedAdmins;
	}
	await groups.updateOne({ _id: id }, { $set: { ...updates, updatedAt: new Date(), updatedBy: req.user!.id } });
	await recordChatAuditAction(req.user!.id, "OFFICIAL_GROUP_UPDATED", "CONVERSATION", id, reason ?? "Updated official group settings.");
	req.app.get("io")?.to(`conversation:${id}`).emit("conversation:updated", { conversationId: id });
	return res.json({ id, ...updates });
}

export async function addOfficialGroupMembers(req: Request, res: Response) {
	const id = String(req.params.id);
	const group = await (await getCollection("Conversation")).findOne({ _id: id, type: "GROUP", groupType: "OFFICIAL" });
	if (!group) return res.status(404).json({ error: "Official group not found." });
	const members = await getCollection("ConversationMember");
	const currentMembers = await members.find({ conversationId: id }, { projection: { userId: 1 } }).toArray();
	const currentIds = new Set(currentMembers.map((member) => String(member.userId)));
	const userIds = [...new Set((req.body.memberIds as string[]).filter((userId) => userId !== String(group.createdBy) && !currentIds.has(userId)))];
	if (currentIds.size + userIds.length > 200) return res.status(400).json({ error: "Official groups can have up to 200 members." });
	const users = userIds.length ? await (await getCollection("User")).find({ _id: { $in: userIds }, status: "ACTIVE", emailVerified: true }, { projection: { _id: 1 } }).toArray() : [];
	if (users.length !== userIds.length) return res.status(400).json({ error: "One or more selected accounts are unavailable." });
	for (const userId of userIds) {
		const memberId = `${id}:${userId}`;
		await members.updateOne({ _id: memberId }, { $setOnInsert: { _id: memberId, conversationId: id, userId, joinedAt: new Date(), lastReadAt: null, muted: false } }, { upsert: true });
	}
	await recordChatAuditAction(req.user!.id, "OFFICIAL_GROUP_MEMBERS_ADDED", "CONVERSATION", id, req.body.reason);
	for (const userId of userIds) req.app.get("io")?.to(`user:${userId}`).emit("conversation:updated", { conversationId: id });
	req.app.get("io")?.to(`conversation:${id}`).emit("conversation:updated", { conversationId: id });
	return res.json({ conversationId: id, added: userIds.length });
}

export async function removeOfficialGroupMember(req: Request, res: Response) {
	const id = String(req.params.id);
	const userId = String(req.params.userId);
	const conversations = await getCollection("Conversation");
	const group = await conversations.findOne({ _id: id, type: "GROUP", groupType: "OFFICIAL" }, { projection: { createdBy: 1, groupAdminIds: 1 } });
	if (!group) return res.status(404).json({ error: "Official group not found." });
	if (userId === String(group.createdBy)) return res.status(400).json({ error: "The group creator cannot be removed." });
	const removed = await (await getCollection("ConversationMember")).deleteOne({ conversationId: id, userId });
	if (!removed.deletedCount) return res.status(404).json({ error: "Group member not found." });
	if (Array.isArray(group.groupAdminIds)) {
		await conversations.updateOne({ _id: id }, { $set: { groupAdminIds: group.groupAdminIds.filter((adminId: unknown) => adminId !== userId) } });
	}
	await recordChatAuditAction(req.user!.id, "OFFICIAL_GROUP_MEMBER_REMOVED", "CONVERSATION", id, req.body.reason);
	req.app.get("io")?.in(`user:${userId}`).socketsLeave(`conversation:${id}`);
	req.app.get("io")?.to(`conversation:${id}`).emit("conversation:updated", { conversationId: id });
	return res.json({ conversationId: id, removedUserId: userId });
}

export async function listChatRestrictions(_req: Request, res: Response) {
	const restrictions = await (await getCollection("ChatRestriction")).find().sort({ createdAt: -1 }).limit(200).toArray();
	const userIds = [...new Set(restrictions.map((item) => String(item.userId)))];
	const users = userIds.length ? await (await getCollection("User")).find({ _id: { $in: userIds } }, { projection: { name: 1 } }).toArray() : [];
	const userNames = new Map(users.map((item) => [String(item._id), String(item.name ?? "Unknown")]));
	return res.json(restrictions.map((item) => ({ id: String(item._id), userId: String(item.userId), userName: userNames.get(String(item.userId)) ?? "Unknown", type: item.type, reason: item.reason, startsAt: item.startsAt, expiresAt: item.expiresAt ?? null, appliedBy: item.appliedBy, appealStatus: item.appealStatus ?? "NONE", status: item.status ?? "ACTIVE", reviewHistory: item.reviewHistory ?? [] })));
}

export async function createChatRestriction(req: Request, res: Response) {
	const user = await (await getCollection("User")).findOne({ _id: req.body.userId }, { projection: { _id: 1 } });
	if (!user) return res.status(404).json({ error: "User not found." });
	const now = new Date();
	const restriction = {
		_id: randomUUID(),
		userId: req.body.userId,
		type: req.body.type as ChatRestrictionType,
		reason: req.body.reason.trim(),
		startsAt: req.body.startsAt ? new Date(req.body.startsAt) : now,
		...(req.body.expiresAt ? { expiresAt: new Date(req.body.expiresAt) } : {}),
		...(req.body.conversationId ? { conversationId: req.body.conversationId } : {}),
		appliedBy: req.user!.id,
		appealStatus: "NONE",
		status: "ACTIVE",
		reviewHistory: [{ action: "APPLIED", actorId: req.user!.id, reason: req.body.reason.trim(), createdAt: now }],
		createdAt: now,
	};
	if (restriction.type === "GROUP_RESTRICTION") {
		if (!restriction.conversationId) return res.status(400).json({ error: "A conversation ID is required for a group restriction." });
		const conversation = await (await getCollection("Conversation")).findOne({ _id: restriction.conversationId, type: "GROUP" }, { projection: { _id: 1 } });
		if (!conversation) return res.status(404).json({ error: "Group conversation not found." });
	}
	await (await getCollection("ChatRestriction")).insertOne(restriction);
	await recordChatAuditAction(req.user!.id, `CHAT_RESTRICTION_${restriction.type}`, "CHAT_RESTRICTION", restriction._id, restriction.reason);
	return res.status(201).json({ id: restriction._id, userId: restriction.userId, type: restriction.type, status: restriction.status });
}

export async function reviewChatRestriction(req: Request, res: Response) {
	const id = String(req.params.id);
	const restrictions = await getCollection("ChatRestriction");
	const restriction = await restrictions.findOne({ _id: id });
	if (!restriction) return res.status(404).json({ error: "Chat restriction not found." });
	const entry = { action: req.body.status ?? "REVIEWED", actorId: req.user!.id, reason: req.body.reason, createdAt: new Date() };
	const reviewHistory = Array.isArray(restriction.reviewHistory) ? restriction.reviewHistory : [];
	await restrictions.updateOne({ _id: id }, {
		$set: { ...(req.body.status ? { status: req.body.status } : {}), ...(req.body.appealStatus ? { appealStatus: req.body.appealStatus } : {}), reviewedAt: entry.createdAt, reviewedBy: req.user!.id, reviewHistory: [...reviewHistory, entry] },
	});
	await recordChatAuditAction(req.user!.id, "CHAT_RESTRICTION_REVIEWED", "CHAT_RESTRICTION", id, req.body.reason);
	return res.json({ id, status: req.body.status ?? restriction.status ?? "ACTIVE", appealStatus: req.body.appealStatus ?? restriction.appealStatus ?? "NONE" });
}

export async function listReportedChatFiles(req: Request, res: Response) {
	const reports = await (await getCollection("MessageReport")).find({ status: "OPEN" }).sort({ createdAt: -1 }).limit(100).toArray();
	const messageIds = reports.map((item) => String(item.messageId));
	if (!messageIds.length) return res.json([]);
	for (const report of reports) await recordChatAuditAction(req.user!.id, "REPORTED_ATTACHMENT_METADATA_ACCESSED", "MESSAGE_REPORT", String(report._id));
	const messages = await (await getCollection("Message")).find(
		{ _id: { $in: messageIds }, attachmentId: { $exists: true } },
		{ projection: { _id: 1, conversationId: 1, attachmentName: 1, attachmentMimeType: 1, attachmentSize: 1, attachmentPublicId: 1, attachmentFormat: 1, attachmentResourceType: 1, attachmentUrl: 1, createdAt: 1 } },
	).toArray();
	const reportByMessage = new Map(reports.map((item) => [String(item.messageId), item]));
	return res.json(messages.map((item) => {
		const report = reportByMessage.get(String(item._id));
		const attachmentUrl = item.attachmentPublicId && item.attachmentFormat && item.attachmentResourceType
			? createChatAttachmentUrl(item.attachmentPublicId, item.attachmentFormat, item.attachmentResourceType)
			: item.attachmentUrl;
		return { messageId: String(item._id), reportId: report ? String(report._id) : "", conversationId: String(item.conversationId), fileName: item.attachmentName ?? "Attachment", mimeType: item.attachmentMimeType ?? "unknown", size: Number(item.attachmentSize ?? 0), uploadedAt: item.createdAt, reportReason: report?.reason ?? "", attachmentUrl };
	}));
}

export async function listChatModerationHistory(_req: Request, res: Response) {
	const logs = await (await getCollection("ChatAuditLog")).find().sort({ createdAt: -1 }).limit(200).toArray();
	const actorIds = [...new Set(logs.map((item) => String(item.actorId)))];
	const users = actorIds.length ? await (await getCollection("User")).find({ _id: { $in: actorIds } }, { projection: { name: 1 } }).toArray() : [];
	const actorNames = new Map(users.map((item) => [String(item._id), String(item.name ?? "Administrator")]));
	return res.json(logs.map((item) => ({ id: String(item._id), actor: actorNames.get(String(item.actorId)) ?? "Administrator", action: item.action, targetType: item.targetType, targetId: item.targetId, reason: item.reason ?? "", createdAt: item.createdAt })));
}

export async function getAdminChatSettings(_req: Request, res: Response) {
	return res.json(await getChatSettings());
}

export async function saveAdminChatSettings(req: Request, res: Response) {
	await (await getCollection("ChatSettings")).updateOne(
		{ _id: "default" },
		{ $set: { ...req.body, updatedAt: new Date(), updatedBy: req.user!.id } },
		{ upsert: true },
	);
	await recordChatAuditAction(req.user!.id, "CHAT_SETTINGS_UPDATED", "CHAT_SETTINGS", "default", "Updated communication settings.");
	return res.json(await getChatSettings());
}
