import { randomUUID } from "node:crypto";
import type { Request, Response } from "express";
import type { Document } from "mongodb";
import { getCollection, getMongoClient, toApiDocument } from "../config/db";
import { getApiPagination } from "../middleware/apiV1";
import { recordAdminAction } from "../services/adminAudit.service";
import { awardPointsInTransaction, getRewardRules } from "../services/reward.service";

export const COMMUNITY_REPORT_CATEGORIES = [
	"Water Problems", "Waste Management", "Air Pollution", "Plastic Pollution", "Tree and Green Cover",
	"Energy Waste", "Public Cleanliness", "Community Safety and Accessibility", "Other",
] as const;

interface CommunityReportHistoryEntry {
	status: string;
	changedBy: string;
	note: string;
	createdAt: Date;
}

interface CommunityReportDocument extends Document {
	_id: string;
	statusHistory?: CommunityReportHistoryEntry[];
}

const statusAliases: Record<string, string[]> = {
	PENDING_REVIEW: ["PENDING_REVIEW", "SUBMITTED", "REPORTED", "UNDER_REVIEW"],
	NEEDS_INFO: ["NEEDS_INFO"], APPROVED: ["APPROVED"],
	UNDER_INVESTIGATION: ["UNDER_INVESTIGATION", "INVESTIGATING", "IN_PROGRESS"],
	RESOLVED: ["RESOLVED"], REJECTED: ["REJECTED"],
	SUBMITTED: ["SUBMITTED", "REPORTED"], UNDER_REVIEW: ["UNDER_REVIEW"],
	INVESTIGATING: ["INVESTIGATING", "IN_PROGRESS"], IN_PROGRESS: ["IN_PROGRESS", "INVESTIGATING"],
};
const categoryAliases: Record<string, string[]> = {
	"Waste Management": ["Waste Management", "Waste"],
	"Water Problems": ["Water Problems", "Water & Sanitation", "Water and Sanitation"],
	"Air Pollution": ["Air Pollution", "Pollution"],
	"Plastic Pollution": ["Plastic Pollution"],
	"Tree and Green Cover": ["Tree and Green Cover", "Environment"],
	"Energy Waste": ["Energy Waste"], "Public Cleanliness": ["Public Cleanliness", "Public Facilities"],
	"Community Safety and Accessibility": ["Community Safety and Accessibility", "Public Safety"], Other: ["Other"],
};
const publicReportStatuses = ["APPROVED", "UNDER_INVESTIGATION", "INVESTIGATING", "IN_PROGRESS", "RESOLVED"];
const defaultReportCategories = [
	{ name: "Water Problems", description: "Water access, leakage, drainage and sanitation issues.", icon: "Droplets", relatedSdgNumbers: [6], active: true },
	{ name: "Waste Management", description: "Waste collection, segregation and disposal problems.", icon: "Recycle", relatedSdgNumbers: [11, 12], active: true },
	{ name: "Air Pollution", description: "Smoke, dust and other air quality concerns.", icon: "Wind", relatedSdgNumbers: [3, 11], active: true },
	{ name: "Plastic Pollution", description: "Plastic litter and pollution affecting land or water.", icon: "Trash2", relatedSdgNumbers: [12, 14], active: true },
	{ name: "Tree and Green Cover", description: "Tree damage, loss of green space and planting needs.", icon: "TreePine", relatedSdgNumbers: [13, 15], active: true },
	{ name: "Energy Waste", description: "Unnecessary energy use or damaged public lighting.", icon: "Zap", relatedSdgNumbers: [7], active: true },
	{ name: "Public Cleanliness", description: "Cleanliness and maintenance issues in shared spaces.", icon: "Sparkles", relatedSdgNumbers: [11], active: true },
	{ name: "Community Safety and Accessibility", description: "Accessibility barriers and community safety concerns.", icon: "Accessibility", relatedSdgNumbers: [3, 10, 11], active: true },
	{ name: "Other", description: "A community issue that does not fit another category.", icon: "Flag", relatedSdgNumbers: [], active: true },
];

function escapeRegex(value: string) { return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

function canonicalStatus(value: unknown) {
	const status = String(value ?? "SUBMITTED").toUpperCase();
	if (["REPORTED", "SUBMITTED", "UNDER_REVIEW"].includes(status)) return "PENDING_REVIEW";
	if (["IN_PROGRESS", "INVESTIGATING"].includes(status)) return "UNDER_INVESTIGATION";
	return status;
}

function canonicalCategory(value: unknown) {
	const category = String(value ?? "Other").trim();
	if (["Infrastructure", "Roads", "Roads & Infrastructure"].includes(category)) return "Other";
	if (["Water and Sanitation", "Water & Sanitation"].includes(category)) return "Water Problems";
	if (category === "Waste") return "Waste Management";
	if (category === "Pollution") return "Air Pollution";
	if (category === "Environment") return "Tree and Green Cover";
	if (category === "Public Safety") return "Community Safety and Accessibility";
	if (category === "Public Facilities") return "Public Cleanliness";
	return category || "Other";
}

function serializeReport(report: Record<string, any>, userId?: string) {
	const isPublic = report.serializationScope === "PUBLIC";
	const votes = Array.isArray(report.upvotes) ? report.upvotes : [];
	const { upvotes: _privateVotes, createdBy: _privateCreator, reporterName: _reporterName, reporterEmail: _reporterEmail, geoPoint: _exactGeoPoint, coordinates: _exactCoordinates, latitude: exactLatitude, longitude: exactLongitude, statusHistory: _privateHistory, reviewNote: _privateReviewNote, assignedToName: _assignedTo, assignedTeam: _assignedTeam, assignedToId: _assignedToId, reviewedBy: _reviewedBy, resolutionVerificationReason: _verificationReason, resolutionVerifiedBy: _resolutionVerifiedBy, resolutionVerified: _resolutionVerified, resolutionEvidenceUrl: _privateResolutionEvidence, imageUrls: _privateEvidence, publicEvidenceUrls: _publicEvidence, serializationScope: _scope, ...fields } = report;
	const history = Array.isArray(report.statusHistory) ? report.statusHistory.map((entry: Record<string, any>) => ({ status: canonicalStatus(entry.status), ...(entry.changedByName ? { changedByName: entry.changedByName } : {}), note: entry.note ?? "", createdAt: entry.createdAt })) : [];
	const comments = Array.isArray(report.comments) ? report.comments.map((entry: Record<string, any>) => ({ id: entry.id, authorName: entry.authorName ?? "SustainX member", message: entry.message ?? "", createdAt: entry.createdAt })) : [];
	const storedCoordinates = Array.isArray(report.geoPoint?.coordinates) ? report.geoPoint.coordinates : Array.isArray(report.coordinates) ? report.coordinates : null;
	const latitude = typeof exactLatitude === "number" ? exactLatitude : typeof storedCoordinates?.[1] === "number" ? storedCoordinates[1] : null;
	const longitude = typeof exactLongitude === "number" ? exactLongitude : typeof storedCoordinates?.[0] === "number" ? storedCoordinates[0] : null;
	const publicCoordinate = (value: number | null) => value === null ? undefined : Math.round(value * 10) / 10;
	const publicFields = {
		_id: report._id, title: report.title, description: report.description, category: canonicalCategory(report.category), status: canonicalStatus(report.status),
		location: String(report.publicLocation ?? "").trim() || "Community area", sdgNumbers: report.sdgNumbers, createdAt: report.createdAt, isDemo: report.isDemo === true,
		relatedProjectIds: report.relatedProjectIds ?? [], relatedChallengeIds: report.relatedChallengeIds ?? [],
		...(canonicalStatus(report.status) === "RESOLVED" ? { resolutionDetails: report.resolutionDetails } : {}),
		updates: report.updates,
	};
	return {
		...toApiDocument(isPublic ? publicFields : fields), category: canonicalCategory(report.category), status: canonicalStatus(report.status),
		...(!isPublic ? { reporterName: report.reporterName ?? "", reporterEmail: report.reporterEmail ?? "" } : {}),
		...(isPublic ? {} : { statusHistory: history, reviewNote: _privateReviewNote ?? "", assignedToName: _assignedTo ?? "", assignedTeam: _assignedTeam ?? "", imageUrls: Array.isArray(_privateEvidence) ? _privateEvidence : [], resolutionEvidenceUrl: _privateResolutionEvidence ?? "", resolutionEvidencePublic: Boolean(_privateResolutionEvidence && Array.isArray(_publicEvidence) && _publicEvidence.includes(_privateResolutionEvidence)), resolutionVerificationReason: _verificationReason ?? "" }),
		...(isPublic ? { latitude: publicCoordinate(latitude), longitude: publicCoordinate(longitude), resolutionEvidenceUrl: canonicalStatus(report.status) === "RESOLVED" ? _publicEvidence?.[0] ?? "" : "", comments: [] } : { latitude: latitude ?? undefined, longitude: longitude ?? undefined, comments }),
		upvotes: votes.length, upvoted: Boolean(userId && votes.includes(userId)),
	};
}

async function ensureReportCategories() {
	const collection = await getCollection("ReportCategory");
	const now = new Date();
	for (const category of defaultReportCategories) {
		const slug = category.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
		await collection.updateOne({ slug }, { $setOnInsert: { _id: randomUUID(), ...category, slug, createdAt: now, updatedAt: now } }, { upsert: true });
	}
	return collection;
}

async function reportUpdatesById(reports: Array<Record<string, any>>, scope: "PUBLIC" | "MINE" | "ADMIN") {
	const ids = reports.map((report) => String(report._id));
	if (!ids.length) return new Map<string, any[]>();
	const filter: Record<string, unknown> = { reportId: { $in: ids } };
	if (scope === "PUBLIC") filter.isPublic = true;
	const updates = await (await getCollection("ReportUpdate")).find(filter).sort({ createdAt: 1 }).toArray();
	const result = new Map<string, any[]>();
	for (const update of updates) {
		const key = String(update.reportId);
		result.set(key, [...(result.get(key) ?? []), { id: String(update._id), message: String(update.message ?? ""), status: update.status ? canonicalStatus(update.status) : undefined, createdAt: update.createdAt, ...(scope === "PUBLIC" ? {} : { isPublic: Boolean(update.isPublic), ...(scope === "ADMIN" ? { authorName: update.authorName ?? "Administrator" } : {}) }) }]);
	}
	return result;
}

async function filterPublicReportRelations(reports: Array<Record<string, any>>) {
	const projectIds = [...new Set(reports.flatMap((report) => Array.isArray(report.relatedProjectIds) ? report.relatedProjectIds.map(String) : []))];
	const challengeIds = [...new Set(reports.flatMap((report) => Array.isArray(report.relatedChallengeIds) ? report.relatedChallengeIds.map(String) : []))];
	const [projects, challenges] = await Promise.all([
		projectIds.length ? (await getCollection("Project")).find({ _id: { $in: projectIds }, status: { $in: ["PUBLISHED", "ACTIVE", "COMPLETED"] }, visibility: { $ne: "PRIVATE" }, isPublished: { $ne: false }, deletedAt: { $exists: false }, isDeleted: { $ne: true }, ...(process.env.NODE_ENV === "production" ? { isDemo: { $ne: true } } : {}) }, { projection: { _id: 1 } }).toArray() : [],
		challengeIds.length ? (await getCollection("Challenge")).find({ _id: { $in: challengeIds }, status: { $in: ["ACTIVE", "PUBLISHED"] }, deletedAt: { $exists: false }, isDeleted: { $ne: true }, ...(process.env.NODE_ENV === "production" ? { isDemo: { $ne: true } } : {}) }, { projection: { _id: 1 } }).toArray() : [],
	]);
	const visibleProjects = new Set(projects.map((item) => String(item._id)));
	const visibleChallenges = new Set(challenges.map((item) => String(item._id)));
	return reports.map((report) => ({
		...report,
		relatedProjectIds: (Array.isArray(report.relatedProjectIds) ? report.relatedProjectIds : []).map(String).filter((id: string) => visibleProjects.has(id)),
		relatedChallengeIds: (Array.isArray(report.relatedChallengeIds) ? report.relatedChallengeIds : []).map(String).filter((id: string) => visibleChallenges.has(id)),
	}));
}

async function queryReports(req: Request, res: Response, scope: "PUBLIC" | "MINE" | "ADMIN") {
	const filter: Record<string, any> = { deletedAt: { $exists: false }, isDeleted: { $ne: true } };
	if (process.env.NODE_ENV === "production") filter.isDemo = { $ne: true };
	if (scope === "MINE") filter.createdBy = req.user!.id;
	if (scope === "PUBLIC") {
		filter.status = { $in: publicReportStatuses };
		filter.$nor = [{ status: "RESOLVED", resolutionVerified: { $ne: true } }];
	}

	if (typeof req.query.status === "string" && req.query.status !== "ALL") {
		const status = req.query.status.toUpperCase();
		const aliases = statusAliases[status];
		if (!aliases) return res.status(400).json({ error: "Unsupported report status." });
		if (status === "REJECTED" && scope === "PUBLIC") return res.status(403).json({ error: "Rejected reports are visible to their reporter and administrators." });
		filter.status = { $in: scope === "PUBLIC" ? aliases.filter((value) => publicReportStatuses.includes(canonicalStatus(value))) : aliases };
	}
	if (typeof req.query.category === "string" && req.query.category !== "ALL") {
		if (req.query.category.length > 100 || !(await (await ensureReportCategories()).findOne({ name: req.query.category }))) return res.status(400).json({ error: "Unsupported report category." });
		filter.category = { $in: categoryAliases[req.query.category] ?? [req.query.category] };
	}
	if (typeof req.query.search === "string") {
		const search = req.query.search.trim();
		if (search.length > 100) return res.status(400).json({ error: "search must be 100 characters or fewer." });
		if (search) {
			const pattern = { $regex: escapeRegex(search), $options: "i" };
			filter.$or = [{ title: pattern }, { description: pattern }, { location: pattern }];
		}
	}
	if (typeof req.query.from === "string" || typeof req.query.to === "string") {
		const fromValue = typeof req.query.from === "string" ? req.query.from : null;
		const toValue = typeof req.query.to === "string" ? req.query.to : null;
		const from = fromValue ? new Date(/^\d{4}-\d{2}-\d{2}$/.test(fromValue) ? `${fromValue}T00:00:00.000Z` : fromValue) : null;
		const to = toValue ? new Date(/^\d{4}-\d{2}-\d{2}$/.test(toValue) ? `${toValue}T23:59:59.999Z` : toValue) : null;
		if ((from && Number.isNaN(from.getTime())) || (to && Number.isNaN(to.getTime())) || (from && to && from > to)) return res.status(400).json({ error: "Invalid report date range." });
		filter.createdAt = { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) };
	}

	const pagination = getApiPagination(req);
	const page = pagination.enabled ? pagination.page : 1;
	const limit = pagination.enabled ? pagination.limit : 100;
	const reports = await getCollection("CommunityReport");
	const [items, total] = await Promise.all([
		reports.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).toArray(),
		reports.countDocuments(filter),
	]);
	const visibleItems = scope === "PUBLIC" ? await filterPublicReportRelations(items) : items;
	const updates = await reportUpdatesById(visibleItems, scope);
	const reporters = scope === "ADMIN" && items.length ? await (await getCollection("User")).find({ _id: { $in: [...new Set(items.map((item) => String(item.createdBy ?? "")))] } }, { projection: { name: 1, email: 1 } }).toArray() : [];
	const reporterMap = new Map(reporters.map((reporter) => [String(reporter._id), reporter]));
	return res.json({ items: visibleItems.map((report) => serializeReport({ ...report, serializationScope: scope, updates: updates.get(String(report._id)) ?? [], ...(scope === "ADMIN" ? { reporterName: reporterMap.get(String(report.createdBy))?.name ?? "Community member", reporterEmail: reporterMap.get(String(report.createdBy))?.email ?? "" } : {}) }, req.user?.id)), pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } });
}

export async function listReports(req: Request, res: Response) { return queryReports(req, res, "PUBLIC"); }
export async function listMyReports(req: Request, res: Response) { return queryReports(req, res, "MINE"); }
export async function listAdminReports(req: Request, res: Response) { return queryReports(req, res, "ADMIN"); }

export async function getCommunityReportStats(req: Request, res: Response) {
	const reports = await getCollection("CommunityReport");
	const admin = req.user?.role === "ADMIN";
	const match: Record<string, unknown> = {
		deletedAt: { $exists: false }, isDeleted: { $ne: true },
		...(process.env.NODE_ENV === "production" || !admin ? { isDemo: { $ne: true } } : {}),
		...(admin ? {} : { status: { $in: publicReportStatuses }, $nor: [{ status: "RESOLVED", resolutionVerified: { $ne: true } }] }),
	};
	const [rows, total] = await Promise.all([
		reports.aggregate([{ $match: match }, { $group: { _id: "$status", count: { $sum: 1 } } }]).toArray(),
		reports.countDocuments(match),
	]);
	const counts = new Map<string, number>();
	for (const row of rows) {
		const status = canonicalStatus(row._id);
		counts.set(status, (counts.get(status) ?? 0) + Number(row.count));
	}
	const pendingReview = counts.get("PENDING_REVIEW") ?? 0;
	const needsInfo = counts.get("NEEDS_INFO") ?? 0;
	const approved = counts.get("APPROVED") ?? 0;
	const investigating = counts.get("UNDER_INVESTIGATION") ?? 0;
	const resolved = counts.get("RESOLVED") ?? 0;
	const rejected = counts.get("REJECTED") ?? 0;
	const actionable = total - rejected;
	const categories = await reports.aggregate([{ $match: match }, { $group: { _id: "$category", count: { $sum: 1 } } }, { $sort: { count: -1 } }]).toArray();
	const bySdg = await reports.aggregate([{ $match: match }, { $unwind: "$sdgNumbers" }, { $group: { _id: "$sdgNumbers", count: { $sum: 1 } } }, { $sort: { _id: 1 } }]).toArray();
	const monthly = await reports.aggregate([{ $match: match }, { $match: { createdAt: { $gte: new Date(Date.now() - 365 * 86_400_000) } } }, { $group: { _id: { $dateToString: { format: "%Y-%m", date: "$createdAt" } }, count: { $sum: 1 } } }, { $sort: { _id: 1 } }]).toArray();
	return res.json(admin
		? { total, pendingReview, needsInfo, approved, underInvestigation: investigating, resolved, rejected, submitted: pendingReview, underReview: pendingReview + needsInfo + approved, investigating, resolutionRate: actionable ? Math.round((resolved / actionable) * 100) : 0, reportsByCategory: categories.map((row) => ({ category: canonicalCategory(row._id), count: Number(row.count) })), reportsBySdg: bySdg.map((row) => ({ sdgNumber: Number(row._id), count: Number(row.count) })), monthlyReports: monthly.map((row) => ({ month: String(row._id), count: Number(row.count) })) }
		: { total, resolved, underInvestigation: investigating, approved, reportsByCategory: categories.map((row) => ({ category: canonicalCategory(row._id), count: Number(row.count) })), reportsBySdg: bySdg.map((row) => ({ sdgNumber: Number(row._id), count: Number(row.count) })) });
}

export async function getReport(req: Request, res: Response) {
	const report = await (await getCollection("CommunityReport")).findOne({ _id: req.params.id, deletedAt: { $exists: false }, isDeleted: { $ne: true } });
	if (!report || (process.env.NODE_ENV === "production" && report.isDemo === true)) return res.status(404).json({ error: "Community report not found." });
	if (canonicalStatus(report.status) === "REJECTED" && report.createdBy !== req.user?.id && req.user?.role !== "ADMIN") return res.status(404).json({ error: "Community report not found." });
	const isAdmin = req.user?.role === "ADMIN";
	const isOwner = report.createdBy === req.user?.id;
	const isPublic = !isAdmin && !isOwner;
	const status = canonicalStatus(report.status);
	if (isPublic && (!publicReportStatuses.includes(status) || (status === "RESOLVED" && report.resolutionVerified !== true))) return res.status(404).json({ error: "Community report not found." });
	const scope = isAdmin ? "ADMIN" : isOwner ? "MINE" : "PUBLIC";
	const [visibleReport] = scope === "PUBLIC" ? await filterPublicReportRelations([report]) : [report];
	const updates = await reportUpdatesById([visibleReport], scope);
	const reporter = isAdmin && report.createdBy ? await (await getCollection("User")).findOne({ _id: String(report.createdBy) }, { projection: { name: 1, email: 1 } }) : null;
	return res.json(serializeReport({ ...visibleReport, serializationScope: scope, updates: updates.get(String(report._id)) ?? [], ...(isAdmin ? { reporterName: reporter?.name ?? "Community member", reporterEmail: reporter?.email ?? "" } : {}) }, req.user?.id));
}

export async function createReport(req: Request, res: Response) {
	const now = new Date();
	const title = String(req.body.title).trim();
	const location = String(req.body.location).trim();
	const recentReportCount = await (await getCollection("CommunityReport")).countDocuments({ createdBy: req.user!.id, createdAt: { $gte: new Date(now.getTime() - 60 * 60_000) }, isDeleted: { $ne: true } });
	if (recentReportCount >= 5) return res.status(429).json({ error: "You have submitted several reports recently. Try again later." });
	const categoryRecord = await (await ensureReportCategories()).findOne({ name: req.body.category, active: true });
	if (!categoryRecord) return res.status(400).json({ error: "Choose an active community report category." });
	const imageUrls = [...new Set(Array.isArray(req.body.imageUrls) ? req.body.imageUrls as string[] : [])];
	if (imageUrls.length) {
		const ownedMedia = await (await getCollection("Media")).find({ userId: req.user!.id, url: { $in: imageUrls } }, { projection: { url: 1 } }).toArray();
		if (ownedMedia.length !== imageUrls.length) return res.status(400).json({ error: "Report evidence must be uploaded through the verified image upload flow." });
	}
	const reports = await getCollection("CommunityReport");
	const duplicate = await reports.findOne({ createdBy: req.user!.id, title: { $regex: "^" + escapeRegex(title) + "$", $options: "i" }, location: { $regex: "^" + escapeRegex(location) + "$", $options: "i" }, createdAt: { $gte: new Date(now.getTime() - 5 * 60_000) } });
	if (duplicate) return res.status(409).json({ error: "A matching report was submitted recently." });
	const latitude = req.body.latitude;
	const longitude = req.body.longitude;
	const reporter = await (await getCollection("User")).findOne({ _id: req.user!.id }, { projection: { isDemo: 1 } });
	const report = {
		_id: randomUUID(), title, description: String(req.body.description).trim(), category: categoryRecord.name, priority: req.body.priority ?? "MEDIUM", location,
		...(Number.isFinite(latitude) ? { latitude } : {}), ...(Number.isFinite(longitude) ? { longitude } : {}),
		...(Number.isFinite(latitude) && Number.isFinite(longitude) ? { geoPoint: { type: "Point", coordinates: [longitude, latitude] } } : {}),
		...(imageUrls.length ? { imageUrls } : {}),
		...(Array.isArray(req.body.sdgNumbers) ? { sdgNumbers: [...new Set(req.body.sdgNumbers)] } : {}),
		status: "PENDING_REVIEW", createdAt: now, createdBy: req.user!.id, ...(reporter?.isDemo === true ? { isDemo: true } : {}), upvotes: [], comments: [],
		statusHistory: [{ status: "PENDING_REVIEW", changedBy: req.user!.id, note: "Report submitted", createdAt: now }],
	};
	await reports.insertOne(report);
	const admins = await (await getCollection("User")).find({ role: "ADMIN", status: "ACTIVE" }, { projection: { _id: 1 } }).toArray();
	if (admins.length) await (await getCollection("Notification")).insertMany(admins.map((admin) => ({ _id: randomUUID(), userId: String(admin._id), title: "Community report submitted", message: `A new report, "${report.title}", is awaiting review.`, createdAt: now, read: false, ...(report.isDemo === true ? { isDemo: true } : {}) })));
	const io = req.app.get("io") as { to: (room: string) => { emit: (event: string, payload: unknown) => void } } | undefined;
	if (io) io.to("role:ADMIN").emit("community:report-submitted", { reportId: report._id, status: report.status });
	return res.status(201).json(serializeReport({ ...report, serializationScope: "MINE" }, req.user!.id));
}

export async function updateReportStatus(req: Request, res: Response) {
	const reports = await getCollection("CommunityReport");
	const report = await reports.findOne({ _id: req.params.id, deletedAt: { $exists: false }, isDeleted: { $ne: true } });
	if (!report) return res.status(404).json({ error: "Report not found." });
	const status = canonicalStatus(req.body.status);
	const moderator = await (await getCollection("User")).findOne({ _id: req.user!.id }, { projection: { name: 1 } });
	const changedAt = new Date();
	const note = String(req.body.resolutionDetails || req.body.reviewNote || "").trim();
	const statusChanged = canonicalStatus(report.status) !== status;
	const set: Record<string, unknown> = {
		status, reviewedAt: changedAt, reviewNote: req.body.reviewNote ?? "",
		...(req.body.resolutionDetails !== undefined ? { resolutionDetails: req.body.resolutionDetails } : {}),
		...(req.body.resolutionEvidenceUrl !== undefined ? { resolutionEvidenceUrl: req.body.resolutionEvidenceUrl } : {}),
		...(statusChanged ? { statusHistory: [...(Array.isArray(report.statusHistory) ? report.statusHistory : []), { status, changedBy: req.user!.id, changedByName: moderator?.name ?? "Moderator", note, createdAt: changedAt }] } : {}),
	};
	let pointsAwarded = 0;
	const session = (await getMongoClient()).startSession();
	let changed = false;
	try {
		await session.withTransaction(async () => {
			const result = await reports.updateOne({ _id: req.params.id, status: report.status }, { $set: set }, { session });
			if (!result.matchedCount) return;
			changed = true;
			if (statusChanged && status === "RESOLVED" && report.createdBy) {
				const rules = await getRewardRules(session);
				const reward = await awardPointsInTransaction({
					userId: String(report.createdBy), points: rules.communityReportResolved,
					reason: `Community report resolved: ${String(report.title ?? "Community report")}`,
					sourceType: "COMMUNITY_REPORT_RESOLVED", sourceId: String(report._id), session, isDemo: report.isDemo === true,
				});
				pointsAwarded = reward.points;
			}
		});
	} finally { await session.endSession(); }
	if (!changed) return res.status(409).json({ error: "This report changed during review. Reload and try again." });
	if (report.createdBy && statusChanged) await (await getCollection("Notification")).insertOne({ _id: randomUUID(), userId: report.createdBy, title: "Report " + status.toLowerCase().replaceAll("_", " "), message: note || ("Your report \"" + report.title + "\" status changed to " + status.toLowerCase().replaceAll("_", " ") + "."), createdAt: changedAt, read: false, ...(report.isDemo === true ? { isDemo: true } : {}) });
	if (statusChanged) await recordAdminAction(req.user!.id, "REPORT_STATUS_CHANGED", "COMMUNITY_REPORT", String(req.params.id), report.title + ": " + canonicalStatus(report.status) + " → " + status + ".");
	return res.json({ ...serializeReport((await reports.findOne({ _id: req.params.id }))!, req.user!.id), pointsAwarded });
}

export async function updateReportLifecycle(req: Request, res: Response) {
	const reports = await getCollection("CommunityReport");
	const report = await reports.findOne({ _id: req.params.id, deletedAt: { $exists: false }, isDeleted: { $ne: true } });
	if (!report) return res.status(404).json({ error: "Report not found." });
	const status = canonicalStatus(req.body.status);
	const previousStatus = canonicalStatus(report.status);
	const statusChanged = previousStatus !== status;
	const transitions: Record<string, string[]> = {
		PENDING_REVIEW: ["NEEDS_INFO", "APPROVED", "UNDER_INVESTIGATION", "REJECTED"],
		NEEDS_INFO: ["APPROVED", "REJECTED"],
		APPROVED: ["UNDER_INVESTIGATION", "RESOLVED", "REJECTED"],
		UNDER_INVESTIGATION: ["APPROVED", "NEEDS_INFO", "RESOLVED", "REJECTED"],
		RESOLVED: [], REJECTED: [],
	};
	if (statusChanged && !(req.body.reopening === true && previousStatus === "RESOLVED" && status === "UNDER_INVESTIGATION") && !transitions[previousStatus]?.includes(status)) return res.status(409).json({ error: `A report cannot move from ${previousStatus} to ${status}.` });
	const reviewNote = String(req.body.reviewNote ?? "").trim();
	const resolutionDetails = String(req.body.resolutionDetails ?? "").trim();
	const resolutionVerificationReason = String(req.body.resolutionVerificationReason ?? "").trim();
	const resolutionEvidenceUrl = String(req.body.resolutionEvidenceUrl ?? "").trim();
	const publicUpdate = String(req.body.publicUpdate ?? "").trim();
	const publicUpdateVisible = req.body.publicUpdateVisible === true;
	if (status === "NEEDS_INFO" && reviewNote.length < 5) return res.status(400).json({ error: "Explain what additional information is needed." });
	if (status === "REJECTED" && reviewNote.length < 5) return res.status(400).json({ error: "Add a reason before rejecting this report." });
	if (status === "RESOLVED" && resolutionDetails.length < 10) return res.status(400).json({ error: "Add at least 10 characters describing the resolution." });
	if (status === "RESOLVED" && !resolutionEvidenceUrl && resolutionVerificationReason.length < 10) return res.status(400).json({ error: "Attach resolution evidence or provide a verification reason of at least 10 characters." });
	if (status === "RESOLVED" && resolutionEvidenceUrl) {
		const ownedEvidence = await (await getCollection("Media")).findOne({ userId: req.user!.id, url: resolutionEvidenceUrl }, { projection: { _id: 1 } });
		if (!ownedEvidence) return res.status(400).json({ error: "Resolution evidence must be uploaded through the verified image upload flow." });
	}
	if (publicUpdateVisible && (!publicReportStatuses.includes(status) || publicUpdate.length < 5)) return res.status(400).json({ error: "Enter a public update only for an approved report or later stage." });
	const relatedProjectIds = req.body.relatedProjectIds === undefined ? undefined : [...new Set(req.body.relatedProjectIds as string[])];
	const relatedChallengeIds = req.body.relatedChallengeIds === undefined ? undefined : [...new Set(req.body.relatedChallengeIds as string[])];
	if (relatedProjectIds) {
		const rows = relatedProjectIds.length ? await (await getCollection("Project")).find({ _id: { $in: relatedProjectIds }, status: { $in: ["PUBLISHED", "ACTIVE", "COMPLETED"] }, visibility: { $ne: "PRIVATE" }, isPublished: { $ne: false }, deletedAt: { $exists: false }, isDeleted: { $ne: true }, ...(process.env.NODE_ENV === "production" ? { isDemo: { $ne: true } } : {}) }, { projection: { _id: 1 } }).toArray() : [];
		if (rows.length !== relatedProjectIds.length) return res.status(400).json({ error: "Related projects must be published and public." });
	}
	if (relatedChallengeIds) {
		const rows = relatedChallengeIds.length ? await (await getCollection("Challenge")).find({ _id: { $in: relatedChallengeIds }, status: { $in: ["ACTIVE", "PUBLISHED"] }, deletedAt: { $exists: false }, isDeleted: { $ne: true }, ...(process.env.NODE_ENV === "production" ? { isDemo: { $ne: true } } : {}) }, { projection: { _id: 1 } }).toArray() : [];
		if (rows.length !== relatedChallengeIds.length) return res.status(400).json({ error: "Related challenges must be published." });
	}
	const moderator = await (await getCollection("User")).findOne({ _id: req.user!.id }, { projection: { name: 1 } });
	const now = new Date();
	const note = reviewNote || resolutionDetails || resolutionVerificationReason;
	const set: Record<string, unknown> = {
		status, reviewedAt: now, updatedAt: now, reviewNote,
		...(req.body.assignedTeam !== undefined ? { assignedTeam: String(req.body.assignedTeam).trim() } : {}),
		...(req.body.assignedToName !== undefined ? { assignedToName: String(req.body.assignedToName).trim() } : {}),
		...(req.body.publicLocation !== undefined ? { publicLocation: String(req.body.publicLocation).trim() } : {}),
		...(relatedProjectIds !== undefined ? { relatedProjectIds } : {}),
		...(relatedChallengeIds !== undefined ? { relatedChallengeIds } : {}),
		...(req.body.resolutionDetails !== undefined ? { resolutionDetails } : {}),
		...(req.body.resolutionVerificationReason !== undefined ? { resolutionVerificationReason } : {}),
		...(req.body.resolutionEvidenceUrl !== undefined ? { resolutionEvidenceUrl } : {}),
		...(status === "RESOLVED" ? { verifiedAt: now, resolutionVerifiedBy: req.user!.id, resolutionVerified: true } : {}),
		...(status === "RESOLVED" ? { publicEvidenceUrls: req.body.resolutionEvidencePublic === true && resolutionEvidenceUrl ? [resolutionEvidenceUrl] : [] } : {}),
		...(statusChanged ? { statusHistory: [...(Array.isArray(report.statusHistory) ? report.statusHistory : []), { status, changedBy: req.user!.id, changedByName: moderator?.name ?? "Moderator", note, createdAt: now }] } : {}),
	};
	const session = (await getMongoClient()).startSession();
	let changed = false;
	let pointsAwarded = 0;
	try {
		await session.withTransaction(async () => {
			const updateResult = await reports.updateOne({ _id: report._id, status: report.status }, { $set: set }, { session });
			if (!updateResult.matchedCount) return;
			changed = true;
			if (publicUpdate || publicUpdateVisible) await (await getCollection("ReportUpdate")).insertOne({ _id: randomUUID(), reportId: String(report._id), message: publicUpdate, status, isPublic: publicUpdateVisible, authorId: req.user!.id, authorName: moderator?.name ?? "Administrator", createdAt: now }, { session });
			if (statusChanged && status === "RESOLVED" && report.createdBy) {
				const rules = await getRewardRules(session);
				const reward = await awardPointsInTransaction({ userId: String(report.createdBy), points: rules.communityReportResolved, reason: `Community report resolved: ${String(report.title ?? "Community report")}`, sourceType: "COMMUNITY_REPORT_RESOLVED", sourceId: String(report._id), session, isDemo: report.isDemo === true });
				pointsAwarded = reward.points;
			}
		});
	} finally { await session.endSession(); }
	if (!changed) return res.status(409).json({ error: "This report changed during review. Reload and try again." });
	if (report.createdBy && (statusChanged || publicUpdate)) await (await getCollection("Notification")).insertOne({ _id: randomUUID(), userId: report.createdBy, title: "Community report update", message: publicUpdate || note || `Your report \"${report.title}\" status changed to ${status.toLowerCase().replaceAll("_", " ")}.`, createdAt: now, read: false, ...(report.isDemo === true ? { isDemo: true } : {}) });
	if (statusChanged || publicUpdate || req.body.assignedTeam !== undefined || req.body.assignedToName !== undefined || relatedProjectIds !== undefined || relatedChallengeIds !== undefined) await recordAdminAction(req.user!.id, "REPORT_STATUS_CHANGED", "COMMUNITY_REPORT", String(report._id), `${report.title}: ${previousStatus} -> ${status}.`);
	const updated = (await reports.findOne({ _id: report._id }))!;
	const updates = await reportUpdatesById([updated], "ADMIN");
	const io = req.app.get("io") as { to: (room: string) => { emit: (event: string, payload: unknown) => void }; emit: (event: string, payload: unknown) => void } | undefined;
	const event = status === "NEEDS_INFO" ? "community:report-needs-info" : status === "RESOLVED" ? "community:report-resolved" : "community:report-status-updated";
	if (io) { io.to("role:ADMIN").emit(event, { reportId: String(report._id), status }); if (report.createdBy) io.to(`user:${report.createdBy}`).emit(event, { reportId: String(report._id), status, message: note }); if (publicReportStatuses.includes(status)) io.emit(event, { reportId: String(report._id), status }); }
	return res.json({ ...serializeReport({ ...updated, serializationScope: "ADMIN", updates: updates.get(String(report._id)) ?? [] }, req.user!.id), pointsAwarded });
}

export async function reopenReport(req: Request, res: Response) {
	const report = await (await getCollection("CommunityReport")).findOne({ _id: req.params.id, status: "RESOLVED", deletedAt: { $exists: false }, isDeleted: { $ne: true } });
	if (!report) return res.status(404).json({ error: "Resolved report not found." });
	const reason = String(req.body.reason ?? "").trim();
	if (reason.length < 5) return res.status(400).json({ error: "Add a reason for reopening this report." });
	return updateReportLifecycle({ ...req, body: { ...req.body, status: "UNDER_INVESTIGATION", reviewNote: reason, reopening: true } } as Request, res);
}

export async function addReporterInformation(req: Request, res: Response) {
	const reports = await getCollection<CommunityReportDocument>("CommunityReport");
	const report = await reports.findOne({ _id: req.params.id, createdBy: req.user!.id, status: "NEEDS_INFO", deletedAt: { $exists: false }, isDeleted: { $ne: true } });
	if (!report) return res.status(404).json({ error: "This report is not waiting for your information." });
	const description = String(req.body.description).trim();
	const addedInformation = String(req.body.addedInformation).trim();
	const now = new Date();
	const historyEntry: CommunityReportHistoryEntry = { status: "PENDING_REVIEW", changedBy: req.user!.id, note: "Reporter added requested information", createdAt: now };
	const changed = await reports.updateOne(
		{ _id: report._id, status: "NEEDS_INFO", createdBy: req.user!.id },
		[{ $set: { description: { $literal: description }, status: "PENDING_REVIEW", updatedAt: now, statusHistory: { $concatArrays: [{ $ifNull: ["$statusHistory", []] }, [{ $literal: historyEntry }]] } } }],
	);
	if (!changed.modifiedCount) return res.status(409).json({ error: "This report changed while you were adding information. Reload and try again." });
	await (await getCollection("ReportUpdate")).insertOne({ _id: randomUUID(), reportId: String(report._id), message: addedInformation, isPublic: false, authorId: req.user!.id, authorName: "Reporter", createdAt: now });
	const admins = await (await getCollection("User")).find({ role: "ADMIN", status: "ACTIVE" }, { projection: { _id: 1 } }).toArray();
	if (admins.length) await (await getCollection("Notification")).insertMany(admins.map((admin) => ({ _id: randomUUID(), userId: String(admin._id), title: "Reporter added requested information", message: `A reporter updated "${report.title}" for review.`, createdAt: now, read: false })));
	const io = req.app.get("io") as { to: (room: string) => { emit: (event: string, payload: unknown) => void } } | undefined;
	if (io) io.to("role:ADMIN").emit("community:report-status-updated", { reportId: String(report._id), status: "PENDING_REVIEW" });
	const updated = await reports.findOne({ _id: report._id });
	return res.json(serializeReport({ ...updated, serializationScope: "MINE" }, req.user!.id));
}

export async function addReportComment(req: Request, res: Response) {
	const reports = await getCollection("CommunityReport");
	const report = await reports.findOne({ _id: req.params.id, deletedAt: { $exists: false }, isDeleted: { $ne: true } });
	if (!report || !publicReportStatuses.includes(canonicalStatus(report.status)) && report.createdBy !== req.user!.id && req.user?.role !== "ADMIN") return res.status(404).json({ error: "Report not found." });
	const user = await (await getCollection("User")).findOne({ _id: req.user!.id }, { projection: { name: 1 } });
	const comment = { id: randomUUID(), userId: req.user!.id, authorName: user?.name ?? "SustainX member", message: String(req.body.message).trim(), createdAt: new Date() };
	await reports.updateOne({ _id: req.params.id }, [{ $set: { comments: { $concatArrays: [{ $ifNull: ["$comments", []] }, [comment]] } } }]);
	return res.status(201).json(comment);
}

export async function listReportCategories(req: Request, res: Response) {
	const categories = await ensureReportCategories();
	const filter = req.user?.role === "ADMIN" && req.query.includeInactive === "true" ? {} : { active: true };
	const rows = await categories.find(filter).sort({ name: 1 }).toArray();
	return res.json(rows.map((row) => toApiDocument(row)));
}

export async function createReportCategory(req: Request, res: Response) {
	const categories = await ensureReportCategories();
	const name = String(req.body.name).trim();
	const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
	const duplicate = await categories.findOne({ slug });
	if (duplicate) return res.status(409).json({ error: "A report category with this name already exists." });
	const now = new Date();
	const category = { _id: randomUUID(), name, slug, description: String(req.body.description ?? "").trim(), icon: String(req.body.icon ?? "Flag").trim(), relatedSdgNumbers: [...new Set(req.body.relatedSdgNumbers ?? [])], active: req.body.active ?? true, createdAt: now, updatedAt: now };
	await categories.insertOne(category);
	await recordAdminAction(req.user!.id, "REPORT_CATEGORY_CREATED", "REPORT_CATEGORY", String(category._id), `Created ${name}.`);
	return res.status(201).json(toApiDocument(category));
}

export async function updateReportCategory(req: Request, res: Response) {
	const categories = await ensureReportCategories();
	const category = await categories.findOne({ _id: req.params.id });
	if (!category) return res.status(404).json({ error: "Report category not found." });
	const update: Record<string, unknown> = { updatedAt: new Date() };
	if (req.body.name !== undefined) update.name = String(req.body.name).trim();
	if (req.body.description !== undefined) update.description = String(req.body.description).trim();
	if (req.body.icon !== undefined) update.icon = String(req.body.icon).trim();
	if (req.body.relatedSdgNumbers !== undefined) update.relatedSdgNumbers = [...new Set(req.body.relatedSdgNumbers)];
	if (req.body.active !== undefined) update.active = req.body.active;
	if (typeof update.name === "string") {
		update.slug = update.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
		const duplicate = await categories.findOne({ slug: update.slug, _id: { $ne: category._id } });
		if (duplicate) return res.status(409).json({ error: "A report category with this name already exists." });
	}
	const updated = await categories.findOneAndUpdate({ _id: category._id }, { $set: update }, { returnDocument: "after", includeResultMetadata: false });
	if (!updated) return res.status(404).json({ error: "Report category not found." });
	if (typeof update.name === "string" && update.name !== category.name) await (await getCollection("CommunityReport")).updateMany({ category: category.name }, { $set: { category: update.name, updatedAt: new Date() } });
	await recordAdminAction(req.user!.id, "REPORT_CATEGORY_UPDATED", "REPORT_CATEGORY", String(category._id), `Updated ${String(update.name ?? category.name)}.`);
	return res.json(toApiDocument(updated));
}

export async function toggleReportUpvote(req: Request, res: Response) {
	const reports = await getCollection("CommunityReport");
	const report = await reports.findOne({ _id: req.params.id, deletedAt: { $exists: false }, isDeleted: { $ne: true }, status: { $in: publicReportStatuses } });
	if (!report) return res.status(404).json({ error: "Report not found." });
	const userId = req.user!.id;
	await reports.updateOne({ _id: report._id }, [{ $set: { upvotes: { $cond: [{ $in: [userId, { $ifNull: ["$upvotes", []] }] }, { $setDifference: [{ $ifNull: ["$upvotes", []] }, [userId]] }, { $setUnion: [{ $ifNull: ["$upvotes", []] }, [userId]] }] } } }]);
	const updated = await reports.findOne({ _id: report._id }, { projection: { upvotes: 1 } });
	const upvotes: string[] = Array.isArray(updated?.upvotes) ? updated.upvotes : [];
	return res.json({ upvotes: upvotes.length, upvoted: upvotes.includes(userId) });
}
