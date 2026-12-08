import { randomUUID } from "node:crypto";
import type { Request, Response } from "express";
import type { Document } from "mongodb";
import { getCollection, getMongoClient, toApiDocument } from "../config/db";
import { recordAdminAction } from "../services/adminAudit.service";
import { awardPointsInTransaction } from "../services/reward.service";
import { logger } from "../utils/logger";

const publicStatuses = ["PUBLISHED", "ONGOING", "COMPLETED"];

interface ActivityRegistrationDocument extends Document {
	_id: string;
	activityId: string;
	studentId: string;
	status: string;
	registeredAt: Date;
	createdAt: Date;
	updatedAt: Date;
}

async function activityView(activity: Record<string, any>, userId?: string, admin = false) {
	const id = String(activity._id);
	const storedCount = Number(activity.registeredCount);
	let registeredCount = Number.isFinite(storedCount) && storedCount >= 0 ? storedCount : 0;
	let myRegistration: ActivityRegistrationDocument | null = null;
	if (userId && !admin) {
		try {
			const registrationCollection = await getCollection("ActivityRegistration");
			const [count, registration] = await Promise.all([
				registrationCollection.countDocuments({ activityId: id, status: { $ne: "CANCELLED" } }),
				registrationCollection.findOne({ activityId: id, studentId: userId }),
			]);
			registeredCount = count;
			myRegistration = registration;
		} catch (error) {
			logger.warn("Unable to load community activity registration details.", {
				activityId: id,
				...logger.formatError(error),
			});
		}
	}
	const { createdBy: _createdBy, updatedBy: _updatedBy, internalNotes: _internalNotes, ...safe } = activity;
	return {
		...toApiDocument({ ...safe, sdgNumbers: safe.sdgNumbers ?? [], requiredMaterials: safe.requiredMaterials ?? [], safetyInstructions: safe.safetyInstructions ?? [] }), registeredCount,
		...(userId ? { myRegistration: myRegistration ? { id: String(myRegistration._id), status: myRegistration.status, registeredAt: myRegistration.registeredAt } : null } : {}),
		...(admin ? { createdBy: activity.createdBy, updatedBy: activity.updatedBy } : {}),
	};
}

export async function listCommunityActivities(req: Request, res: Response) {
	const filter: Record<string, unknown> = { status: { $in: publicStatuses } };
	if (process.env.NODE_ENV === "production") filter.isDemo = { $ne: true };
	if (typeof req.query.sdg === "string" && /^([1-9]|1[0-7])$/.test(req.query.sdg)) filter.sdgNumbers = Number(req.query.sdg);
	if (typeof req.query.search === "string") {
		const term = req.query.search.trim().slice(0, 100).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		if (term) filter.$or = [{ title: { $regex: term, $options: "i" } }, { description: { $regex: term, $options: "i" } }, { location: { $regex: term, $options: "i" } }];
	}
	const rows = await (await getCollection("CommunityActivity")).find(filter).sort({ eventDate: 1, createdAt: -1 }).limit(100).toArray();
	return res.json(await Promise.all(rows.map((row) => activityView(row, req.user?.id))));
}

export async function getCommunityActivity(req: Request, res: Response) {
	const activity = await (await getCollection("CommunityActivity")).findOne({ _id: req.params.id, status: { $in: publicStatuses } });
	if (!activity || (process.env.NODE_ENV === "production" && activity.isDemo === true)) return res.status(404).json({ error: "Community activity not found." });
	return res.json(await activityView(activity, req.user?.id));
}

export async function getCommunityActivityStats(req: Request, res: Response) {
	const admin = req.user?.role === "ADMIN";
	const activities = await getCollection("CommunityActivity");
	const registrations = await getCollection<ActivityRegistrationDocument>("ActivityRegistration");
	const activityFilter: Record<string, unknown> = {};
	if (!admin) {
		activityFilter.status = { $in: publicStatuses };
		if (process.env.NODE_ENV === "production") activityFilter.isDemo = { $ne: true };
	}
	const [totalActivities, byStatus] = await Promise.all([
		activities.countDocuments(activityFilter),
		activities.aggregate([{ $match: activityFilter }, { $group: { _id: "$status", count: { $sum: 1 } } }]).toArray(),
	]);
	const activityIds = (await activities.find(activityFilter, { projection: { _id: 1 } }).toArray()).map((item) => String(item._id));
	const registrationFilter = { activityId: { $in: activityIds }, status: { $ne: "CANCELLED" } };
	let registrationCount = 0;
	let verifiedRegistrations = 0;
	let volunteers: unknown[] = [];
	if (activityIds.length) {
		[registrationCount, verifiedRegistrations, volunteers] = await Promise.all([
			registrations.countDocuments(registrationFilter),
			registrations.countDocuments({ ...registrationFilter, status: "VERIFIED" }),
			registrations.distinct("studentId", registrationFilter),
		]);
	}
	const counts = new Map(byStatus.map((row) => [String(row._id), Number(row.count)]));
	const upcoming = await activities.countDocuments({ ...activityFilter, status: { $in: ["PUBLISHED", "ONGOING"] }, eventDate: { $gt: new Date() } });
	return res.json({
		activities: totalActivities,
		published: counts.get("PUBLISHED") ?? 0,
		ongoing: counts.get("ONGOING") ?? 0,
		upcoming,
		completed: counts.get("COMPLETED") ?? 0,
		registrations: registrationCount,
		verifiedRegistrations,
		volunteers: volunteers.length,
		...(admin ? { drafts: counts.get("DRAFT") ?? 0, cancelled: counts.get("CANCELLED") ?? 0 } : {}),
	});
}

export async function listAdminCommunityActivities(req: Request, res: Response) {
	const rows = await (await getCollection("CommunityActivity")).find({}).sort({ updatedAt: -1 }).limit(300).toArray();
	return res.json(await Promise.all(rows.map((row) => activityView(row, req.user!.id, true))));
}

export async function saveCommunityActivity(req: Request, res: Response) {
	const now = new Date();
	const eventDate = new Date(req.body.eventDate);
	const registrationDeadline = new Date(req.body.registrationDeadline);
	if (registrationDeadline > eventDate) return res.status(400).json({ error: "Registration deadline must be on or before the event date." });
	const relatedProjectIds = [...new Set(req.body.relatedProjectIds ?? [])];
	const relatedChallengeIds = [...new Set(req.body.relatedChallengeIds ?? [])];
	const projects = relatedProjectIds.length ? await (await getCollection("Project")).find({ _id: { $in: relatedProjectIds }, status: { $in: ["PUBLISHED", "ACTIVE", "COMPLETED"] }, visibility: { $ne: "PRIVATE" }, isPublished: { $ne: false } }, { projection: { _id: 1 } }).toArray() : [];
	const challenges = relatedChallengeIds.length ? await (await getCollection("Challenge")).find({ _id: { $in: relatedChallengeIds }, status: { $in: ["ACTIVE", "PUBLISHED"] } }, { projection: { _id: 1 } }).toArray() : [];
	if (projects.length !== relatedProjectIds.length || challenges.length !== relatedChallengeIds.length) return res.status(400).json({ error: "Related projects and challenges must be published records." });
	const creator = await (await getCollection("User")).findOne({ _id: req.user!.id }, { projection: { isDemo: 1 } });
	const row = {
		_id: randomUUID(), title: String(req.body.title).trim(), description: String(req.body.description).trim(),
		sdgNumbers: [...new Set(req.body.sdgNumbers ?? [])], relatedProjectIds, relatedChallengeIds, location: String(req.body.location).trim(), eventDate, registrationDeadline,
		maxParticipants: req.body.maxParticipants ?? null, registeredCount: 0,
		requiredMaterials: req.body.requiredMaterials ?? [], safetyInstructions: req.body.safetyInstructions ?? [],
		coverImageUrl: req.body.coverImageUrl ?? "", organizerName: String(req.body.organizerName ?? "SustainX Community").trim(),
		rewardPoints: req.body.rewardPoints ?? 15, status: req.body.status ?? "DRAFT", createdBy: req.user!.id, ...(creator?.isDemo === true ? { isDemo: true } : {}), createdAt: now, updatedAt: now,
	};
	await (await getCollection("CommunityActivity")).insertOne(row);
	await recordAdminAction(req.user!.id, "COMMUNITY_ACTIVITY_CREATED", "COMMUNITY_ACTIVITY", String(row._id), `Created ${row.title}.`);
	const io = req.app.get("io") as { emit: (event: string, payload: unknown) => void } | undefined;
	if (io && row.status === "PUBLISHED") io.emit("community:activity-published", { activityId: String(row._id), status: row.status });
	return res.status(201).json(await activityView(row, req.user!.id, true));
}

export async function updateCommunityActivity(req: Request, res: Response) {
	const collection = await getCollection("CommunityActivity");
	const current = await collection.findOne({ _id: req.params.id });
	if (!current) return res.status(404).json({ error: "Community activity not found." });
	const fields = ["title", "description", "sdgNumbers", "location", "eventDate", "registrationDeadline", "maxParticipants", "requiredMaterials", "safetyInstructions", "coverImageUrl", "organizerName", "rewardPoints", "status"];
	const update: Record<string, unknown> = { updatedBy: req.user!.id, updatedAt: new Date() };
	for (const key of fields) if (req.body[key] !== undefined) update[key] = req.body[key];
	for (const key of ["relatedProjectIds", "relatedChallengeIds"] as const) if (req.body[key] !== undefined) update[key] = [...new Set(req.body[key])];
	const relatedProjectIds = update.relatedProjectIds as string[] | undefined;
	const relatedChallengeIds = update.relatedChallengeIds as string[] | undefined;
	if (relatedProjectIds) {
		const projects = relatedProjectIds.length ? await (await getCollection("Project")).find({ _id: { $in: relatedProjectIds }, status: { $in: ["PUBLISHED", "ACTIVE", "COMPLETED"] }, visibility: { $ne: "PRIVATE" }, isPublished: { $ne: false } }, { projection: { _id: 1 } }).toArray() : [];
		if (projects.length !== relatedProjectIds.length) return res.status(400).json({ error: "Related projects must be published and public." });
	}
	if (relatedChallengeIds) {
		const challenges = relatedChallengeIds.length ? await (await getCollection("Challenge")).find({ _id: { $in: relatedChallengeIds }, status: { $in: ["ACTIVE", "PUBLISHED"] } }, { projection: { _id: 1 } }).toArray() : [];
		if (challenges.length !== relatedChallengeIds.length) return res.status(400).json({ error: "Related challenges must be published records." });
	}
	if (update.eventDate) update.eventDate = new Date(String(update.eventDate));
	if (update.registrationDeadline) update.registrationDeadline = new Date(String(update.registrationDeadline));
	const eventDate = (update.eventDate as Date | undefined) ?? current.eventDate;
	const deadline = (update.registrationDeadline as Date | undefined) ?? current.registrationDeadline;
	if (deadline && eventDate && new Date(deadline) > new Date(eventDate)) return res.status(400).json({ error: "Registration deadline must be on or before the event date." });
	if (current.status !== "DRAFT" && (update.maxParticipants as number | null | undefined) !== undefined && update.maxParticipants !== null && Number(update.maxParticipants) < Number(current.registeredCount ?? 0)) return res.status(400).json({ error: "Capacity cannot be lower than the number of existing registrations." });
	const result = await collection.findOneAndUpdate({ _id: current._id }, { $set: update }, { returnDocument: "after", includeResultMetadata: false });
	if (!result) return res.status(409).json({ error: "Community activity changed during editing. Reload and try again." });
	await recordAdminAction(req.user!.id, "COMMUNITY_ACTIVITY_UPDATED", "COMMUNITY_ACTIVITY", String(current._id), `Updated ${String(result.title)}.`);
	const io = req.app.get("io") as { emit: (event: string, payload: unknown) => void } | undefined;
	if (io && result.status !== "DRAFT") io.emit(current.status !== "PUBLISHED" && result.status === "PUBLISHED" ? "community:activity-published" : "community:activity-updated", { activityId: String(result._id), status: result.status });
	return res.json(await activityView(result, req.user!.id, true));
}

export async function registerForCommunityActivity(req: Request, res: Response) {
	const activities = await getCollection("CommunityActivity");
	const activity = await activities.findOne({ _id: req.params.id, status: { $in: ["PUBLISHED", "ONGOING"] } });
	if (!activity) return res.status(404).json({ error: "This community activity is not accepting registrations." });
	const now = new Date();
	if (activity.registrationDeadline && new Date(activity.registrationDeadline) < now) return res.status(409).json({ error: "The registration deadline has passed." });
	if (activity.eventDate && new Date(activity.eventDate) < now) return res.status(409).json({ error: "This activity has already taken place." });
	const registrations = await getCollection<ActivityRegistrationDocument>("ActivityRegistration");
	const existing = await registrations.findOne({ activityId: String(activity._id), studentId: req.user!.id });
	if (existing) return res.status(409).json({ error: "You are already registered for this activity." });
	const capacity = Number(activity.maxParticipants ?? 0);
	const client = await getMongoClient();
	const session = client.startSession();
	const registrationId = randomUUID();
	const student = await (await getCollection("User")).findOne({ _id: req.user!.id }, { projection: { isDemo: 1 } });
	let registration: ActivityRegistrationDocument | null = null;
	try {
		await session.withTransaction(async () => {
			if (capacity > 0) {
				const reserved = await activities.updateOne({ _id: activity._id, status: { $in: ["PUBLISHED", "ONGOING"] }, registeredCount: { $lt: capacity } }, { $inc: { registeredCount: 1 }, $set: { updatedAt: now } }, { session });
				if (!reserved.matchedCount) throw Object.assign(new Error("This activity has reached its volunteer capacity."), { code: "CAPACITY_FULL" });
			} else {
				const reserved = await activities.updateOne({ _id: activity._id, status: { $in: ["PUBLISHED", "ONGOING"] } }, { $inc: { registeredCount: 1 }, $set: { updatedAt: now } }, { session });
				if (!reserved.matchedCount) throw Object.assign(new Error("This activity is no longer accepting registrations."), { code: "NOT_ACCEPTING" });
			}
			registration = { _id: registrationId, activityId: String(activity._id), studentId: req.user!.id, status: "REGISTERED", ...(activity.isDemo === true || student?.isDemo === true ? { isDemo: true } : {}), registeredAt: now, createdAt: now, updatedAt: now };
			await registrations.insertOne(registration, { session });
		});
	} catch (error) {
		if ((error as { code?: string }).code === "CAPACITY_FULL") return res.status(409).json({ error: (error as Error).message });
		if ((error as { code?: string }).code === "NOT_ACCEPTING") return res.status(409).json({ error: (error as Error).message });
		if ((error as { code?: number }).code === 11000) return res.status(409).json({ error: "You are already registered for this activity." });
		throw error;
	} finally { await session.endSession(); }
	const user = await (await getCollection("User")).findOne({ _id: req.user!.id }, { projection: { name: 1 } });
	await (await getCollection("Notification")).insertOne({ _id: randomUUID(), userId: activity.createdBy, title: "New community volunteer", message: `${user?.name ?? "A student"} registered for ${activity.title}.`, createdAt: now, read: false });
	const io = req.app.get("io") as { to: (room: string) => { emit: (event: string, payload: unknown) => void }; emit: (event: string, payload: unknown) => void } | undefined;
	if (io) { io.emit("community:activity-registered", { activityId: String(activity._id) }); if (activity.createdBy) io.to(`user:${activity.createdBy}`).emit("community:activity-registered", { activityId: String(activity._id), registrationId }); }
	return res.status(201).json({ registration: toApiDocument(registration!), message: "Your volunteer registration is confirmed." });
}

export async function listMyCommunityRegistrations(req: Request, res: Response) {
	const registrations = await (await getCollection("ActivityRegistration")).find({ studentId: req.user!.id }).sort({ registeredAt: -1 }).toArray();
	const ids = registrations.map((entry) => entry.activityId);
	const activities = ids.length ? await (await getCollection("CommunityActivity")).find({ _id: { $in: ids } }).toArray() : [];
	const map = new Map(activities.map((activity) => [String(activity._id), activity]));
	const evidence = ids.length ? await (await getCollection("ActivityEvidence")).find({ registrationId: { $in: registrations.map((entry) => String(entry._id)) } }).sort({ createdAt: -1 }).toArray() : [];
	const byRegistration = new Map<string, any[]>();
	for (const item of evidence) byRegistration.set(item.registrationId, [...(byRegistration.get(item.registrationId) ?? []), { id: String(item._id), description: item.description, evidenceUrls: item.evidenceUrls ?? [], status: item.status, reviewComment: item.reviewComment }]);
	const result = await Promise.all(registrations.map(async (item) => ({
		...toApiDocument(item),
		activity: map.get(String(item.activityId)) ? await activityView(map.get(String(item.activityId))!) : null,
		evidence: byRegistration.get(String(item._id)) ?? [],
	})));
	return res.json(result);
}

export async function submitCommunityActivityEvidence(req: Request, res: Response) {
	const registration = await (await getCollection("ActivityRegistration")).findOne({ activityId: req.params.id, studentId: req.user!.id, status: { $ne: "CANCELLED" } });
	if (!registration) return res.status(403).json({ error: "Register for this activity before submitting evidence." });
	if (registration.status !== "ATTENDED" && registration.status !== "EVIDENCE_SUBMITTED") return res.status(409).json({ error: "Attendance must be recorded by the activity organizer before evidence can be submitted." });
	const activity = await (await getCollection("CommunityActivity")).findOne({ _id: req.params.id });
	if (!activity || activity.status === "CANCELLED") return res.status(409).json({ error: "Evidence cannot be submitted for a cancelled activity." });
	const evidenceUrls = [...new Set(Array.isArray(req.body.evidenceUrls) ? req.body.evidenceUrls as string[] : [])];
	if (evidenceUrls.length) {
		const ownedMedia = await (await getCollection("Media")).find({ userId: req.user!.id, url: { $in: evidenceUrls } }, { projection: { url: 1 } }).toArray();
		if (ownedMedia.length !== evidenceUrls.length) return res.status(400).json({ error: "Evidence must be uploaded through the verified image upload flow." });
	}
	const evidence = { _id: randomUUID(), activityId: req.params.id, registrationId: String(registration._id), studentId: req.user!.id, description: String(req.body.description).trim(), evidenceUrls, status: "PENDING", ...(registration.isDemo === true || activity.isDemo === true ? { isDemo: true } : {}), createdAt: new Date(), updatedAt: new Date() };
	await (await getCollection("ActivityEvidence")).insertOne(evidence);
	await (await getCollection("ActivityRegistration")).updateOne({ _id: registration._id }, { $set: { status: "EVIDENCE_SUBMITTED", updatedAt: new Date() } });
	const admins = await (await getCollection("User")).find({ role: "ADMIN", status: "ACTIVE" }, { projection: { _id: 1 } }).toArray();
	if (admins.length) await (await getCollection("Notification")).insertMany(admins.map((admin) => ({ _id: randomUUID(), userId: String(admin._id), title: "Community activity evidence submitted", message: "A volunteer submitted activity evidence for review.", createdAt: new Date(), read: false })));
	const io = req.app.get("io") as { to: (room: string) => { emit: (event: string, payload: unknown) => void } } | undefined;
	if (io) io.to("role:ADMIN").emit("community:activity-evidence-submitted", { activityId: req.params.id, evidenceId: String(evidence._id) });
	return res.status(201).json(toApiDocument(evidence));
}

export async function listCommunityActivityRegistrations(req: Request, res: Response) {
	const filter = req.params.id ? { activityId: req.params.id } : {};
	const rows = await (await getCollection("ActivityRegistration")).find(filter).sort({ registeredAt: -1 }).limit(500).toArray();
	const users = rows.length ? await (await getCollection("User")).find({ _id: { $in: [...new Set(rows.map((row) => row.studentId))] } }, { projection: { name: 1, email: 1 } }).toArray() : [];
	const userMap = new Map(users.map((user) => [String(user._id), user]));
	const evidence = rows.length ? await (await getCollection("ActivityEvidence")).find({ registrationId: { $in: rows.map((row) => String(row._id)) } }).sort({ createdAt: -1 }).toArray() : [];
	const evidenceMap = new Map<string, any[]>();
	for (const item of evidence) evidenceMap.set(item.registrationId, [...(evidenceMap.get(item.registrationId) ?? []), { id: String(item._id), description: item.description, evidenceUrls: item.evidenceUrls ?? [], status: item.status, reviewComment: item.reviewComment, createdAt: item.createdAt }]);
	return res.json(rows.map((row) => ({ ...toApiDocument(row), studentName: userMap.get(String(row.studentId))?.name ?? "Student", studentEmail: userMap.get(String(row.studentId))?.email ?? "", evidence: evidenceMap.get(String(row._id)) ?? [] })));
}

export async function markCommunityActivityAttendance(req: Request, res: Response) {
	const registrations = await getCollection("ActivityRegistration");
	const registration = await registrations.findOne({ _id: req.params.registrationId });
	if (!registration) return res.status(404).json({ error: "Volunteer registration not found." });
	if (registration.status !== "REGISTERED" && registration.status !== "ATTENDED") return res.status(409).json({ error: "Attendance can only be recorded for a registered volunteer." });
	const now = new Date();
	await registrations.updateOne({ _id: registration._id, status: { $in: ["REGISTERED", "ATTENDED"] } }, { $set: { status: "ATTENDED", attendedAt: registration.attendedAt ?? now, attendanceVerifiedBy: req.user!.id, updatedAt: now } });
	await recordAdminAction(req.user!.id, "COMMUNITY_VOLUNTEER_ATTENDANCE_RECORDED", "ACTIVITY_REGISTRATION", String(registration._id), "Verified volunteer attendance.");
	await (await getCollection("Notification")).insertOne({ _id: randomUUID(), userId: registration.studentId, title: "Volunteer attendance recorded", message: "Your attendance for a community activity has been recorded. Submit evidence when ready.", createdAt: now, read: false });
	const io = req.app.get("io") as { to: (room: string) => { emit: (event: string, payload: unknown) => void } } | undefined;
	if (io) io.to(`user:${registration.studentId}`).emit("community:activity-updated", { activityId: registration.activityId, registrationId: String(registration._id), status: "ATTENDED" });
	return res.json(toApiDocument((await registrations.findOne({ _id: registration._id }))!));
}

export async function reviewCommunityActivityEvidence(req: Request, res: Response) {
	const evidenceCollection = await getCollection("ActivityEvidence");
	const evidence = await evidenceCollection.findOne({ _id: req.params.evidenceId });
	if (!evidence) return res.status(404).json({ error: "Volunteer evidence not found." });
	const status = String(req.body.status);
	const reviewComment = String(req.body.reviewComment ?? "").trim();
	if (status !== "VERIFIED" && reviewComment.length < 5) return res.status(400).json({ error: "Explain the correction or rejection decision." });
	if (["VERIFIED", "REJECTED"].includes(String(evidence.status))) return res.status(409).json({ error: "This evidence has already received a final review." });
	const now = new Date();
	const session = (await getMongoClient()).startSession();
	let pointsAwarded = 0;
	try {
		await session.withTransaction(async () => {
			const saved = await evidenceCollection.updateOne({ _id: evidence._id, status: evidence.status }, { $set: { status, reviewComment, reviewedBy: req.user!.id, reviewedAt: now, updatedAt: now } }, { session });
			if (!saved.matchedCount) throw Object.assign(new Error("Evidence changed during review. Reload and try again."), { code: "REVIEW_CONFLICT" });
			if (status === "VERIFIED") {
				const activity = await (await getCollection("CommunityActivity")).findOne({ _id: evidence.activityId }, { session });
				const registration = await (await getCollection("ActivityRegistration")).findOne({ _id: evidence.registrationId }, { session });
				if (!activity || !registration) throw new Error("Activity registration could not be found.");
				if (registration.status === "VERIFIED") throw Object.assign(new Error("This volunteer participation has already been verified."), { code: "ALREADY_VERIFIED" });
				await (await getCollection("ActivityRegistration")).updateOne({ _id: registration._id }, { $set: { status: "VERIFIED", verifiedAt: now, verifiedBy: req.user!.id, updatedAt: now } }, { session });
				const points = Number(activity.rewardPoints ?? 15);
				const reward = await awardPointsInTransaction({ userId: String(evidence.studentId), points, reason: `Verified community activity: ${activity.title}`, sourceType: "COMMUNITY_ACTIVITY_EVIDENCE_VERIFIED", sourceId: String(registration._id), session, isDemo: evidence.isDemo === true || activity.isDemo === true });
				pointsAwarded = reward.awarded ? reward.points : 0;
			}
		});
	} catch (error) {
		if ((error as { code?: string }).code === "REVIEW_CONFLICT") return res.status(409).json({ error: (error as Error).message });
		if ((error as { code?: string }).code === "ALREADY_VERIFIED") return res.status(409).json({ error: (error as Error).message });
		throw error;
	} finally { await session.endSession(); }
	const title = status === "VERIFIED" ? "Community activity evidence verified" : "Community activity evidence needs attention";
	await (await getCollection("Notification")).insertOne({ _id: randomUUID(), userId: evidence.studentId, title, message: status === "VERIFIED" ? `Your volunteer work was verified and ${pointsAwarded} points were awarded.` : reviewComment, createdAt: now, read: false, ...(evidence.isDemo === true ? { isDemo: true } : {}) });
	await recordAdminAction(req.user!.id, "COMMUNITY_ACTIVITY_EVIDENCE_REVIEWED", "ACTIVITY_EVIDENCE", String(evidence._id), `${status}: ${reviewComment}`);
	const io = req.app.get("io") as { to: (room: string) => { emit: (event: string, payload: unknown) => void } } | undefined;
	if (io) io.to(`user:${evidence.studentId}`).emit(status === "VERIFIED" ? "community:activity-verified" : "community:activity-updated", { activityId: evidence.activityId, registrationId: evidence.registrationId, evidenceId: String(evidence._id), status, pointsAwarded });
	return res.json({ ...toApiDocument((await evidenceCollection.findOne({ _id: evidence._id }))!), pointsAwarded });
}
