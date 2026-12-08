import { randomUUID } from "node:crypto";
import type { Request, Response } from "express";
import { ObjectId, type Document, type Sort } from "mongodb";
import { getCollection, toApiDocument } from "../config/db";
import { recordAdminAction } from "../services/adminAudit.service";
import { getChallengeTasks } from "../services/challengeTasks.service";
import { rejectActivity, requestActivityChanges, verifyActivity } from "../services/impact.service";

const publicStatuses = ["ACTIVE", "PUBLISHED", "PAUSED", "COMPLETED"];
const difficulties = ["Easy", "Medium", "Hard"];
const challengeCategories = ["Water", "Water Conservation", "Environment", "Education", "Energy", "Waste", "Climate", "Community", "Health", "Technology", "Agriculture", "Other"];
const publicCategoryAliases: Record<string, string[]> = {
	Water: ["Water", "Water Conservation"],
	Energy: ["Energy"],
	Waste: ["Waste"],
	Climate: ["Climate"],
	Community: ["Community"],
};
const notDeleted = { deletedAt: { $exists: false }, isDeleted: { $ne: true } };

function adminChallengeFilter() {
	return { ...notDeleted, ...(process.env.NODE_ENV === "production" ? { isDemo: { $ne: true } } : {}) };
}

function challengeIdValues(id: string) {
	return /^[\da-f]{24}$/i.test(id) ? [id, new ObjectId(id)] : [id];
}

function computedStatus(challenge: Record<string, any>, now = new Date()) {
	const status = String(challenge.status ?? "DRAFT").toUpperCase();
	if (["DRAFT", "PENDING_REVIEW", "PAUSED", "ARCHIVED"].includes(status)) return status;
	if (status === "COMPLETED") return "COMPLETED";
	const start = asDate(challenge.startDate ?? challenge.createdAt);
	const end = asDate(challenge.endDate ?? challenge.deadline) ?? (start && challenge.durationDays ? new Date(start.getTime() + Number(challenge.durationDays) * 86_400_000) : null);
	if (start && start > now) return "UPCOMING";
	if (status === "COMPLETED" || (end && end < now)) return "COMPLETED";
	return "ACTIVE";
}

function emitChallengeEvent(req: Request, eventName: string, payload: Record<string, unknown>) {
	const io = req.app.get("io") as { emit: (event: string, data: unknown) => void } | undefined;
	if (io) io.emit(eventName, payload);
}

function asDate(value: unknown): Date | null {
	if (!value) return null;
	const parsed = value instanceof Date ? value : new Date(String(value));
	return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function toPublicChallenge(challenge: Record<string, any>) {
	const { joinedUserIds: _privateJoinIds, ...fields } = challenge;
	const sdgNumbers = Array.isArray(challenge.sdgNumbers) && challenge.sdgNumbers.length
		? challenge.sdgNumbers.map(Number)
		: [Number(challenge.sdgId)].filter((id) => Number.isInteger(id) && id >= 1 && id <= 17);
	return {
		...toApiDocument(fields),
		sdgId: sdgNumbers[0] ?? Number(challenge.sdgId ?? 1),
		sdgNumbers,
		computedStatus: computedStatus(challenge),
		participants: Math.max(0, Number(challenge.participants ?? 0)),
	};
}

async function participantRows(challengeIds: string[]) {
	if (!challengeIds.length) return [];
	return (await getCollection("ChallengeParticipation")).find(
		{ challengeId: { $in: challengeIds }, status: { $ne: "WITHDRAWN" } },
		{ projection: { challengeId: 1, userId: 1, status: 1, progress: 1, joinedAt: 1 } },
	).toArray();
}

function withParticipants(challenge: Record<string, any>, rows: Array<Record<string, any>>, userId?: string) {
	const legacyIds = Array.isArray(challenge.joinedUserIds) ? challenge.joinedUserIds.filter((id: unknown): id is string => typeof id === "string") : [];
	const challengeId = String(challenge._id);
	const rowsForChallenge = rows.filter((row) => String(row.challengeId) === challengeId);
	const participantIds = new Set([...legacyIds, ...rowsForChallenge.map((row) => String(row.userId))]);
	const userParticipation = userId ? rowsForChallenge.find((row) => String(row.userId) === userId) : undefined;
	const participantCount = participantIds.size;
	const maxParticipants = Number(challenge.maxParticipants ?? 0);
	return {
		...toPublicChallenge(challenge),
		participants: participantCount,
		isFull: maxParticipants > 0 && participantCount >= maxParticipants,
		joined: Boolean(userId && (legacyIds.includes(userId) || rowsForChallenge.some((row) => String(row.userId) === userId))),
		myParticipationStatus: userParticipation?.status ?? (userId && legacyIds.includes(userId) ? "JOINED" : undefined),
	};
}

function challengeDateExpressions() {
	const start = { $convert: { input: { $ifNull: ["$startDate", "$createdAt"] }, to: "date", onError: null, onNull: null } };
	const explicitEnd = { $convert: { input: { $ifNull: ["$endDate", "$deadline"] }, to: "date", onError: null, onNull: null } };
	const duration = { $convert: { input: { $ifNull: ["$durationDays", 0] }, to: "int", onError: 0, onNull: 0 } };
	const calculatedEnd = { $cond: [{ $gt: [duration, 0] }, { $dateAdd: { startDate: start, unit: "day", amount: duration } }, null] };
	return { start, end: { $ifNull: [explicitEnd, calculatedEnd] } };
}

function parsePositiveInteger(value: unknown, fallback: number, max: number) {
	if (value === undefined) return fallback;
	const parsed = Number(value);
	return Number.isInteger(parsed) && parsed >= 1 && parsed <= max ? parsed : null;
}

export async function listChallenges(req: Request, res: Response) {
	const now = new Date();
	const rawStatus = typeof req.query.status === "string" ? req.query.status.toLowerCase() : "all";
	if (!["all", "active", "upcoming", "completed", "paused"].includes(rawStatus)) return res.status(400).json({ error: "status must be all, active, upcoming, completed, or paused." });
	const rawDifficulty = typeof req.query.difficulty === "string" ? req.query.difficulty : "";
	if (rawDifficulty && !difficulties.includes(rawDifficulty)) return res.status(400).json({ error: "difficulty must be Easy, Medium, or Hard." });
	const rawSort = typeof req.query.sort === "string" ? req.query.sort : "newest";
	if (!["newest", "popular", "deadline"].includes(rawSort)) return res.status(400).json({ error: "sort must be newest, popular, or deadline." });

	const clauses: Document[] = [
		{ status: { $in: publicStatuses } },
		{ isPublished: { $ne: false } },
		notDeleted,
	];
	if (process.env.NODE_ENV === "production") clauses.push({ isDemo: { $ne: true } });
	if (rawDifficulty) clauses.push({ difficulty: rawDifficulty });

	const requestedSdg = req.query.sdg ?? req.query.sdgId;
	if (requestedSdg !== undefined) {
		if (typeof requestedSdg !== "string") return res.status(400).json({ error: "sdg must be an integer between 1 and 17." });
		const sdg = Number(requestedSdg);
		if (!Number.isInteger(sdg) || sdg < 1 || sdg > 17) return res.status(400).json({ error: "sdg must be an integer between 1 and 17." });
		clauses.push({ $or: [{ sdgId: sdg }, { sdgNumbers: sdg }] });
	}

	const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
	if (search.length > 100) return res.status(400).json({ error: "search must be 100 characters or fewer." });
	if (search) {
		const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		clauses.push({ $or: [{ title: { $regex: escaped, $options: "i" } }, { description: { $regex: escaped, $options: "i" } }, { objective: { $regex: escaped, $options: "i" } }, { category: { $regex: escaped, $options: "i" } }, { instructions: { $regex: escaped, $options: "i" } }, { requirements: { $regex: escaped, $options: "i" } }, { "tasks.title": { $regex: escaped, $options: "i" } }, { "tasks.instructions": { $regex: escaped, $options: "i" } }] });
	}
	const category = typeof req.query.category === "string" ? req.query.category.trim() : "";
	if (category && category !== "ALL") {
		if (!challengeCategories.includes(category)) return res.status(400).json({ error: "Invalid challenge category." });
		clauses.push({ category: { $in: publicCategoryAliases[category] ?? [category] } });
	}

	const dates = challengeDateExpressions();
	if (rawStatus === "active") {
		clauses.push({ $expr: { $and: [{ $lte: [dates.start, now] }, { $or: [{ $eq: [dates.end, null] }, { $gte: [dates.end, now] }] }] } });
		clauses.push({ status: { $in: ["ACTIVE", "PUBLISHED"] } });
	} else if (rawStatus === "upcoming") {
		clauses.push({ $expr: { $gt: [dates.start, now] } });
		clauses.push({ status: { $in: ["ACTIVE", "PUBLISHED"] } });
	} else if (rawStatus === "completed") {
		clauses.push({ $or: [{ status: "COMPLETED" }, { $expr: { $and: [{ $ne: [dates.end, null] }, { $lt: [dates.end, now] }] } }] });
	} else if (rawStatus === "paused") {
		clauses.push({ status: "PAUSED" });
	}

	const mine = req.query.mine === "1" || req.query.mine === "true";
	if (mine) {
		if (!req.user) return res.status(401).json({ error: "Sign in to view your challenges." });
		const participations = await getCollection("ChallengeParticipation");
		const joinedIds = await participations.distinct("challengeId", { userId: req.user.id, status: { $ne: "WITHDRAWN" } });
		clauses.push({ $or: [{ _id: { $in: joinedIds } }, { joinedUserIds: req.user.id }] });
	}

	const page = parsePositiveInteger(req.query.page, 1, 1_000_000);
	const limit = parsePositiveInteger(req.query.limit, 9, 100);
	if (!page || !limit) return res.status(400).json({ error: "page and limit must be valid positive integers." });
	const filter = { $and: clauses };
	const sort = (rawSort === "popular" ? { participants: -1, createdAt: -1 } : rawSort === "deadline" ? { endDate: 1, deadline: 1, createdAt: -1 } : { createdAt: -1 }) as Sort;
	const challenges = await getCollection("Challenge");
	const [items, total] = await Promise.all([
		challenges.find(filter).sort(sort).skip((page - 1) * limit).limit(limit).toArray(),
		challenges.countDocuments(filter),
	]);
	const ids = items.map((item) => String(item._id));
	const rows = await participantRows(ids);
	const [userActivities, pointTransactions] = req.user && ids.length ? await Promise.all([
		(await getCollection("Activity")).find({ userId: req.user.id, challengeId: { $in: ids } }, { projection: { _id: 1, challengeId: 1, title: 1, description: 1, status: 1, points: 1, quantity: 1, evidenceUrl: 1, evidenceUrls: 1, measurableResult: 1, completionDate: 1, completedTaskIds: 1, reviewNote: 1, createdAt: 1, reviewedAt: 1, isDemo: 1 } }).sort({ createdAt: -1 }).toArray(),
		(await getCollection("PointsTransaction")).find({ userId: req.user.id, sourceType: "CHALLENGE_COMPLETED", sourceId: { $in: ids } }, { projection: { sourceId: 1, points: 1 } }).toArray(),
	]) : [[], []];
	const activitiesByChallenge = new Map<string, Array<Record<string, any>>>();
	for (const activity of userActivities) {
		const key = String(activity.challengeId);
		activitiesByChallenge.set(key, [...(activitiesByChallenge.get(key) ?? []), activity]);
	}
	const pointsByChallenge = new Map(pointTransactions.map((transaction) => [String(transaction.sourceId), Number(transaction.points ?? 0)]));
	return res.json({
		items: items.map((item) => {
			const challenge = withParticipants(item, rows, req.user?.id);
			if (!req.user) return challenge;
			const challengeId = String(item._id);
			const submissions = activitiesByChallenge.get(challengeId) ?? [];
			const verified = submissions.filter((submission) => submission.status === "VERIFIED").length;
			const pending = submissions.filter((submission) => submission.status === "PENDING" || submission.status === "NEEDS_INFO").length;
			const required = Math.max(1, Number(item.requiredSubmissions ?? 1));
			const participation = rows.find((row) => String(row.challengeId) === challengeId && String(row.userId) === req.user!.id);
			return {
				...challenge,
				myParticipationStatus: participation?.status ?? (challenge.joined ? "JOINED" : undefined),
				myProgress: { submitted: submissions.length, pending, verified, completionPercent: Math.min(100, Math.round((verified / required) * 100)), requiredSubmissions: required },
				mySubmissions: submissions.map(toApiDocument),
				challengePointsEarned: pointsByChallenge.get(challengeId) ?? 0,
			};
		}),
		pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
	});
}

export async function getChallengeStats(_req: Request, res: Response) {
	const challenges = await getCollection("Challenge");
	const baseFilter: Record<string, unknown> = { status: { $in: publicStatuses }, isPublished: { $ne: false }, ...notDeleted };
	if (process.env.NODE_ENV === "production") baseFilter.isDemo = { $ne: true };
	const now = new Date();
	const allChallenges = await challenges.find(baseFilter, { projection: { _id: 1, status: 1, startDate: 1, endDate: 1, deadline: 1, durationDays: 1, createdAt: 1, joinedUserIds: 1 } }).toArray();
	const challengeIds = allChallenges.map((challenge) => String(challenge._id));
	const [participationRecords, verifiedActions] = await Promise.all([
		challengeIds.length ? (await getCollection("ChallengeParticipation")).find({ challengeId: { $in: challengeIds }, status: { $ne: "WITHDRAWN" } }, { projection: { challengeId: 1, userId: 1 } }).toArray() : Promise.resolve([]),
		challengeIds.length ? (await getCollection("Activity")).countDocuments({ status: "VERIFIED", challengeId: { $in: challengeIds }, isDemo: { $ne: true } }) : Promise.resolve(0),
	]);
	let activeChallenges = 0;
	let upcomingChallenges = 0;
	let completedChallenges = 0;
	const participantIds = new Set<string>();
	for (const challenge of allChallenges) {
		const state = computedStatus(challenge, now);
		if (state === "ACTIVE") activeChallenges += 1;
		if (state === "UPCOMING") upcomingChallenges += 1;
		if (state === "COMPLETED") completedChallenges += 1;
		for (const id of Array.isArray(challenge.joinedUserIds) ? challenge.joinedUserIds : []) if (typeof id === "string") participantIds.add(id);
	}
	for (const record of participationRecords) if (typeof record.userId === "string") participantIds.add(record.userId);
	return res.json({ activeChallenges, upcomingChallenges, completedChallenges, participants: participantIds.size, verifiedActions });
}

export async function getAdminChallengeStats(_req: Request, res: Response) {
	const now = new Date();
	const items = await (await getCollection("Challenge")).find(adminChallengeFilter(), { projection: { _id: 1, status: 1, startDate: 1, endDate: 1, deadline: 1, durationDays: 1, createdAt: 1, isPublished: 1 } }).toArray();
	const allIds = items.map((item) => String(item._id));
	const publicIds = items.filter((item) => publicStatuses.includes(String(item.status).toUpperCase()) && item.isPublished !== false).map((item) => String(item._id));
	const pendingSubmissions = allIds.length ? await (await getCollection("Activity")).countDocuments({ challengeId: { $in: allIds }, status: { $in: ["PENDING", "NEEDS_INFO"] } }) : 0;
	const stats = { total: items.length, drafts: 0, pendingReview: 0, published: publicIds.length, active: 0, upcoming: 0, completed: 0, expired: 0, archived: 0, pendingSubmissions };
	for (const challenge of items) {
		const status = String(challenge.status ?? "DRAFT").toUpperCase();
		if (status === "DRAFT") stats.drafts += 1;
		else if (status === "PENDING_REVIEW") stats.pendingReview += 1;
		else if (status === "ARCHIVED") stats.archived += 1;
		else if (status === "COMPLETED") stats.completed += 1;
		else {
			const computed = computedStatus(challenge, now);
			if (computed === "ACTIVE") stats.active += 1;
			else if (computed === "UPCOMING") stats.upcoming += 1;
			else if (computed === "COMPLETED") stats.expired += 1;
		}
	}
	return res.json(stats);
}

export async function getAdminChallengeSubmissions(req: Request, res: Response) {
	const challengeId = String(req.params.id);
	const challenge = await (await getCollection("Challenge")).findOne({ _id: challengeId, ...adminChallengeFilter() });
	if (!challenge) return res.status(404).json({ error: "Challenge not found." });
	const rows = await (await getCollection("Activity")).find({ challengeId }).sort({ createdAt: -1 }).toArray();
	const userIds = [...new Set(rows.map((row) => String(row.userId ?? "")).filter(Boolean))];
	const users = userIds.length ? await (await getCollection("User")).find({ _id: { $in: userIds } }, { projection: { name: 1, email: 1 } }).toArray() : [];
	const userMap = new Map(users.map((user) => [String(user._id), user]));
	return res.json(rows.map((row) => ({ ...toApiDocument(row), studentName: userMap.get(String(row.userId))?.name ?? "SustainX member", studentEmail: userMap.get(String(row.userId))?.email ?? "" })));
}

export async function getAllAdminChallengeSubmissions(_req: Request, res: Response) {
	const rows = await (await getCollection("Activity")).find({ challengeId: { $exists: true, $nin: [null, ""] } }).sort({ createdAt: -1 }).limit(500).toArray();
	const challengeIds = [...new Set(rows.map((row) => String(row.challengeId)))];
	const studentIds = [...new Set(rows.map((row) => String(row.userId ?? "")).filter(Boolean))];
	const [challenges, students] = await Promise.all([
		challengeIds.length ? (await getCollection("Challenge")).find({ _id: { $in: challengeIds }, ...adminChallengeFilter() }, { projection: { title: 1, slug: 1 } }).toArray() : Promise.resolve([]),
		studentIds.length ? (await getCollection("User")).find({ _id: { $in: studentIds } }, { projection: { name: 1, email: 1, studentId: 1 } }).toArray() : Promise.resolve([]),
	]);
	const challengeMap = new Map(challenges.map((challenge) => [String(challenge._id), challenge]));
	const studentMap = new Map(students.map((student) => [String(student._id), student]));
	return res.json(rows.map((row) => {
		const challengeId = String(row.challengeId);
		const studentId = String(row.userId ?? "");
		const challenge = challengeMap.get(challengeId);
		const student = studentMap.get(studentId);
		return {
			...toApiDocument(row),
			challengeId,
			challengeTitle: String(challenge?.title ?? "Challenge unavailable"),
			challengeSlug: String(challenge?.slug ?? ""),
			studentId,
			studentName: String(student?.name ?? "SustainX member"),
			studentEmail: String(student?.email ?? ""),
			studentNumber: String(student?.studentId ?? ""),
		};
	}));
}

export async function reviewChallengeSubmission(req: Request, res: Response) {
	const challengeId = String(req.params.id);
	const challenge = await (await getCollection("Challenge")).findOne({ _id: challengeId, ...adminChallengeFilter() });
	if (!challenge) return res.status(404).json({ error: "Challenge not found." });
	const submissionId = String(req.params.submissionId);
	const submission = await (await getCollection("Activity")).findOne({ _id: submissionId, challengeId, status: { $in: ["PENDING", "NEEDS_INFO"] } });
	if (!submission) return res.status(404).json({ error: "Pending challenge submission was not found." });
	const status = String(req.body.status).toUpperCase();
	let reviewed: Record<string, any> | null;
	if (status === "VERIFIED") reviewed = await verifyActivity(submissionId, req.body.reviewNote, req.user!.id);
	else if (status === "NEEDS_INFO") reviewed = await requestActivityChanges(submissionId, req.body.reviewNote, req.user!.id);
	else reviewed = await rejectActivity(submissionId, req.body.reviewNote, req.user!.id);
	if (!reviewed) return res.status(404).json({ error: "Challenge submission was not found." });
	const userId = String(submission.userId);
	const now = new Date();
	const message = status === "VERIFIED" ? `Your submission for ${challenge.title} was verified.` : req.body.reviewNote || (status === "NEEDS_INFO" ? `Your submission for ${challenge.title} needs more information.` : `Your submission for ${challenge.title} was not accepted.`);
	if (status !== "VERIFIED") {
		await (await getCollection("Notification")).insertOne({ _id: randomUUID(), userId, title: status === "NEEDS_INFO" ? "Challenge submission needs changes" : "Challenge submission rejected", message, read: false, createdAt: now });
	}
	const participation = status === "VERIFIED"
		? await (await getCollection("ChallengeParticipation")).findOne({ challengeId, userId }, { projection: { status: 1 } })
		: null;
	const io = req.app.get("io") as { to: (room: string) => { emit: (event: string, payload: unknown) => void } } | undefined;
	const payload = { challengeId, submissionId, status, reviewNote: req.body.reviewNote ?? "", message };
	if (io) {
		io.to(`user:${userId}`).emit("notification:new", { title: status === "VERIFIED" ? "Challenge submission verified" : status === "NEEDS_INFO" ? "Challenge submission needs changes" : "Challenge submission rejected", body: message, createdAt: now });
		const specificEvent = status === "VERIFIED" ? "challenge:submission-approved" : status === "NEEDS_INFO" ? "challenge:submission-changes-requested" : "challenge:submission-rejected";
		io.to(`user:${userId}`).emit(specificEvent, payload);
		io.to(`user:${userId}`).emit("challenge:submission-reviewed", payload);
		if (participation?.status === "COMPLETED") io.to(`user:${userId}`).emit("challenge:completed", { challengeId, submissionId, status: "COMPLETED", message: `You completed ${challenge.title}.` });
	}
	await recordAdminAction(req.user!.id, `CHALLENGE_SUBMISSION_${status}`, "ACTIVITY", submissionId, `${submission.title} for ${challenge.title} was ${status.toLowerCase()}.`);
	return res.json({ ...reviewed, challengeId });
}

export async function getChallenge(req: Request, res: Response) {
	const lookup = String(req.params.id);
	const isAdminPreview = req.user?.role === "ADMIN";
	const challenge = await (await getCollection("Challenge")).findOne({
		$or: [{ _id: { $in: challengeIdValues(lookup) } }, { slug: lookup }],
		...(isAdminPreview ? adminChallengeFilter() : notDeleted),
	});
	const isPublic = challenge
		&& publicStatuses.includes(String(challenge.status).toUpperCase())
		&& challenge.isPublished !== false;
	if (!challenge || (!isAdminPreview && !isPublic) || (process.env.NODE_ENV === "production" && challenge.isDemo === true)) return res.status(404).json({ error: "Challenge not found." });
	const challengeId = String(challenge._id);
	const tasks = getChallengeTasks(challenge);
	const relatedProjectIds = Array.isArray(challenge.relatedProjectIds) && challenge.relatedProjectIds.length
		? challenge.relatedProjectIds.map(String)
		: challenge.relatedProjectId ? [String(challenge.relatedProjectId)] : [];
	const [rows, userActivities, relatedProjects, organizer, taskProgress, completionReward] = await Promise.all([
		participantRows([String(challenge._id)]),
		req.user ? (await getCollection("Activity")).find({ challengeId, userId: req.user.id }).sort({ createdAt: -1 }).toArray() : Promise.resolve([]),
		relatedProjectIds.length ? (await getCollection("Project")).find({ _id: { $in: relatedProjectIds }, status: { $in: ["PUBLISHED", "ACTIVE", "COMPLETED"] }, visibility: { $ne: "PRIVATE" }, isPublished: { $ne: false }, deletedAt: { $exists: false }, isDeleted: { $ne: true }, ...(process.env.NODE_ENV === "production" ? { isDemo: { $ne: true } } : {}) }, { projection: { title: 1, description: 1, imageUrl: 1 } }).toArray() : Promise.resolve([]),
		challenge.createdBy ? (await getCollection("User")).findOne({ _id: String(challenge.createdBy) }, { projection: { name: 1 } }) : Promise.resolve(null),
		req.user ? (await getCollection("ChallengeTaskProgress")).find({ challengeId, userId: req.user.id }).toArray() : Promise.resolve([]),
		req.user ? (await getCollection("PointsTransaction")).findOne({ userId: req.user.id, sourceType: "CHALLENGE_COMPLETED", sourceId: challengeId }, { projection: { points: 1 } }) : Promise.resolve(null),
	]);
	const participant = withParticipants(challenge, rows, req.user?.id);
	const verified = userActivities.filter((activity) => activity.status === "VERIFIED").length;
	const pending = userActivities.filter((activity) => activity.status === "PENDING" || activity.status === "NEEDS_INFO").length;
	const required = Math.max(1, Number(challenge.requiredSubmissions ?? 1));
	const completionPercent = Math.min(100, Math.round((verified / required) * 100));
	return res.json({
		...participant,
		objective: String(challenge.objective ?? ""),
		termsAndSafety: String(challenge.termsAndSafety ?? ""),
		organizerName: String(organizer?.name ?? "SustainX"),
		instructions: Array.isArray(challenge.instructions) ? challenge.instructions : [],
		requirements: Array.isArray(challenge.requirements) ? challenge.requirements : [],
		tasks,
		relatedProjects: relatedProjects.map((project) => ({ id: String(project._id), title: String(project.title ?? "Related impact project"), description: String(project.description ?? ""), imageUrl: String(project.imageUrl ?? "") })),
		relatedProject: relatedProjects[0] ? { id: String(relatedProjects[0]._id), title: String(relatedProjects[0].title ?? "Related impact project"), description: String(relatedProjects[0].description ?? ""), imageUrl: String(relatedProjects[0].imageUrl ?? "") } : null,
		myTaskProgress: taskProgress.map((progress) => toApiDocument(progress)),
		mySubmissions: userActivities.map((submission) => toApiDocument(submission)),
		challengePointsEarned: Number(completionReward?.points ?? 0),
		myProgress: { submitted: userActivities.length, pending, verified, completionPercent, requiredSubmissions: required },
	});
}

export async function updateChallengeTaskProgress(req: Request, res: Response) {
	const challenge = await (await getCollection("Challenge")).findOne({ _id: req.params.id, ...notDeleted });
	if (!challenge || challenge.isPublished === false || !publicStatuses.includes(String(challenge.status).toUpperCase()) || (process.env.NODE_ENV === "production" && challenge.isDemo === true)) return res.status(404).json({ error: "Challenge not found." });
	if (computedStatus(challenge) !== "ACTIVE") return res.status(409).json({ error: "This challenge is not accepting activity updates." });
	const challengeId = String(challenge._id);
	const userId = req.user!.id;
	const participation = await (await getCollection("ChallengeParticipation")).findOne({ challengeId, userId, status: { $ne: "WITHDRAWN" } });
	const legacyJoined = Array.isArray(challenge.joinedUserIds) && challenge.joinedUserIds.includes(userId);
	if (!participation && !legacyJoined) return res.status(403).json({ error: "Join this challenge before tracking activity." });
	if (participation?.status === "COMPLETED") return res.status(409).json({ error: "This challenge is already complete for your account." });
	const task = getChallengeTasks(challenge).find((item) => item.id === String(req.params.taskId));
	if (!task) return res.status(404).json({ error: "Challenge activity not found." });
	const lockedSubmission = await (await getCollection("Activity")).findOne({ challengeId, userId, status: "PENDING" }, { projection: { _id: 1 } });
	if (lockedSubmission) return res.status(409).json({ error: "Activity tracking is locked while a submission is under review." });
	const now = new Date();
	const completed = req.body.completed === true;
	const submitter = await (await getCollection("User")).findOne({ _id: userId }, { projection: { isDemo: 1 } });
	const progress = {
		challengeId, userId, taskId: task.id,
		...(challenge.isDemo === true || submitter?.isDemo === true ? { isDemo: true } : {}),
		completed,
		status: completed ? "SELF_REPORTED" : "NOT_STARTED",
		description: String(req.body.description ?? "").trim(),
		evidenceUrls: Array.isArray(req.body.evidenceUrls) ? req.body.evidenceUrls : [],
		completedAt: completed ? now : null,
		updatedAt: now,
	};
	await (await getCollection("ChallengeTaskProgress")).updateOne(
		{ challengeId, userId, taskId: task.id },
		{ $set: progress, $setOnInsert: { _id: randomUUID(), createdAt: now, ...(challenge.isDemo === true || submitter?.isDemo === true ? { isDemo: true } : {}) } },
		{ upsert: true },
	);
	await (await getCollection("ChallengeParticipation")).updateOne(
		{ challengeId, userId },
		{ $set: { status: completed ? "IN_PROGRESS" : (participation?.status ?? "JOINED"), updatedAt: now }, $setOnInsert: { _id: randomUUID(), progress: 0, joinedAt: now, createdAt: now, ...(challenge.isDemo === true || submitter?.isDemo === true ? { isDemo: true } : {}) } },
		{ upsert: true },
	);
	return res.json({ ...toApiDocument(progress), message: completed ? "Self-reported progress saved. Admin verification is still required." : "Activity marked as not started." });
}

export async function resubmitChallengeSubmission(req: Request, res: Response) {
	const challenge = await (await getCollection("Challenge")).findOne({ _id: req.params.id, ...notDeleted });
	if (!challenge || challenge.isPublished === false || !publicStatuses.includes(String(challenge.status).toUpperCase()) || (process.env.NODE_ENV === "production" && challenge.isDemo === true)) return res.status(404).json({ error: "Challenge not found." });
	if (computedStatus(challenge) !== "ACTIVE") return res.status(409).json({ error: "This challenge is no longer accepting submissions." });
	const challengeId = String(challenge._id);
	const userId = req.user!.id;
	const submission = await (await getCollection("Activity")).findOne({ _id: String(req.params.submissionId), challengeId, userId, status: "NEEDS_INFO" });
	if (!submission) return res.status(404).json({ error: "Submission requiring changes was not found." });
	const participation = await (await getCollection("ChallengeParticipation")).findOne({ challengeId, userId, status: { $ne: "WITHDRAWN" } });
	const legacyJoined = Array.isArray(challenge.joinedUserIds) && challenge.joinedUserIds.includes(userId);
	if (!participation && !legacyJoined) return res.status(403).json({ error: "Join this challenge before resubmitting evidence." });
	const tasks = getChallengeTasks(challenge);
	const taskRows = await (await getCollection("ChallengeTaskProgress")).find({ challengeId, userId, completed: true, taskId: { $in: tasks.map((task) => task.id) } }).toArray();
	if (taskRows.length < tasks.length) return res.status(409).json({ error: "Complete each configured activity before submitting this challenge." });
	const evidenceUrls = [...new Set([...(Array.isArray(req.body.evidenceUrls) ? req.body.evidenceUrls : []), ...(req.body.evidenceUrl ? [String(req.body.evidenceUrl)] : [])])];
	if (["PHOTO", "PHOTO_AND_DESCRIPTION", "DOCUMENT", "DAILY_LOG"].includes(String(challenge.evidenceType ?? "PHOTO_AND_DESCRIPTION")) && !evidenceUrls.length) return res.status(400).json({ error: "Attach evidence as required by this challenge." });
	const now = new Date();
	const update = await (await getCollection("Activity")).updateOne(
		{ _id: submission._id, status: "NEEDS_INFO", userId },
		{
			$set: {
				title: String(req.body.title).trim(), description: String(req.body.description).trim(), location: String(req.body.location ?? "Challenge activity").trim(),
				measurableResult: String(req.body.measurableResult ?? "").trim(), completionDate: req.body.completionDate ? new Date(req.body.completionDate) : now,
				evidenceUrls, evidenceUrl: evidenceUrls[0] ?? "", completedTaskIds: tasks.map((task) => task.id), quantity: Number(req.body.quantity ?? 1),
				status: "PENDING", points: 0, reviewNote: null, reviewedAt: null, resubmittedAt: now, updatedAt: now,
			},
		},
	);
	if (!update.modifiedCount) return res.status(409).json({ error: "This submission has already been updated." });
	const updated = await (await getCollection("Activity")).findOne({ _id: submission._id });
	return res.json(toApiDocument(updated));
}

export async function joinChallenge(req: Request, res: Response) {
	const challenges = await getCollection("Challenge");
	const challenge = await challenges.findOne({ _id: req.params.id, ...notDeleted });
	if (!challenge || challenge.isPublished === false || !publicStatuses.includes(String(challenge.status).toUpperCase()) || (process.env.NODE_ENV === "production" && challenge.isDemo === true)) return res.status(404).json({ error: "Challenge not found." });
	if (computedStatus(challenge) !== "ACTIVE") return res.status(400).json({ error: "This challenge is not currently accepting participants." });

	const userId = req.user!.id;
	const challengeId = String(challenge._id);
	const participantUser = await (await getCollection("User")).findOne({ _id: userId }, { projection: { isDemo: 1 } });
	const legacyIds = Array.isArray(challenge.joinedUserIds) ? challenge.joinedUserIds : [];
	const participations = await getCollection("ChallengeParticipation");
	const existing = await participations.findOne({ challengeId, userId });
	if (existing && existing.status !== "WITHDRAWN") {
		const rows = await participantRows([challengeId]);
		return res.json({ id: challengeId, joined: true, participants: withParticipants(challenge, rows, userId).participants, message: "Your participation has been registered." });
	}
	const needsNewSpot = !legacyIds.includes(userId);
	const maxParticipants = Number(challenge.maxParticipants ?? 0);
	let spotReserved = false;
	if (needsNewSpot && maxParticipants > 0) {
		const reservation = await challenges.updateOne(
			{ _id: challenge._id, $expr: { $lt: [{ $ifNull: ["$participants", 0] }, maxParticipants] } },
			{ $inc: { participants: 1 }, $set: { updatedAt: new Date() } },
		);
		if (!reservation.modifiedCount) return res.status(409).json({ error: "This challenge has reached its participant limit." });
		spotReserved = true;
	}
	let newlyJoined = false;
	try {
		if (existing?.status === "WITHDRAWN") {
			const result = await participations.updateOne({ challengeId, userId, status: "WITHDRAWN" }, { $set: { status: "JOINED", rejoinedAt: new Date(), updatedAt: new Date() } });
			newlyJoined = result.modifiedCount > 0;
			if (!newlyJoined) throw Object.assign(new Error("Challenge membership changed during join."), { code: 11000 });
		} else if (!existing) {
			const result = await participations.updateOne(
				{ challengeId, userId },
				{ $setOnInsert: { _id: randomUUID(), challengeId, userId, status: "JOINED", progress: 0, joinedAt: new Date(), createdAt: new Date(), ...(challenge.isDemo === true || participantUser?.isDemo === true ? { isDemo: true } : {}) } },
				{ upsert: true },
			);
			newlyJoined = result.upsertedCount > 0;
			if (!newlyJoined) throw Object.assign(new Error("Challenge membership changed during join."), { code: 11000 });
		}
		if (newlyJoined && needsNewSpot && !spotReserved) await challenges.updateOne({ _id: challenge._id }, { $inc: { participants: 1 } });
	} catch (error) {
		if (spotReserved) await challenges.updateOne({ _id: challenge._id }, { $inc: { participants: -1 } });
		if ((error as { code?: number }).code !== 11000) throw error;
	}
	const rows = await participantRows([challengeId]);
	if (newlyJoined) emitChallengeEvent(req, "challenge:updated", { challengeId, participants: withParticipants(challenge, rows, userId).participants });
	return res.json({ id: challengeId, joined: true, participants: withParticipants(challenge, rows, userId).participants, message: "Your participation has been registered." });
}

export async function withdrawChallenge(req: Request, res: Response) {
	const challenges = await getCollection("Challenge");
	const challenge = await challenges.findOne({ _id: req.params.id, ...notDeleted });
	if (!challenge) return res.status(404).json({ error: "Challenge not found." });
	const challengeId = String(challenge._id);
	const userId = req.user!.id;
	const participations = await getCollection("ChallengeParticipation");
	const existing = await participations.findOne({ challengeId, userId });
	const legacyJoined = Array.isArray(challenge.joinedUserIds) && challenge.joinedUserIds.includes(userId);
	if (!existing && !legacyJoined) return res.status(409).json({ error: "You have not joined this challenge." });
	if (existing?.status === "COMPLETED") return res.status(409).json({ error: "Completed challenge participation is part of your history and cannot be withdrawn." });

	let membershipChanged = false;
	if (existing?.status !== "WITHDRAWN") {
		const result = await participations.updateOne(
			{ challengeId, userId, status: { $ne: "WITHDRAWN" } },
			{
				$set: { status: "WITHDRAWN", withdrawnAt: new Date(), updatedAt: new Date() },
				$setOnInsert: { _id: randomUUID(), challengeId, userId, joinedAt: new Date(), createdAt: new Date(), progress: 0 },
			},
			{ upsert: !existing && legacyJoined },
		);
		membershipChanged = result.modifiedCount > 0 || result.upsertedCount > 0;
	}
	const legacyUpdate = await challenges.updateOne(
		{ _id: challenge._id, joinedUserIds: userId },
		[{ $set: { joinedUserIds: { $filter: { input: { $ifNull: ["$joinedUserIds", []] }, as: "memberId", cond: { $ne: ["$$memberId", userId] } } } } }],
	);
	membershipChanged ||= legacyUpdate.modifiedCount > 0;
	if (membershipChanged) {
		const latestChallenge = await challenges.findOne({ _id: challenge._id });
		const rows = await participantRows([challengeId]);
		await challenges.updateOne({ _id: challenge._id }, { $set: { participants: withParticipants(latestChallenge ?? challenge, rows).participants } });
		emitChallengeEvent(req, "challenge:updated", { challengeId, participants: withParticipants(latestChallenge ?? challenge, rows).participants });
	}
	return res.json({ id: challengeId, joined: false, withdrawn: true });
}

export async function getAdminChallenges(_req: Request, res: Response) {
	const items = await (await getCollection("Challenge")).find(adminChallengeFilter()).sort({ createdAt: -1 }).toArray();
	const rows = await participantRows(items.map((item) => String(item._id)));
	return res.json(items.map((item) => withParticipants(item, rows)));
}

export async function createChallenge(req: Request, res: Response) {
	const now = new Date();
	const startDate = new Date(req.body.startDate);
	const endDate = new Date(req.body.endDate);
	if (startDate >= endDate) return res.status(400).json({ error: "The end date must be after the start date." });
	const relatedProjectIds = [...new Set(Array.isArray(req.body.relatedProjectIds) ? req.body.relatedProjectIds.map(String) : req.body.relatedProjectId ? [String(req.body.relatedProjectId)] : [])];
	if (relatedProjectIds.length) {
		const relatedCount = await (await getCollection("Project")).countDocuments({ _id: { $in: relatedProjectIds }, status: { $in: ["PUBLISHED", "ACTIVE", "COMPLETED"] }, visibility: { $ne: "PRIVATE" }, isPublished: { $ne: false }, deletedAt: { $exists: false }, isDeleted: { $ne: true }, ...(process.env.NODE_ENV === "production" ? { isDemo: { $ne: true } } : {}) });
		if (relatedCount !== relatedProjectIds.length) return res.status(400).json({ error: "Choose only published public projects to relate to this challenge." });
	}
	const slugBase = String(req.body.title).toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 100) || "challenge";
	const id = randomUUID();
	const challenge = {
		_id: id,
		title: String(req.body.title).trim(),
		slug: `${slugBase}-${id.slice(0, 8)}`,
		description: String(req.body.description).trim(),
		instructions: req.body.instructions ?? [],
		requirements: req.body.requirements ?? [],
		objective: String(req.body.objective ?? "").trim(),
		termsAndSafety: String(req.body.termsAndSafety ?? "").trim(),
		tasks: (req.body.tasks ?? []).map((task: Record<string, string>) => ({ id: randomUUID(), title: task.title.trim(), instructions: task.instructions.trim(), evidenceType: task.evidenceType ?? req.body.evidenceType ?? "PHOTO_AND_DESCRIPTION" })),
		coverImageUrl: req.body.coverImageUrl ?? "",
		category: req.body.category ?? "Other",
		evidenceType: req.body.evidenceType ?? "PHOTO_AND_DESCRIPTION",
		sdgNumbers: req.body.sdgNumbers,
		sdgId: req.body.sdgNumbers[0],
		difficulty: req.body.difficulty,
		points: req.body.points,
		startDate,
		endDate,
		deadline: endDate,
		durationDays: Math.max(1, Number(req.body.durationDays ?? Math.ceil((endDate.getTime() - startDate.getTime()) / 86_400_000))),
		requiredSubmissions: req.body.requiredSubmissions ?? 1,
		maxParticipants: req.body.maxParticipants ?? null,
		relatedProjectIds,
		relatedProjectId: relatedProjectIds[0] ?? null,
		status: "DRAFT",
		isPublished: false,
		publishedAt: null,
		participants: 0,
		createdBy: req.user!.id,
		createdAt: now,
		updatedAt: now,
	};
	await (await getCollection("Challenge")).insertOne(challenge);
	await recordAdminAction(req.user!.id, "CHALLENGE_CREATED", "CHALLENGE", id, `Created draft challenge ${challenge.title}.`);
	return res.status(201).json(toApiDocument(challenge));
}

export async function updateChallenge(req: Request, res: Response) {
	const challenges = await getCollection("Challenge");
	const current = await challenges.findOne({ _id: req.params.id, ...adminChallengeFilter() });
	if (!current) return res.status(404).json({ error: "Challenge not found." });
	const update: Record<string, unknown> = { updatedAt: new Date() };
	for (const key of ["title", "description", "instructions", "requirements", "objective", "termsAndSafety", "coverImageUrl", "category", "evidenceType", "sdgNumbers", "difficulty", "points", "requiredSubmissions", "durationDays", "maxParticipants", "relatedProjectId", "status"] as const) {
		if (req.body[key] !== undefined) update[key] = req.body[key];
	}
	if (Array.isArray(req.body.tasks)) update.tasks = req.body.tasks.map((task: Record<string, string>, index: number) => ({ id: String(current.tasks?.[index]?.id ?? randomUUID()), title: task.title.trim(), instructions: task.instructions.trim(), evidenceType: task.evidenceType ?? req.body.evidenceType ?? current.evidenceType ?? "PHOTO_AND_DESCRIPTION" }));
	if (req.body.sdgNumbers) update.sdgId = req.body.sdgNumbers[0];
	if (req.body.startDate !== undefined) update.startDate = new Date(req.body.startDate);
	if (req.body.endDate !== undefined) { update.endDate = new Date(req.body.endDate); update.deadline = new Date(req.body.endDate); }
	const selectedRelatedIds = req.body.relatedProjectIds !== undefined
		? [...new Set((req.body.relatedProjectIds as string[]).map(String))]
		: req.body.relatedProjectId !== undefined
			? (req.body.relatedProjectId ? [String(req.body.relatedProjectId)] : [])
			: undefined;
	if (selectedRelatedIds) {
		if (selectedRelatedIds.length) {
			const relatedCount = await (await getCollection("Project")).countDocuments({ _id: { $in: selectedRelatedIds }, status: { $in: ["PUBLISHED", "ACTIVE", "COMPLETED"] }, visibility: { $ne: "PRIVATE" }, isPublished: { $ne: false }, deletedAt: { $exists: false }, isDeleted: { $ne: true }, ...(process.env.NODE_ENV === "production" ? { isDemo: { $ne: true } } : {}) });
			if (relatedCount !== selectedRelatedIds.length) return res.status(400).json({ error: "Choose only published public projects to relate to this challenge." });
		}
		update.relatedProjectIds = selectedRelatedIds;
		update.relatedProjectId = selectedRelatedIds[0] ?? null;
	}
	const nextStart = asDate(update.startDate ?? current.startDate);
	const nextEnd = asDate(update.endDate ?? current.endDate ?? current.deadline);
	if (nextStart && nextEnd && nextStart >= nextEnd) return res.status(400).json({ error: "The end date must be after the start date." });
	if (update.status === "PENDING_REVIEW" && current.status !== "DRAFT") return res.status(409).json({ error: "Only a draft challenge can be submitted for review." });
	if (update.status === "ACTIVE" && !["PENDING_REVIEW", "PAUSED", "ACTIVE", "PUBLISHED"].includes(String(current.status))) return res.status(409).json({ error: "Submit this draft for review before publishing it." });
	if (update.status === "PAUSED" && !["ACTIVE", "PUBLISHED"].includes(String(current.status))) return res.status(409).json({ error: "Only a published challenge can be paused." });
	if (update.status === "COMPLETED" && !["ACTIVE", "PUBLISHED", "PAUSED"].includes(String(current.status))) return res.status(409).json({ error: "Only a published challenge can be closed." });
	if (update.status === "DRAFT" && current.status !== "PENDING_REVIEW") return res.status(409).json({ error: "Only a challenge awaiting review can return to draft." });
	if (update.status === "ACTIVE" && (!nextStart || !nextEnd)) return res.status(400).json({ error: "Set valid start and end dates before publishing." });
	if (update.status === "ACTIVE" && nextEnd && nextEnd <= new Date()) return res.status(400).json({ error: "Set an end date in the future before publishing or resuming." });
	if (update.status === "ACTIVE" && !(update.instructions ?? current.instructions)?.length) return res.status(400).json({ error: "Add clear student instructions before publishing." });
	if (update.status === "ACTIVE" && !(update.requirements ?? current.requirements)?.length) return res.status(400).json({ error: "Add completion requirements before publishing." });
	if (update.status === "ACTIVE") { update.isPublished = true; update.publishedAt = current.publishedAt ?? new Date(); }
	if (["DRAFT", "PENDING_REVIEW"].includes(String(update.status))) update.isPublished = false;
	if (update.status === "PAUSED" || update.status === "COMPLETED") update.isPublished = true;
	const result = await challenges.updateOne({ _id: req.params.id }, { $set: update });
	if (!result.matchedCount) return res.status(404).json({ error: "Challenge not found." });
	const updated = await challenges.findOne({ _id: req.params.id });
	await recordAdminAction(req.user!.id, "CHALLENGE_UPDATED", "CHALLENGE", String(req.params.id), `Updated challenge ${current.title}.`);
	const state = String(updated?.status ?? "").toUpperCase();
	const eventName = state === "ACTIVE" ? "challenge:published" : state === "PAUSED" ? "challenge:paused" : state === "COMPLETED" ? "challenge:closed" : "challenge:updated";
	emitChallengeEvent(req, eventName, { challengeId: String(req.params.id), status: state });
	return res.json(toPublicChallenge(updated!));
}

export async function archiveChallenge(req: Request, res: Response) {
	const result = await (await getCollection("Challenge")).updateOne(
		{ _id: req.params.id, ...adminChallengeFilter() },
		{ $set: { status: "ARCHIVED", isPublished: false, updatedAt: new Date() } },
	);
	if (!result.matchedCount) return res.status(404).json({ error: "Challenge not found." });
	await recordAdminAction(req.user!.id, "CHALLENGE_ARCHIVED", "CHALLENGE", String(req.params.id), "Archived a challenge.");
	emitChallengeEvent(req, "challenge:updated", { challengeId: String(req.params.id), status: "ARCHIVED" });
	return res.json({ id: req.params.id, status: "ARCHIVED" });
}

export async function getChallengeParticipants(req: Request, res: Response) {
	const challenge = await (await getCollection("Challenge")).findOne({ _id: req.params.id, ...adminChallengeFilter() });
	if (!challenge) return res.status(404).json({ error: "Challenge not found." });
	const records = await (await getCollection("ChallengeParticipation")).find({ challengeId: String(challenge._id), status: { $ne: "WITHDRAWN" } }).sort({ joinedAt: -1 }).toArray();
	const legacyIds = Array.isArray(challenge.joinedUserIds) ? challenge.joinedUserIds.filter((id: unknown): id is string => typeof id === "string") : [];
	const recordIds = new Set(records.map((record) => String(record.userId)));
	const allIds = [...new Set([...recordIds, ...legacyIds])];
	const users = allIds.length ? await (await getCollection("User")).find({ _id: { $in: allIds } }, { projection: { name: 1, email: 1 } }).toArray() : [];
	const userMap = new Map(users.map((user) => [String(user._id), user]));
	const recordMap = new Map(records.map((record) => [String(record.userId), record]));
	return res.json(allIds.map((userId) => {
		const record = recordMap.get(userId);
		const user = userMap.get(userId);
		return { userId, name: user?.name ?? "SustainX member", email: user?.email ?? "", status: record?.status ?? "JOINED", progress: Number(record?.progress ?? 0), joinedAt: record?.joinedAt ?? null };
	}));
}
