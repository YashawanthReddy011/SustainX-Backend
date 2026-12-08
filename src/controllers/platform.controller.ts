import { Request, Response } from "express";
import { getCollection, toApiDocument } from "../config/db";
import { getApiPagination, setApiPaginationTotal } from "../middleware/apiV1";
import { verifyActivity, rejectActivity } from "../services/impact.service";
import { getRecentAdminActions, recordAdminAction } from "../services/adminAudit.service";
import { activeChallengeFilter, publishedProjectFilter } from "../services/impactMetrics.service";
import { getProjectProgress } from "../services/projectMetrics.service";
import { getUserRewards } from "../services/reward.service";
import { ADMIN_PERMISSIONS } from "../utils/adminPermissions";
import type { Role } from "../types";

function normalizeCommunityReportStatus(status: unknown) {
	const value = String(status ?? "SUBMITTED").toUpperCase();
	return value === "REPORTED" ? "SUBMITTED" : value === "IN_PROGRESS" ? "INVESTIGATING" : value;
}

export async function publicSummary(_req: Request, res: Response) {
  const now = new Date();
  const projectFilter = publishedProjectFilter();
  const monthKeys = Array.from({ length: 6 }, (_, offset) => {
    const date = new Date();
    date.setUTCDate(1);
    date.setUTCMonth(date.getUTCMonth() - (5 - offset));
    return { key: `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`, month: date.toLocaleString("en", { month: "short", timeZone: "UTC" }) };
  });
  const firstMonth = monthKeys[0].key;
  const [sdgs, activeChallenges, impactProjects, verifiedActions, resolvedIssues, locationRows, activities, activityAnalytics, pointRows, participantRows, activitySdgs, environmentalSdgs, leaderboard] = await Promise.all([
    (await getCollection("Sdg")).countDocuments(),
    (await getCollection("Challenge")).countDocuments(activeChallengeFilter(now)),
    (await getCollection("Project")).countDocuments(projectFilter),
    (await getCollection("Activity")).countDocuments({ status: "VERIFIED", isDemo: { $ne: true } }),
    (await getCollection("CommunityReport")).countDocuments({ status: "RESOLVED", deletedAt: { $exists: false }, isDeleted: { $ne: true }, isDemo: { $ne: true } }),
    (await getCollection("Activity")).aggregate<any>([{ $match: { status: "VERIFIED", isDemo: { $ne: true }, location: { $nin: [null, ""] } } }, { $group: { _id: "$location" } }, { $count: "count" }]).toArray(),
    (await getCollection("Activity")).find({ status: "VERIFIED", isDemo: { $ne: true } }).sort({ reviewedAt: -1, createdAt: -1 }).limit(6).toArray(),
    (await getCollection("Activity")).aggregate<any>([
      { $match: { status: "VERIFIED", isDemo: { $ne: true } } },
      { $facet: {
        sdgs: [{ $match: { sdgId: { $type: "number" } } }, { $group: { _id: "$sdgId", count: { $sum: 1 } } }, { $sort: { count: -1 } }, { $limit: 5 }],
        monthly: [{ $group: { _id: { $dateToString: { format: "%Y-%m", date: { $ifNull: ["$reviewedAt", "$createdAt"] }, timezone: "UTC", onNull: "unknown" } }, count: { $sum: 1 } } }, { $match: { _id: { $gte: firstMonth } } }],
      } },
    ]).toArray(),
    (await getCollection("Activity")).aggregate<any>([
      { $match: { status: "VERIFIED", isDemo: { $ne: true } } },
      { $group: { _id: null, points: { $sum: { $ifNull: ["$points", 0] } } } },
    ]).toArray(),
    (await getCollection("ProjectMembership")).aggregate<any>([
      { $match: { status: "APPROVED" } },
      { $lookup: { from: "Project", localField: "projectId", foreignField: "_id", as: "project" } },
      { $unwind: "$project" },
      { $match: { "project.status": { $in: ["PUBLISHED", "ACTIVE", "COMPLETED"] }, "project.visibility": { $ne: "PRIVATE" }, "project.isPublished": { $ne: false }, "project.deletedAt": { $exists: false }, "project.isDeleted": { $ne: true }, "project.isDemo": { $ne: true } } },
      { $group: { _id: "$userId" } },
      { $lookup: {
        from: "User",
        let: { userId: "$_id" },
        pipeline: [
          { $match: { $expr: { $and: [{ $eq: ["$_id", "$$userId"] }, { $eq: ["$status", "ACTIVE"] }, { $eq: ["$emailVerified", true] }, { $ne: ["$isDemo", true] }] } } },
          { $project: { _id: 1 } },
        ],
        as: "registeredUser",
      } },
      { $match: { $expr: { $gt: [{ $size: "$registeredUser" }, 0] } } },
      { $count: "count" },
    ]).toArray(),
    (await getCollection("Activity")).distinct("sdgId", { status: "VERIFIED", isDemo: { $ne: true } }),
    (await getCollection("environmentalActivities")).distinct("sdgNumbers", { isDemo: { $ne: true } }),
    (await getCollection("Activity")).aggregate<any>([
      { $match: { status: "VERIFIED", isDemo: { $ne: true } } },
      { $group: { _id: "$userId", points: { $sum: { $ifNull: ["$points", 0] } } } },
      { $match: { points: { $gt: 0 } } },
      { $lookup: {
        from: "User",
        let: { userId: "$_id" },
        pipeline: [
          { $match: { $expr: { $and: [{ $eq: ["$_id", "$$userId"] }, { $eq: ["$status", "ACTIVE"] }, { $eq: ["$emailVerified", true] }, { $ne: ["$isDemo", true] }] } } },
          { $project: { name: 1 } },
        ],
        as: "user",
      } },
      { $unwind: "$user" },
      { $sort: { points: -1, _id: 1 } },
      { $limit: 5 },
    ]).toArray(),
  ]);
  const recentProjects = await (await getCollection("Project")).find(projectFilter).sort({ createdAt: -1 }).limit(4).toArray();
  const topSdgs = (activityAnalytics[0]?.sdgs ?? []).map((row: any) => ({ number: Number(row._id), count: Number(row.count) }));
  const monthlyMap = new Map<string, number>((activityAnalytics[0]?.monthly ?? []).map((row: any) => [String(row._id), Number(row.count)] as [string, number]));
  const sdgsCovered = new Set([...activitySdgs, ...environmentalSdgs].map(Number).filter((id) => Number.isInteger(id) && id >= 1 && id <= 17)).size;
  res.json({
    sdgs,
    challenges: activeChallenges,
    projects: impactProjects,
    verifiedActivities: verifiedActions,
    sdgsCovered,
    activeChallenges,
    verifiedActions,
    impactProjects,
    resolvedIssues,
    participants: Number(participantRows[0]?.count ?? 0),
    impactPoints: Number(pointRows[0]?.points ?? 0),
    locations: Number(locationRows[0]?.count ?? 0),
    modules: 3,
    recentActivities: activities.map(toApiDocument),
    recentProjects: recentProjects.map(toApiDocument),
    topSdgs,
    monthlyImpact: monthKeys.map(({ key, month }) => ({ month, activities: monthlyMap.get(key) ?? 0 })),
    leaderboard: leaderboard.map((entry: any, index: number) => ({
      id: String(entry._id),
      name: entry.user.name,
      points: Number(entry.points ?? 0),
      rank: index + 1,
    })),
  });
}

export async function dashboard(req: Request, res: Response) {
  const userId = req.user!.id;
  const [challengeParticipationRows, legacyChallengeIds] = await Promise.all([
    (await getCollection("ChallengeParticipation")).find({ userId, status: { $ne: "WITHDRAWN" } }, { projection: { challengeId: 1, status: 1, progress: 1 } }).toArray(),
    (await getCollection("Challenge")).distinct("_id", { joinedUserIds: userId }),
  ]);
  const joinedChallengeIds = [...new Set([...challengeParticipationRows.map((row) => String(row.challengeId)), ...legacyChallengeIds.map(String)])];
  const participationByChallenge = new Map(challengeParticipationRows.map((row) => [String(row.challengeId), row]));
  const [user, activities, notifications, certificates, projects, joinedChallenges, userReports, environmentalRecords, ecoSubmissions] = await Promise.all([
    (await getCollection("User")).findOne({ _id: userId }, { projection: { name: 1, email: 1, role: 1, impactPoints: 1, emailVerified: 1, isDemo: 1 } }),
    (await getCollection("Activity")).find({ userId }).sort({ createdAt: -1 }).toArray(),
    (await getCollection("Notification")).find({ userId, conversationId: { $exists: false } }).sort({ createdAt: -1 }).limit(8).toArray(),
    (await getCollection("Certificate")).countDocuments({ userId, status: "ACTIVE" }),
    (async () => {
      const projectIds = await (await getCollection("ProjectMembership")).distinct("projectId", { userId, status: { $in: ["PENDING", "APPROVED"] } });
      return (await getCollection("Project")).find({ $or: [{ ownerId: userId }, { memberIds: userId }, { _id: { $in: projectIds } }] }).sort({ updatedAt: -1, createdAt: -1 }).toArray();
    })(),
    joinedChallengeIds.length ? (await getCollection("Challenge")).find({ _id: { $in: joinedChallengeIds }, deletedAt: { $exists: false }, isDeleted: { $ne: true } }).sort({ updatedAt: -1, createdAt: -1 }).toArray() : Promise.resolve([]),
    (await getCollection("CommunityReport")).find({ createdBy: userId }).sort({ createdAt: -1 }).toArray(),
    (await getCollection("environmentalActivities")).find({ userId }).sort({ verifiedAt: -1 }).toArray(),
    (await getCollection("activitySubmissions")).find({ userId }).sort({ submittedAt: -1 }).limit(50).toArray(),
  ]);
  const verified = activities.filter((item) => item.status === "VERIFIED");
  const monthly = new Map<string, number>();
  const bySdg = new Map<number, number>();
  for (const item of verified) {
    const date = new Date(item.reviewedAt ?? item.createdAt ?? Date.now());
    const key = `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
    monthly.set(key, (monthly.get(key) ?? 0) + 1);
    bySdg.set(item.sdgId, (bySdg.get(item.sdgId) ?? 0) + 1);
  }
  for (const item of environmentalRecords) {
    for (const sdgNumber of Array.isArray(item.sdgNumbers) ? item.sdgNumbers : []) {
      const number = Number(sdgNumber);
      if (Number.isInteger(number) && number >= 1 && number <= 17) bySdg.set(number, (bySdg.get(number) ?? 0) + 1);
    }
  }
  const monthKeys = Array.from({ length: 6 }, (_, offset) => {
    const date = new Date(); date.setUTCDate(1); date.setUTCMonth(date.getUTCMonth() - (5 - offset));
    return { key: `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`, month: date.toLocaleString("en", { month: "short", timeZone: "UTC" }) };
  });
  const environmentalTotals = { trees: 0, litres: 0, wasteKg: 0, speciesObservations: 0 };
  const environmentalMonthly = new Map<string, number>();
  for (const item of environmentalRecords) {
    const quantity = Number(item.quantity ?? 0);
    if (item.type === "TREE_PLANTATION") environmentalTotals.trees += quantity;
    else if (item.type === "WATER_CONSERVATION") environmentalTotals.litres += quantity;
    else if (item.type === "WASTE_REDUCTION") environmentalTotals.wasteKg += quantity;
    else if (item.type === "BIODIVERSITY") environmentalTotals.speciesObservations += quantity;
    const date = new Date(item.verifiedAt ?? item.createdAt);
    if (Number.isNaN(date.getTime())) continue;
    const key = `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
    environmentalMonthly.set(key, (environmentalMonthly.get(key) ?? 0) + 1);
  }
  const userReportCounts = new Map<string, number>();
  for (const report of userReports) {
    const status = normalizeCommunityReportStatus(report.status);
    userReportCounts.set(status, (userReportCounts.get(status) ?? 0) + 1);
  }
  const reportStatuses = ["SUBMITTED", "UNDER_REVIEW", "INVESTIGATING", "RESOLVED", "REJECTED"].map((status) => ({ status, count: userReportCounts.get(status) ?? 0 }));
  const reportMonthly = new Map<string, number>();
  for (const report of userReports) {
    const date = new Date(report.createdAt);
    if (Number.isNaN(date.getTime())) continue;
    const key = `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
    reportMonthly.set(key, (reportMonthly.get(key) ?? 0) + 1);
  }
  const [sdgs, leaderboardUsers, usersAbove, challengeRecommendations, completedChallenges] = await Promise.all([
    (await getCollection("Sdg")).find({ isActive: { $ne: false }, status: { $ne: "ARCHIVED" }, $or: [{ publishedAt: { $ne: null } }, { status: "PUBLISHED" }] }).toArray(),
    (await getCollection("User")).find({ status: "ACTIVE", emailVerified: true, ...(user?.isDemo === true ? {} : { isDemo: { $ne: true } }) }, { projection: { name: 1, impactPoints: 1 } }).sort({ impactPoints: -1, createdAt: 1 }).limit(5).toArray(),
    (await getCollection("User")).countDocuments({ status: "ACTIVE", emailVerified: true, ...(user?.isDemo === true ? {} : { isDemo: { $ne: true } }), impactPoints: { $gt: Number(user?.impactPoints ?? 0) } }),
    (await getCollection("Challenge")).find({ ...activeChallengeFilter(), _id: { $nin: joinedChallengeIds } }, { projection: { title: 1, difficulty: 1, points: 1, participants: 1, sdgNumbers: 1, createdAt: 1 } }).sort({ participants: -1, createdAt: -1 }).limit(4).toArray(),
    challengeParticipationRows.filter((row) => row.status === "COMPLETED").length,
  ]);
  const userData = user ? toApiDocument(user) : null;
  const rewards = await getUserRewards(userId);
  const recommendedSdgs = sdgs
    .filter((sdg) => !bySdg.has(Number(sdg._id)))
    .slice(0, 4)
    .map((sdg) => ({ id: Number(sdg._id), title: String(sdg.title ?? sdg.name ?? `SDG ${sdg._id}`), category: String(sdg.category ?? ""), shortDescription: String(sdg.shortDescription ?? "") }));
  res.json({
    user: userData,
    stats: {
      totalActivities: activities.length,
      verifiedActivities: verified.length,
      approvedActivities: verified.length + environmentalRecords.length,
      pendingSubmissions: activities.filter((item) => item.status === "PENDING" || item.status === "NEEDS_INFO").length + ecoSubmissions.filter((item) => item.status === "PENDING").length,
      totalPoints: Number(user?.impactPoints ?? 0),
      projects: projects.length,
      activeProjects: projects.filter((project) => ["ACTIVE", "PUBLISHED"].includes(String(project.status))).length,
      challenges: joinedChallenges.length,
      completedChallenges,
      certificates,
      earnedBadges: rewards.badges.filter((badge) => badge.earned).length,
      sdgsImpacted: bySdg.size,
      environmentalSubmissions: environmentalRecords.length,
      reportsSubmitted: userReports.length,
      reportsResolved: userReports.filter((report) => normalizeCommunityReportStatus(report.status) === "RESOLVED").length,
    },
    activities: activities.map(toApiDocument),
    notifications: notifications.map(toApiDocument),
    pointsHistory: rewards.transactions,
    badges: rewards.badges,
    activityGrowth: monthKeys.map(({ key, month }) => ({ month, activities: monthly.get(key) ?? 0 })),
    sdgImpact: sdgs.filter((sdg) => bySdg.has(sdg._id)).map((sdg) => ({ name: `SDG ${sdg._id}`, value: bySdg.get(sdg._id) ?? 0 })),
    joinedChallenges: joinedChallenges.slice(0, 12).map((challenge) => ({
      id: String(challenge._id), title: challenge.title, status: participationByChallenge.get(String(challenge._id))?.status ?? challenge.status ?? "JOINED",
      points: Number(challenge.points ?? 0), participants: Number(challenge.participants ?? 0),
      progress: Math.max(0, Math.min(100, Number(participationByChallenge.get(String(challenge._id))?.progress ?? 0))),
    })),
    recommendedSdgs,
    recommendedChallenges: challengeRecommendations.map((challenge) => ({
		id: String(challenge._id), title: String(challenge.title ?? "Challenge"), difficulty: String(challenge.difficulty ?? "Medium"),
		points: Number(challenge.points ?? 0), participants: Number(challenge.participants ?? 0), sdgNumbers: Array.isArray(challenge.sdgNumbers) ? challenge.sdgNumbers : [],
	})),
    projectProgress: await Promise.all(projects.slice(0, 12).map(async (project) => {
      const progress = await getProjectProgress(String(project._id));
      return {
        id: String(project._id), title: project.title, status: project.status ?? "ACTIVE",
        progress: Number(progress.progress), milestones: progress.total,
        completedMilestones: progress.completed,
      };
    })),
    environmentalImpact: {
      ...environmentalTotals,
      verifiedSubmissions: environmentalRecords.length,
      monthly: monthKeys.map(({ key, month }) => ({ month, verifiedSubmissions: environmentalMonthly.get(key) ?? 0 })),
    },
    communityAnalytics: {
      reportsByStatus: reportStatuses,
      monthlyReports: monthKeys.map(({ key, month }) => ({ month, reports: reportMonthly.get(key) ?? 0 })),
      recentReports: userReports.slice(0, 6).map((report) => ({ id: String(report._id), title: report.title, status: normalizeCommunityReportStatus(report.status), createdAt: report.createdAt })),
    },
    leaderboard: {
      userRank: usersAbove + 1,
      topUsers: leaderboardUsers.map((entry, index) => ({ id: String(entry._id), name: entry.name, points: Number(entry.impactPoints ?? 0), rank: index + 1 })),
    },
  });
}

export async function adminOverview(_req: Request, res: Response) {
  const now = new Date();
  const monthKeys = Array.from({ length: 6 }, (_, offset) => {
    const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (5 - offset), 1));
    return {
      key: `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`,
      month: date.toLocaleString("en", { month: "short", timeZone: "UTC" }),
    };
  });
  const firstMonth = monthKeys[0].key;

  const [userSummaryRows, activitySummaryRows, projectSummaryRows, reportSummaryRows, certificateCount, pendingCertificateCount, sdgs, environmentalSummaryRows, recentAuditLogs, pendingItems] = await Promise.all([
    (await getCollection("User")).aggregate<any>([
      { $match: { isDemo: { $ne: true } } },
      { $facet: {
        totals: [{ $group: { _id: null, users: { $sum: 1 }, activeUsers: { $sum: { $cond: [{ $and: [{ $eq: ["$status", "ACTIVE"] }, { $eq: ["$emailVerified", true] }] }, 1, 0] } } } }],
        growth: [{ $match: { createdAt: { $type: "date" } } }, { $group: { _id: { $dateToString: { format: "%Y-%m", date: "$createdAt", timezone: "UTC" } }, count: { $sum: 1 } } }, { $match: { _id: { $gte: firstMonth } } }],
      } },
    ]).toArray(),
    (await getCollection("Activity")).aggregate<any>([
      { $match: { isDemo: { $ne: true } } },
      { $facet: {
        totals: [{ $group: { _id: null, total: { $sum: 1 }, pending: { $sum: { $cond: [{ $eq: ["$status", "PENDING"] }, 1, 0] } }, verified: { $sum: { $cond: [{ $eq: ["$status", "VERIFIED"] }, 1, 0] } }, rejected: { $sum: { $cond: [{ $eq: ["$status", "REJECTED"] }, 1, 0] } }, points: { $sum: { $cond: [{ $eq: ["$status", "VERIFIED"] }, { $ifNull: ["$points", 0] }, 0] } } } }],
        growth: [{ $match: { createdAt: { $type: "date" } } }, { $group: { _id: { $dateToString: { format: "%Y-%m", date: "$createdAt", timezone: "UTC" } }, count: { $sum: 1 } } }, { $match: { _id: { $gte: firstMonth } } }],
        verifiedGrowth: [{ $match: { status: "VERIFIED" } }, { $group: { _id: { $dateToString: { format: "%Y-%m", date: { $ifNull: ["$reviewedAt", "$createdAt"] }, timezone: "UTC", onNull: "unknown" } }, count: { $sum: 1 } } }, { $match: { _id: { $gte: firstMonth } } }],
        sdgs: [{ $match: { status: "VERIFIED", sdgId: { $type: "number" } } }, { $group: { _id: "$sdgId", count: { $sum: 1 } } }],
      } },
    ]).toArray(),
    (await getCollection("Project")).aggregate<any>([
      { $facet: {
        total: [{ $match: publishedProjectFilter() }, { $count: "count" }],
        statuses: [{ $match: { isDemo: { $ne: true }, deletedAt: { $exists: false }, isDeleted: { $ne: true } } }, { $group: { _id: { $ifNull: ["$status", "ACTIVE"] }, count: { $sum: 1 } } }],
        participants: [
          { $match: publishedProjectFilter() },
          { $unwind: "$memberIds" },
          { $group: { _id: "$memberIds" } },
          { $lookup: {
            from: "User",
            let: { userId: "$_id" },
            pipeline: [
              { $match: { $expr: { $and: [{ $eq: ["$_id", "$$userId"] }, { $eq: ["$status", "ACTIVE"] }, { $eq: ["$emailVerified", true] }, { $ne: ["$isDemo", true] }] } } },
              { $project: { _id: 1 } },
            ],
            as: "registeredUser",
          } },
          { $match: { $expr: { $gt: [{ $size: "$registeredUser" }, 0] } } },
          { $count: "count" },
        ],
      } },
    ]).toArray(),
    (await getCollection("CommunityReport")).aggregate<any>([
      { $match: { isDemo: { $ne: true }, deletedAt: { $exists: false }, isDeleted: { $ne: true } } },
      { $group: { _id: "$status", count: { $sum: 1 } } },
    ]).toArray(),
    (await getCollection("Certificate")).countDocuments({ status: "ACTIVE" }),
    (await getCollection("Certificate")).countDocuments({ status: "PENDING" }),
    (await getCollection("Sdg")).find().sort({ _id: 1 }).toArray(),
    (await getCollection("environmentalActivities")).aggregate<any>([
      { $match: { isDemo: { $ne: true } } },
      { $facet: {
        types: [{ $group: { _id: "$type", quantity: { $sum: { $ifNull: ["$quantity", 0] } }, count: { $sum: 1 } } }],
        sdgs: [{ $unwind: "$sdgNumbers" }, { $group: { _id: "$sdgNumbers" } }],
      } },
    ]).toArray(),
    getRecentAdminActions(),
    (await getCollection("Activity")).aggregate<any>([
      { $match: { status: "PENDING", isDemo: { $ne: true } } },
      { $lookup: { from: "User", let: { userId: "$userId" }, pipeline: [{ $match: { $expr: { $eq: ["$_id", "$$userId"] } } }, { $project: { name: 1, email: 1 } }], as: "user" } },
      { $unwind: { path: "$user", preserveNullAndEmptyArrays: true } },
      { $sort: { createdAt: -1 } }, { $limit: 8 },
    ]).toArray(),
  ]);

  const users = userSummaryRows[0]?.totals[0] ?? { users: 0, activeUsers: 0 };
  const activity = activitySummaryRows[0] ?? { totals: [], growth: [], verifiedGrowth: [], sdgs: [] };
  const activityTotals = activity.totals[0] ?? { total: 0, pending: 0, verified: 0, rejected: 0 };
  const projectSummary = projectSummaryRows[0] ?? { total: [], statuses: [], participants: [] };
  const reportCounts = new Map(reportSummaryRows.map((row) => [String(row._id), Number(row.count)]));
  const environmental = environmentalSummaryRows[0] ?? { types: [], sdgs: [] };
  const activityGrowth = new Map<string, number>(activity.growth.map((row: any) => [String(row._id), Number(row.count)] as [string, number]));
  const verifiedGrowth = new Map<string, number>(activity.verifiedGrowth.map((row: any) => [String(row._id), Number(row.count)] as [string, number]));
  const userGrowth = new Map<string, number>((userSummaryRows[0]?.growth ?? []).map((row: any) => [String(row._id), Number(row.count)] as [string, number]));
  const sdgCounts = new Map<number, number>(activity.sdgs.map((row: any) => [Number(row._id), Number(row.count)] as [number, number]));
  const projectCounts = new Map<string, number>(projectSummary.statuses.map((row: any) => [String(row._id), Number(row.count)] as [string, number]));
  const projectStatuses = ["DRAFT", "PENDING", "PUBLISHED", "ACTIVE", "COMPLETED", "ARCHIVED", "REJECTED"].map((status) => ({ status, count: projectCounts.get(status) ?? 0 }));
  const submittedReports = (reportCounts.get("SUBMITTED") ?? 0) + (reportCounts.get("REPORTED") ?? 0);
  const underReviewReports = reportCounts.get("UNDER_REVIEW") ?? 0;
  const investigatingReports = (reportCounts.get("INVESTIGATING") ?? 0) + (reportCounts.get("IN_PROGRESS") ?? 0);
  const resolvedReports = reportCounts.get("RESOLVED") ?? 0;
  const rejectedReports = reportCounts.get("REJECTED") ?? 0;
  const reportStatuses = [
    { status: "SUBMITTED", count: submittedReports },
    { status: "UNDER_REVIEW", count: underReviewReports },
    { status: "INVESTIGATING", count: investigatingReports },
    { status: "RESOLVED", count: resolvedReports },
    { status: "REJECTED", count: rejectedReports },
  ];
  const typeTotals = new Map<string, { quantity: number; count: number }>(environmental.types.map((row: any) => [String(row._id), { quantity: Number(row.quantity), count: Number(row.count) }] as [string, { quantity: number; count: number }]));
  const getEcoTotal = (type: string) => typeTotals.get(type)?.quantity ?? 0;
  const ecoSdgNumbers = environmental.sdgs.map((row: any) => Number(row._id));
  const sdgsCovered = new Set([...activity.sdgs.map((row: any) => Number(row._id)), ...ecoSdgNumbers].filter((id: number) => Number.isInteger(id) && id >= 1 && id <= 17)).size;
  const projectTotal = Number(projectSummary.total[0]?.count ?? 0);
  const environmentalSubmissions = environmental.types.reduce((sum: number, row: any) => sum + Number(row.count), 0);

  const [studentCount, communityCount, challengeCount, activeChallengeCount, challengeParticipationCount, pendingEnvironmental, rejectedEnvironmental, completedProjects, activeProjects, pointsTotalRows, pointsBySourceRows, badgeCount, projectTrendRows, participationTrendRows, environmentalTrendRows, engagementRows, environmentalSdgRows] = await Promise.all([
    (await getCollection("User")).countDocuments({ role: "STUDENT", isDemo: { $ne: true } }),
    (await getCollection("User")).countDocuments({ role: "COMMUNITY", isDemo: { $ne: true } }),
    (await getCollection("Challenge")).countDocuments({ isDemo: { $ne: true }, deletedAt: { $exists: false }, isDeleted: { $ne: true } }),
    (await getCollection("Challenge")).countDocuments({ ...activeChallengeFilter(now), isDemo: { $ne: true } }),
    (await getCollection("ChallengeParticipation")).countDocuments({ status: { $ne: "WITHDRAWN" }, isDemo: { $ne: true } }),
    (await getCollection("activitySubmissions")).countDocuments({ status: "PENDING", isDemo: { $ne: true } }),
    (await getCollection("activitySubmissions")).countDocuments({ status: "REJECTED", isDemo: { $ne: true } }),
    (await getCollection("Project")).countDocuments({ status: "COMPLETED", isDemo: { $ne: true }, deletedAt: { $exists: false }, isDeleted: { $ne: true } }),
    (await getCollection("Project")).countDocuments({ status: { $in: ["ACTIVE", "PUBLISHED"] }, isDemo: { $ne: true }, deletedAt: { $exists: false }, isDeleted: { $ne: true } }),
    (await getCollection("User")).aggregate<any>([{ $match: { isDemo: { $ne: true } } }, { $group: { _id: null, points: { $sum: { $ifNull: ["$impactPoints", 0] } } } }]).toArray(),
    (await getCollection("PointsTransaction")).aggregate<any>([{ $match: { isDemo: { $ne: true } } }, { $group: { _id: "$sourceType", points: { $sum: "$points" }, transactions: { $sum: 1 } } }, { $sort: { points: -1, _id: 1 } }]).toArray(),
    (await getCollection("UserBadge")).countDocuments({ isDemo: { $ne: true } }),
    (await getCollection("Project")).aggregate<any>([{ $match: { isDemo: { $ne: true }, deletedAt: { $exists: false }, isDeleted: { $ne: true }, createdAt: { $type: "date", $gte: new Date(`${firstMonth}-01T00:00:00.000Z`) } } }, { $group: { _id: { $dateToString: { format: "%Y-%m", date: "$createdAt", timezone: "UTC" } }, count: { $sum: 1 } } }]).toArray(),
    (await getCollection("ChallengeParticipation")).aggregate<any>([{ $match: { status: { $ne: "WITHDRAWN" }, isDemo: { $ne: true }, joinedAt: { $type: "date", $gte: new Date(`${firstMonth}-01T00:00:00.000Z`) } } }, { $group: { _id: { $dateToString: { format: "%Y-%m", date: "$joinedAt", timezone: "UTC" } }, count: { $sum: 1 } } }]).toArray(),
    (await getCollection("environmentalActivities")).aggregate<any>([{ $match: { isDemo: { $ne: true }, verifiedAt: { $type: "date", $gte: new Date(`${firstMonth}-01T00:00:00.000Z`) } } }, { $group: { _id: { $dateToString: { format: "%Y-%m", date: "$verifiedAt", timezone: "UTC" } }, count: { $sum: 1 }, quantity: { $sum: { $ifNull: ["$quantity", 0] } } } }]).toArray(),
    (await getCollection("Activity")).aggregate<any>([
      { $match: { isDemo: { $ne: true }, createdAt: { $type: "date", $gte: new Date(`${firstMonth}-01T00:00:00.000Z`) } } },
      { $project: { month: { $dateToString: { format: "%Y-%m", date: "$createdAt", timezone: "UTC" } }, userId: 1 } },
      { $unionWith: { coll: "Message", pipeline: [
        { $match: { isDeleted: { $ne: true }, moderationStatus: { $ne: "REMOVED" }, createdAt: { $type: "date", $gte: new Date(`${firstMonth}-01T00:00:00.000Z`) } } },
        { $project: { month: { $dateToString: { format: "%Y-%m", date: "$createdAt", timezone: "UTC" } }, userId: 1 } },
      ] } },
      { $group: { _id: { month: "$month", userId: "$userId" } } },
      { $group: { _id: "$_id.month", count: { $sum: 1 } } },
    ]).toArray(),
    (await getCollection("environmentalActivities")).aggregate<any>([{ $match: { isDemo: { $ne: true } } }, { $unwind: "$sdgNumbers" }, { $group: { _id: "$sdgNumbers", count: { $sum: 1 } } }]).toArray(),
  ]);
  const environmentalSdgCounts = new Map<number, number>(environmentalSdgRows.map((row: any) => [Number(row._id), Number(row.count)] as [number, number]));
  const monthlyMap = (rows: any[]) => new Map<string, number>(rows.map((row) => [String(row._id), Number(row.count)] as [string, number]));
  const projectTrend = monthlyMap(projectTrendRows);
  const participationTrend = monthlyMap(participationTrendRows);
  const environmentalTrend = monthlyMap(environmentalTrendRows);
  const engagementTrend = monthlyMap(engagementRows);
  const pendingSubmissionCount = Number(activityTotals.pending) + pendingEnvironmental;
  const approvedSubmissionCount = Number(activityTotals.verified) + environmentalSubmissions;
  const rejectedSubmissionCount = Number(activityTotals.rejected) + rejectedEnvironmental;

  res.json({
    stats: {
      users: Number(users.users), students: studentCount, publicUsers: communityCount, activeUsers: Number(users.activeUsers), totalActivities: Number(activityTotals.total),
      pendingActivities: Number(activityTotals.pending), verifiedActivities: Number(activityTotals.verified), rejectedActivities: Number(activityTotals.rejected),
      pendingSubmissions: pendingSubmissionCount, approvedSubmissions: approvedSubmissionCount, rejectedSubmissions: rejectedSubmissionCount,
      totalPoints: Number(pointsTotalRows[0]?.points ?? activityTotals.points), totalBadgesEarned: badgeCount,
      challenges: challengeCount, activeChallenges: activeChallengeCount, challengeParticipation: challengeParticipationCount,
      activeProjects, completedProjects, certificates: certificateCount, pendingCertificates: pendingCertificateCount, sdgsCovered, projects: projectTotal,
      participants: Number(projectSummary.participants[0]?.count ?? 0),
      reports: submittedReports + underReviewReports + investigatingReports + resolvedReports + rejectedReports, pendingReports: submittedReports,
      reportsUnderReview: underReviewReports + investigatingReports,
      resolvedReports, environmentalSubmissions,
    },
    activityGrowth: monthKeys.map(({ key, month }) => ({ month, activities: activityGrowth.get(key) ?? 0, verifiedActivities: verifiedGrowth.get(key) ?? 0, users: userGrowth.get(key) ?? 0 })),
    sdgImpact: sdgs.map((sdg) => ({ name: `SDG ${sdg._id}`, value: (sdgCounts.get(Number(sdg._id)) ?? 0) + (environmentalSdgCounts.get(Number(sdg._id)) ?? 0) })),
    projectCreationTrends: monthKeys.map(({ key, month }) => ({ month, projects: projectTrend.get(key) ?? 0 })),
    challengeParticipationTrends: monthKeys.map(({ key, month }) => ({ month, participants: participationTrend.get(key) ?? 0 })),
    environmentalTrends: monthKeys.map(({ key, month }) => ({ month, verifiedActivities: environmentalTrend.get(key) ?? 0 })),
    submissionStatuses: [
      { status: "PENDING", count: pendingSubmissionCount },
      { status: "APPROVED", count: approvedSubmissionCount },
      { status: "REJECTED", count: rejectedSubmissionCount },
    ],
    pointsDistribution: pointsBySourceRows.map((row: any) => ({ source: String(row._id ?? "Other").replaceAll("_", " "), points: Number(row.points ?? 0), transactions: Number(row.transactions ?? 0) })),
    userEngagementTrends: monthKeys.map(({ key, month }) => ({ month, engagedUsers: engagementTrend.get(key) ?? 0 })),
    projectStatuses,
    reportStatuses,
    environmentalImpact: {
      trees: getEcoTotal("TREE_PLANTATION"), litres: getEcoTotal("WATER_CONSERVATION"),
      wasteKg: getEcoTotal("WASTE_REDUCTION"), speciesObservations: getEcoTotal("BIODIVERSITY"), verifiedSubmissions: environmentalSubmissions,
    },
    recentAuditLogs,
    pending: pendingItems.map((item) => ({ ...toApiDocument(item), student: item.user?.name ?? "Unknown", email: item.user?.email ?? "", sdg: item.sdgId })),
  });
}

export async function adminActivities(req: Request, res: Response) {
  const collection = await getCollection("Activity");
  const pagination = getApiPagination(req);
  const pipeline: Record<string, unknown>[] = [{ $sort: { createdAt: -1 } }];
  if (pagination.enabled) pipeline.push({ $skip: pagination.skip }, { $limit: pagination.limit });
  pipeline.push(
    { $lookup: { from: "User", let: { userId: "$userId" }, pipeline: [{ $match: { $expr: { $eq: ["$_id", "$$userId"] } } }, { $project: { name: 1, email: 1 } }], as: "user" } },
    { $unwind: { path: "$user", preserveNullAndEmptyArrays: true } },
  );
  const items = await collection.aggregate(pipeline).toArray();
  if (pagination.enabled) setApiPaginationTotal(req, res, await collection.countDocuments());
  res.json(items.map((item) => ({ ...toApiDocument(item), student: item.user?.name ?? "Unknown", email: item.user?.email ?? "", sdg: item.sdgId, evidence: item.evidenceUrl ?? "", submitted: item.createdAt })));
}

export async function reviewActivity(req: Request, res: Response) {
  const id = String(req.params.id);
  const activity = req.body.status === "VERIFIED"
    ? await verifyActivity(id, req.body.reviewNote, req.user!.id)
    : await rejectActivity(id, req.body.reviewNote, req.user!.id);
  if (!activity) return res.status(404).json({ error: "Activity not found" });
  await recordAdminAction(req.user!.id, `ACTIVITY_${req.body.status}`, "ACTIVITY", id, `${activity.title} was ${req.body.status.toLowerCase()}.`);
  return res.json(activity);
}

export async function adminUsers(req: Request, res: Response) {
  const usersCollection = await getCollection("User");
  const pagination = getApiPagination(req);
  const query = usersCollection.find({}, { projection: { name: 1, email: 1, role: 1, phoneNumber: 1, department: 1, permissions: 1, impactPoints: 1, isDemo: 1, status: 1, createdAt: 1, emailVerified: 1 } }).sort({ createdAt: -1 });
  if (pagination.enabled) query.skip(pagination.skip).limit(pagination.limit);
  const users = await query.toArray();
  if (pagination.enabled) setApiPaginationTotal(req, res, await usersCollection.countDocuments());
  const pageIds = users.map((user) => user._id);
  const counts = pageIds.length
    ? await (await getCollection("Activity")).aggregate([{ $match: { userId: { $in: pageIds } } }, { $group: { _id: "$userId", count: { $sum: 1 } } }]).toArray()
    : [];
  const activityCount = new Map(counts.map((item) => [item._id, item.count]));
  res.json(users.map((user) => ({ ...toApiDocument(user), points: Number(user.impactPoints ?? 0), activities: activityCount.get(user._id) ?? 0, status: user.emailVerified === true ? (user.status ?? "ACTIVE") : "UNVERIFIED" })));
}

export async function updateAdminUser(req: Request, res: Response) {
	const users = await getCollection("User");
	const user = await users.findOne({ _id: String(req.params.id) }, { projection: { role: 1, status: 1, emailVerified: 1 } });
	if (!user) return res.status(404).json({ error: "User not found." });

	const role = (req.body.role ?? user.role) as Role;
	const status = String(req.body.status ?? user.status ?? "ACTIVE");
	if (role === "ADMIN" && user.role !== "ADMIN") {
		return res.status(409).json({ error: "Only one administrator account is allowed. Admin roles can only be provisioned by the one-time authorized setup." });
	}
	if (String(user._id) === req.user!.id && (role !== "ADMIN" || status !== "ACTIVE")) {
		return res.status(400).json({ error: "You cannot remove your own administrator access or suspend your account." });
	}
	if (user.role === "ADMIN" && user.status === "ACTIVE" && (role !== "ADMIN" || status !== "ACTIVE")) {
		const activeAdmins = await users.countDocuments({ role: "ADMIN", status: "ACTIVE" });
		if (activeAdmins <= 1) return res.status(409).json({ error: "At least one active administrator account must remain." });
	}

	const now = new Date();
	const update: Record<string, unknown> = { role, status, updatedAt: now };
	const changes: Record<string, unknown> = { $set: update };
	if (role === "ADMIN") update.permissions = [...ADMIN_PERMISSIONS];
	else changes.$unset = { permissions: "" };
	await users.updateOne({ _id: user._id }, changes);
	const updated = await users.findOne(
		{ _id: user._id },
		{ projection: { name: 1, email: 1, role: 1, phoneNumber: 1, department: 1, permissions: 1, impactPoints: 1, isDemo: 1, status: 1, createdAt: 1, emailVerified: 1 } },
	);
	if (!updated) return res.status(404).json({ error: "User not found." });
	const activities = await (await getCollection("Activity")).countDocuments({ userId: user._id });
	await recordAdminAction(req.user!.id, "USER_UPDATED", "USER", String(user._id), `Account role set to ${role}; status set to ${status}.`);
	return res.json({ ...toApiDocument(updated), points: Number(updated.impactPoints ?? 0), activities, status: updated.emailVerified === true ? (updated.status ?? "ACTIVE") : "UNVERIFIED" });
}

export async function myCertificates(req: Request, res: Response) {
  const collection = await getCollection("Certificate");
  const filter = { userId: req.user!.id, status: "ACTIVE" };
  const pagination = getApiPagination(req);
  const query = collection.find(filter).sort({ issuedAt: -1 });
  if (pagination.enabled) query.skip(pagination.skip).limit(pagination.limit);
  const items = await query.toArray();
  if (pagination.enabled) setApiPaginationTotal(req, res, await collection.countDocuments(filter));
  res.json(items.map(toApiDocument));
}

export async function verifyCertificate(req: Request, res: Response) {
  const certificate = await (await getCollection("Certificate")).findOne({ $or: [{ _id: req.params.id }, { certificateNumber: req.params.id }] });
  if (!certificate || certificate.status !== "ACTIVE") return res.status(404).json({ error: "Certificate not found or not approved" });
  const user = await (await getCollection("User")).findOne({ _id: certificate.userId }, { projection: { name: 1 } });
  return res.json({ ...toApiDocument(certificate), recipient: user?.name ?? "SustainX member", verified: true });
}
