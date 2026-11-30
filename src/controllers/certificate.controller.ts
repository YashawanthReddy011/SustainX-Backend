import { randomUUID } from "node:crypto";
import { Request, Response } from "express";
import { getCollection, toApiDocument } from "../config/db";
import { recordAdminAction } from "../services/adminAudit.service";

const CERTIFICATE_STATUSES = ["PENDING", "ACTIVE", "REJECTED", "REVOKED"] as const;

export async function listAdminCertificates(req: Request, res: Response) {
  const requestedStatus = String(req.query.status ?? "PENDING").toUpperCase();
  const filter = requestedStatus === "ALL"
    ? {}
    : CERTIFICATE_STATUSES.includes(requestedStatus as (typeof CERTIFICATE_STATUSES)[number])
      ? { status: requestedStatus }
      : { status: "PENDING" };
  const certificates = await (await getCollection("Certificate")).find(filter).sort({ issuedAt: -1 }).limit(100).toArray();
  const userIds = [...new Set(certificates.map((item) => String(item.userId)))];
  const activityIds = [...new Set(certificates.map((item) => String(item.activityId)))];
  const [users, activities] = await Promise.all([
    userIds.length ? (await getCollection("User")).find({ _id: { $in: userIds } }, { projection: { name: 1, email: 1 } }).toArray() : [],
    activityIds.length ? (await getCollection("Activity")).find({ _id: { $in: activityIds } }, { projection: { title: 1 } }).toArray() : [],
  ]);
  const userById = new Map(users.map((user) => [String(user._id), user]));
  const activityById = new Map(activities.map((activity) => [String(activity._id), activity]));
  return res.json(certificates.map((certificate) => {
    const user = userById.get(String(certificate.userId));
    const activity = activityById.get(String(certificate.activityId));
    return {
      ...toApiDocument(certificate),
      student: String(user?.name ?? "Unknown student"),
      email: String(user?.email ?? ""),
      activityTitle: String(activity?.title ?? certificate.title),
    };
  }));
}

export async function reviewAdminCertificate(req: Request, res: Response) {
  const certificateId = String(req.params.id);
  const status = req.body.decision === "APPROVE" ? "ACTIVE" : "REJECTED";
  const reviewedAt = new Date();
  const reviewNote = String(req.body.reviewNote ?? "").trim();
  const certificates = await getCollection("Certificate");
  const result = await certificates.updateOne(
    { _id: certificateId, status: "PENDING" },
    { $set: { status, reviewedAt, reviewedBy: req.user!.id, reviewNote, ...(status === "ACTIVE" ? { issuedAt: reviewedAt } : {}) } }
  );
  if (!result.modifiedCount) {
    const exists = await certificates.findOne({ _id: certificateId }, { projection: { _id: 1 } });
    return res.status(exists ? 409 : 404).json({ error: exists ? "This certificate has already been reviewed." : "Certificate not found." });
  }

  const certificate = await certificates.findOne({ _id: certificateId });
  if (!certificate) return res.status(404).json({ error: "Certificate not found." });
  const approved = status === "ACTIVE";
  try {
    await (await getCollection("Notification")).insertOne({
      _id: randomUUID(),
      userId: certificate.userId,
      title: approved ? "Certificate approved" : "Certificate not approved",
      message: approved
        ? `Your certificate “${certificate.title}” has been approved and is ready to download.`
        : `Your certificate request for “${certificate.title}” was not approved.${reviewNote ? ` Note: ${reviewNote}` : ""}`,
      read: false,
      createdAt: reviewedAt,
    });
  } catch (error) {
    console.error("Certificate review saved, but the student notification could not be created.", error);
  }
  await recordAdminAction(req.user!.id, `CERTIFICATE_${req.body.decision}`, "CERTIFICATE", certificateId, `${certificate.title} was ${req.body.decision.toLowerCase()}.`);
  return res.json({ ...toApiDocument(certificate), reviewedAt });
}
