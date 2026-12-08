import {
  Request,
  Response,
} from "express";
import { randomUUID } from "node:crypto";

import { Document } from "mongodb";
import { getCollection, toApiDocument } from "../config/db";
import { getApiPagination, setApiPaginationTotal } from "../middleware/apiV1";
import { updateProjectProgress } from "../services/projectMetrics.service";
import { getChallengeTasks } from "../services/challengeTasks.service";
import { calculatePoints } from "../utils/points";

function activityToApi(document: Document) {
  const activity = toApiDocument(document) as Record<string, any>;
  activity.user = document.user ? { name: document.user.name } : undefined;
  activity.sdg = document.sdg ? toApiDocument(document.sdg) : null;
  activity.challenge = document.challenge
    ? toApiDocument(document.challenge)
    : null;
  return activity;
}

function activityJoins() {
  return [
    {
      $lookup: {
        from: "Sdg",
        let: { goalId: "$sdgId" },
        pipeline: [
          { $match: { $expr: { $eq: ["$_id", "$$goalId"] }, isActive: { $ne: false }, status: { $ne: "ARCHIVED" }, $or: [{ publishedAt: { $ne: null } }, { status: "PUBLISHED" }] } },
          { $project: { _id: 1, name: 1, shortName: 1, description: 1, longDescription: 1, color: 1, category: 1, targetCount: 1 } },
        ],
        as: "sdg",
      },
    },
    { $unwind: { path: "$sdg", preserveNullAndEmptyArrays: true } },
    {
      $lookup: {
        from: "Challenge",
        localField: "challengeId",
        foreignField: "_id",
        as: "challenge",
      },
    },
    { $unwind: { path: "$challenge", preserveNullAndEmptyArrays: true } },
  ];
}

export async function listActivities(
  req: Request,
  res: Response
) {
  const filter: Document = {};
  const requestedStatus = typeof req.query.status === "string" && req.query.status !== "ALL" ? req.query.status : undefined;
  if (requestedStatus && !["PENDING", "VERIFIED", "REJECTED", "NEEDS_INFO"].includes(requestedStatus)) return res.status(400).json({ error: "status is not a supported submission status." });
  if (requestedStatus && requestedStatus !== "VERIFIED" && req.user?.role !== "ADMIN") return res.status(403).json({ error: "Only administrators can view unverified submissions." });
  if (requestedStatus) filter.status = requestedStatus;
  else if (req.user?.role !== "ADMIN") filter.status = "VERIFIED";
  if (req.user?.role !== "ADMIN") filter.isDemo = { $ne: true };
  if (typeof req.query.sdgId === "string") {
    const sdgId = Number(req.query.sdgId);
    if (!Number.isInteger(sdgId) || sdgId < 1 || sdgId > 17) return res.status(400).json({ error: "sdgId must be an integer between 1 and 17." });
    filter.sdgId = sdgId;
  }
  for (const key of ["challengeId", "projectId"] as const) {
    if (typeof req.query[key] === "string" && req.query[key]) filter[key] = req.query[key];
  }
  const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
  if (search.length > 100) return res.status(400).json({ error: "search must be 100 characters or fewer." });
  if (search) filter.title = { $regex: search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" };
  const collection = await getCollection("Activity");
  const pagination = getApiPagination(req);
  const pipeline: Document[] = [
      { $match: filter },
      ...activityJoins(),
      {
        $lookup: {
          from: "User",
          localField: "userId",
          foreignField: "_id",
          as: "user",
        },
      },
      { $unwind: { path: "$user", preserveNullAndEmptyArrays: true } },
      { $sort: { createdAt: -1 } },
  ];
  if (pagination.enabled) pipeline.push({ $skip: pagination.skip }, { $limit: pagination.limit });
  const activities = await collection.aggregate(pipeline).toArray();
  if (pagination.enabled) setApiPaginationTotal(req, res, await collection.countDocuments(filter));

  res.json(activities.map(activityToApi));
}

export async function createActivity(
  req: Request,
  res: Response
) {
  const { title, description, location, evidenceUrl, evidenceUrls, measurableResult, completionDate, completedTaskIds, quantity, sdgId, challengeId, category, latitude, longitude, projectId } = req.body;
  const attachedEvidence = [...new Set([...(Array.isArray(evidenceUrls) ? evidenceUrls : []), ...(evidenceUrl ? [evidenceUrl] : [])])];
  const sdgs = await getCollection("Sdg");
  if (!(await sdgs.findOne({ _id: sdgId, isActive: { $ne: false }, status: { $ne: "ARCHIVED" }, $or: [{ publishedAt: { $ne: null } }, { status: "PUBLISHED" }] }))) {
    return res.status(400).json({ error: "This SDG is not currently published." });
  }
  if (challengeId && !(await (await getCollection("Challenge")).findOne({ _id: challengeId }))) {
    return res.status(400).json({ error: "Challenge not found" });
  }
  if (challengeId) {
    if (req.user!.role !== "STUDENT") return res.status(403).json({ error: "Only students can submit challenge evidence." });
    const challenge = await (await getCollection("Challenge")).findOne({ _id: challengeId });
    if (!challenge || !["ACTIVE", "PUBLISHED"].includes(String(challenge.status).toUpperCase()) || challenge.isPublished === false) {
      return res.status(409).json({ error: "This challenge is not accepting submissions right now." });
    }
    const now = new Date();
    const startsAtValue = challenge.startDate ?? challenge.createdAt;
    const startsAt = startsAtValue ? new Date(startsAtValue) : null;
    const endsAtValue = challenge.endDate ?? challenge.deadline;
    const explicitEnd = endsAtValue ? new Date(endsAtValue) : null;
    const endsAt = explicitEnd ?? (startsAt && Number(challenge.durationDays) > 0 ? new Date(startsAt.getTime() + Number(challenge.durationDays) * 86_400_000) : null);
    if ((startsAt && !Number.isNaN(startsAt.getTime()) && startsAt > now) || (endsAt && !Number.isNaN(endsAt.getTime()) && endsAt < now)) {
      return res.status(409).json({ error: "Challenge submissions must be made within the published challenge dates." });
    }
    const challengeSdgNumbers = Array.isArray(challenge.sdgNumbers) && challenge.sdgNumbers.length ? challenge.sdgNumbers.map(Number) : [Number(challenge.sdgId)];
    if (!challengeSdgNumbers.includes(Number(sdgId))) return res.status(400).json({ error: "Select an SDG associated with this challenge." });
    const participation = await (await getCollection("ChallengeParticipation")).findOne({ challengeId, userId: req.user!.id, status: { $ne: "WITHDRAWN" } });
    const legacyJoined = Array.isArray(challenge?.joinedUserIds) && challenge.joinedUserIds.includes(req.user!.id);
    if (!participation && !legacyJoined) return res.status(403).json({ error: "Join this challenge before submitting evidence." });
    if (participation?.status === "COMPLETED") return res.status(409).json({ error: "This challenge is already complete for your account." });
    const awaitingReview = await (await getCollection("Activity")).findOne({ challengeId, userId: req.user!.id, status: { $in: ["PENDING", "NEEDS_INFO"] } }, { projection: { _id: 1 } });
    if (awaitingReview) return res.status(409).json({ error: "A challenge submission is already awaiting review. Wait for the review or update the requested changes." });
    const tasks = getChallengeTasks(challenge);
    const selectedTasks = Array.isArray(completedTaskIds) ? new Set(completedTaskIds.map(String)) : new Set<string>();
    if (tasks.some((task) => !selectedTasks.has(task.id))) return res.status(400).json({ error: "Mark each configured activity complete before submitting the challenge." });
    const taskProgress = await (await getCollection("ChallengeTaskProgress")).find({ challengeId, userId: req.user!.id, completed: true, taskId: { $in: tasks.map((task) => task.id) } }, { projection: { taskId: 1 } }).toArray();
    if (taskProgress.length < tasks.length) return res.status(409).json({ error: "Record self-reported progress for each configured activity before submitting." });
    if (["PHOTO", "PHOTO_AND_DESCRIPTION", "DOCUMENT", "DAILY_LOG"].includes(String(challenge.evidenceType ?? "PHOTO_AND_DESCRIPTION")) && !attachedEvidence.length) return res.status(400).json({ error: "Attach evidence as required by this challenge." });
  }

  if (projectId) {
    const project = await (await getCollection("Project")).findOne({ _id: String(projectId), deletedAt: { $exists: false }, isDeleted: { $ne: true } });
    if (!project || !["PUBLISHED", "ACTIVE"].includes(String(project.status).toUpperCase()) || String(project.visibility ?? "PUBLIC").toUpperCase() === "PRIVATE" || project.isPublished === false) {
      return res.status(409).json({ error: "Project activities are available only for approved, active projects." });
    }
    const startDate = project.startDate ? new Date(project.startDate) : null;
    const endValue = project.endDate ?? project.deadline;
    const endDate = endValue ? new Date(endValue) : null;
    const now = new Date();
    if ((startDate && !Number.isNaN(startDate.getTime()) && startDate > now) || (endDate && !Number.isNaN(endDate.getTime()) && endDate < now)) {
      return res.status(409).json({ error: "This project is not currently accepting activities." });
    }
    const approved = String(project.ownerId) === req.user!.id
      || (Array.isArray(project.memberIds) && project.memberIds.includes(req.user!.id))
      || Boolean(await (await getCollection("ProjectMembership")).findOne({ projectId: String(project._id), userId: req.user!.id, status: "APPROVED" }));
    if (!approved) return res.status(403).json({ error: "Only approved project members can submit project activities." });
    const projectSdgs = Array.isArray(project.sdgNumbers) && project.sdgNumbers.length ? project.sdgNumbers : [project.sdgId];
    if (!projectSdgs.includes(sdgId)) return res.status(400).json({ error: "Choose an SDG associated with this project." });
  }

  const submitter = await (await getCollection("User")).findOne({ _id: req.user!.id }, { projection: { isDemo: 1 } });
  const activity = {
    _id: randomUUID(),
    title,
    description,
    location,
    ...(attachedEvidence.length ? { evidenceUrl: attachedEvidence[0], evidenceUrls: attachedEvidence } : {}),
    ...(challengeId ? { measurableResult: String(measurableResult ?? "").trim(), completionDate: completionDate ? new Date(completionDate) : new Date(), completedTaskIds: Array.isArray(completedTaskIds) ? completedTaskIds.map(String) : [] } : {}),
    quantity,
    ...(category ? { category } : {}),
    ...(typeof latitude === "number" ? { latitude } : {}),
    ...(typeof longitude === "number" ? { longitude } : {}),
    status: "PENDING",
    ...(submitter?.isDemo === true ? { isDemo: true } : {}),
    points: challengeId ? 0 : calculatePoints(quantity),
    userId: req.user!.id,
    sdgId,
    ...(challengeId ? { challengeId } : {}),
    ...(projectId ? { projectId } : {}),
    createdAt: new Date(),
    reviewedAt: null,
    reviewNote: null,
  };
  await (await getCollection("Activity")).insertOne(activity);
  if (projectId) await updateProjectProgress(String(projectId));

  if (challengeId) {
    await (await getCollection("ChallengeParticipation")).updateOne(
      { challengeId, userId: req.user!.id },
      {
        $set: { status: "IN_PROGRESS", updatedAt: activity.createdAt },
        $setOnInsert: { _id: randomUUID(), progress: 0, joinedAt: activity.createdAt, createdAt: activity.createdAt, ...(activity.isDemo === true ? { isDemo: true } : {}) },
      },
      { upsert: true },
    );
  }

  res
    .status(201)
    .json(toApiDocument(activity));
}

export async function myActivities(
  req: Request,
  res: Response
) {
  const filter: Document = { userId: req.user!.id };
  if (typeof req.query.status === "string" && req.query.status !== "ALL") {
    if (!["PENDING", "VERIFIED", "REJECTED", "NEEDS_INFO"].includes(req.query.status)) return res.status(400).json({ error: "status is not a supported submission status." });
    filter.status = req.query.status;
  }
  const collection = await getCollection("Activity");
  const pagination = getApiPagination(req);
  const pipeline: Document[] = [
      { $match: filter },
      ...activityJoins(),
      { $sort: { createdAt: -1 } },
  ];
  if (pagination.enabled) pipeline.push({ $skip: pagination.skip }, { $limit: pagination.limit });
  const activities = await collection.aggregate(pipeline).toArray();
  if (pagination.enabled) setApiPaginationTotal(req, res, await collection.countDocuments(filter));

  res.json(activities.map(activityToApi));
}
