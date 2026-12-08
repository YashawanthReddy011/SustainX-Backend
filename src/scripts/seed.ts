import { closeMongoDB, connectToMongoDB, getCollection, getMongoClient } from "../config/db";
import { sdgs } from "../data/sdgs";
import { ensureAuthIndexes } from "../middleware/auth";
import { hashPassword } from "../utils/password";
import { DEFAULT_HOME_PAGE_CONTENT } from "../controllers/homePage.controller";
import { ADMIN_PERMISSIONS } from "../utils/adminPermissions";
import { activityRewardPoints, awardPointsInTransaction, ensureRewardIndexes, getRewardRules } from "../services/reward.service";
import type { Document } from "mongodb";

const demoStudentId = "demo-student";
const demoPeerStudentId = "demo-student-peer";
const demoAdminId = "demo-admin";
const demoCommunityId = "demo-community";
const demoUsers = [
  { _id: demoStudentId, name: "Demo Student", email: "student@sustainx.local", role: "STUDENT", studentProfile: { collegeName: "SustainX Demo Campus", department: "Environmental Studies", semester: 4, studentId: "DEMO-STU-001" } },
  { _id: demoPeerStudentId, name: "Demo Student Teammate", email: "student.peer@sustainx.local", role: "STUDENT", studentProfile: { collegeName: "SustainX Demo Campus", department: "Environmental Studies", semester: 3, studentId: "DEMO-STU-002" } },
  { _id: demoCommunityId, name: "Demo Community", email: "community@sustainx.local", role: "COMMUNITY" },
];
const demoAdmin = { _id: demoAdminId, name: "Demo Admin", email: "admin@sustainx.local", role: "ADMIN" };

interface DemoSeedDocument extends Document {
	_id: string;
}

const sdgDetails: Record<number, { actions: string[] }> = {
  1: { actions: ["Support local community initiatives", "Create skill development opportunities", "Promote financial awareness"] },
  4: { actions: ["Create peer-learning programs", "Develop educational resources", "Support digital literacy", "Mentor younger students"] },
  6: { actions: ["Organize water awareness campaigns", "Report water leakage", "Promote rainwater harvesting", "Reduce water wastage"] },
  11: { actions: ["Report local civic issues", "Support clean public spaces", "Promote sustainable mobility", "Participate in community planning"] },
  12: { actions: ["Run waste segregation campaigns", "Reduce single-use products", "Promote reuse and repair", "Track campus waste"] },
  13: { actions: ["Organize climate awareness programs", "Measure carbon-conscious actions", "Promote public transport", "Plant and protect trees"] },
  15: { actions: ["Plant native trees", "Create biodiversity records", "Protect local habitats", "Organize biodiversity awareness drives"] },
  17: { actions: ["Connect student organizations", "Collaborate with local communities", "Create cross-campus projects", "Share knowledge and resources"] },
};

async function upsertDemo(collectionName: string, document: Record<string, unknown>) {
  const collection = await getCollection<DemoSeedDocument>(collectionName);
  const id = String(document._id);
  const existing = await collection.findOne({ _id: id }, { projection: { isDemo: 1 } });
  if (existing && existing.isDemo !== true) {
    throw new Error(`Refusing to overwrite non-demo ${collectionName} record "${id}".`);
  }
  if (existing) return;
  const { _id: _ignored, ...fields } = document;
  const demoFields = { ...fields, isDemo: true };
  try {
    await collection.insertOne({ _id: id, ...demoFields });
  } catch (error) {
    if (!(typeof error === "object" && error !== null && "code" in error && error.code === 11000)) throw error;
    const racedDemo = await collection.findOne({ _id: id, isDemo: true }, { projection: { _id: 1 } });
    if (!racedDemo) throw error;
  }
}

async function main() {
  if (process.env.NODE_ENV === "production") {
    throw new Error("The demo seed script cannot run in production.");
  }

  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) throw new Error("DATABASE_URL must be set before seeding.");
  let databaseHost: string;
  try {
    databaseHost = new URL(databaseUrl).hostname.toLowerCase();
  } catch {
    throw new Error("DATABASE_URL must be a valid MongoDB URL.");
  }
  const isLocalDatabase = ["localhost", "127.0.0.1", "::1", "[::1]"].includes(databaseHost);
  if (!isLocalDatabase && process.env.ALLOW_REMOTE_DEMO_SEED !== "true") {
    throw new Error("Remote demo seeding requires ALLOW_REMOTE_DEMO_SEED=true in backend/.env.");
  }

  const demoPassword = process.env.DEMO_ACCOUNT_PASSWORD;
  if (!demoPassword || demoPassword.length < 12) {
    throw new Error("Set DEMO_ACCOUNT_PASSWORD (at least 12 characters) in backend/.env before seeding demo accounts.");
  }

  await connectToMongoDB();
  await ensureAuthIndexes();
  await ensureRewardIndexes();
  const users = await getCollection("User");
  const existingAdmin = await users.findOne({ role: "ADMIN", status: "ACTIVE" }, { projection: { _id: 1 } });
  const seedAdminId = existingAdmin ? String(existingAdmin._id) : demoAdminId;
  const seedUsers = existingAdmin ? demoUsers : [demoAdmin, ...demoUsers];
  for (const user of seedUsers) {
    const existingId = await users.findOne({ _id: user._id }, { projection: { isDemo: 1 } });
    if (existingId && existingId.isDemo !== true) throw new Error(`Refusing to overwrite non-demo User record "${user._id}".`);
    const existingEmail = await users.findOne({ email: { $regex: `^${user.email.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, $options: "i" } }, { projection: { _id: 1 } });
    if (existingEmail && String(existingEmail._id) !== user._id) throw new Error(`Demo account email is already in use for "${user._id}".`);
  }
  const collection = await getCollection("Sdg");
  const seededAt = new Date();
  const demoVerifiedActivityPoints = activityRewardPoints(5, await getRewardRules());

  for (const sdg of sdgs) {
    await collection.updateOne(
      { _id: sdg.id },
      {
        $setOnInsert: {
          name: sdg.title,
          shortName: sdg.code,
          description: sdg.description ?? sdg.shortDescription,
          longDescription: sdg.shortDescription,
          color: sdg.color ?? "#0f5132",
          actions: sdgDetails[sdg.id]?.actions ?? ["Learn about this goal", "Plan a local activity", "Share the results with your community"],
          number: sdg.id,
          isActive: true,
          category: sdg.category,
          targetCount: sdg.targetCount,
          status: "PUBLISHED",
          publishedAt: seededAt,
          createdAt: seededAt,
          updatedAt: seededAt,
        },
      },
      { upsert: true }
    );
  }

  const passwordHash = await hashPassword(demoPassword);
  for (const user of seedUsers) {
    const { _id, ...fields } = user;
    await upsertDemo("User", {
      _id,
      ...fields,
      ...(user.role === "ADMIN" ? { permissions: [...ADMIN_PERMISSIONS] } : {}),
      passwordHash,
      emailVerified: true,
      tokenVersion: 0,
      impactPoints: 0,
      status: "ACTIVE",
      createdAt: seededAt,
      updatedAt: seededAt,
    });
  }

  const demoChallenges = [
    { _id: "green-campus-30", title: "Healthy Campus Awareness", description: "DEMO CHALLENGE - Plan peer-led health and wellbeing awareness activities linked to SDG 3.", sdgId: 3, sdgNumbers: [3], points: 100, durationDays: 30, difficulty: "Easy" },
    { _id: "water-saver", title: "Every Drop Counts", description: "DEMO CHALLENGE - Learn to spot water waste and plan practical conservation steps.", sdgId: 6, sdgNumbers: [6], points: 100, durationDays: 21, difficulty: "Easy" },
    { _id: "plastic-free-week", title: "Clean and Hygienic Campus", description: "DEMO CHALLENGE - Build safe hygiene habits and keep shared campus spaces clean.", sdgId: 3, sdgNumbers: [3, 6], points: 100, durationDays: 14, difficulty: "Easy" },
    { _id: "biodiversity-hunt", title: "Waste-Smart Campus", description: "DEMO CHALLENGE - Practice waste sorting, reuse and responsible disposal.", sdgId: 12, sdgNumbers: [11, 12], points: 100, durationDays: 14, difficulty: "Medium" },
    { _id: "demo-tree-care", title: "Native Tree Care", description: "DEMO CHALLENGE - Learn how to plant and care for native trees and local habitats.", sdgId: 15, sdgNumbers: [13, 15], points: 100, durationDays: 30, difficulty: "Medium" },
  ];
  const challengeIds: string[] = [];
  for (const [index, challenge] of demoChallenges.entries()) {
    const startDate = new Date(seededAt.getTime() - 3 * 24 * 60 * 60 * 1000);
    const endDate = new Date(seededAt.getTime() + challenge.durationDays * 24 * 60 * 60 * 1000);
    const tasks = [
      { id: `${challenge._id}-learn`, title: "Learn and plan", description: "Review the challenge guidance and write a simple action plan." },
      { id: `${challenge._id}-act`, title: "Take one action", description: "Complete one safe, practical action and reflect on what you learned." },
    ];
    await upsertDemo("Challenge", {
      ...challenge,
      status: "ACTIVE",
      isPublished: true,
      joinedUserIds: [demoStudentId, ...(index === 0 ? [demoPeerStudentId] : [])],
      participants: index === 0 ? 2 : 1,
      tasks,
      createdAt: seededAt,
      updatedAt: seededAt,
      startDate,
      endDate,
    });
    challengeIds.push(challenge._id);
    await upsertDemo("ChallengeParticipation", {
      _id: `demo-participation-${challenge._id}`,
      challengeId: challenge._id,
      userId: demoStudentId,
      status: "JOINED",
      progress: index === 0 ? 25 : 0,
      joinedAt: seededAt,
      createdAt: seededAt,
      updatedAt: seededAt,
    });
    if (index === 0) {
      await upsertDemo("ChallengeParticipation", {
        _id: `demo-participation-${challenge._id}-${demoPeerStudentId}`,
        challengeId: challenge._id,
        userId: demoPeerStudentId,
        status: "JOINED",
        progress: 0,
        joinedAt: seededAt,
        createdAt: seededAt,
        updatedAt: seededAt,
      });
    }
  }

  const demoProjects = [
    { _id: "demo-health-awareness", title: "Healthy Campus Awareness", description: "DEMO PROJECT - A student-led health awareness project with peer learning and practical wellbeing resources.", problem: "Students need accessible, reliable information about everyday health and wellbeing.", objective: "Create a peer-led awareness series for students.", solution: "Host short learning sessions and share reviewed campus wellbeing resources.", expectedImpact: "More students can find and use trusted health information.", category: "Health", sdgNumbers: [3], skillsRequired: ["Communication", "Peer education"] },
    { _id: "climate-learning-lab", title: "Campus Hygiene Initiative", description: "DEMO PROJECT - A sample project for hygiene awareness and cleaner shared campus spaces.", problem: "Shared spaces need consistent hygiene practices and clear information.", objective: "Promote safe hygiene habits across campus.", solution: "Run awareness sessions and coordinate clean-space checklists.", expectedImpact: "Improved awareness of hygiene practices in shared spaces.", category: "Community", sdgNumbers: [3, 6], skillsRequired: ["Communication", "Organization"] },
    { _id: "zero-waste-campus", title: "Waste-Smart Campus", description: "DEMO PROJECT - A sample project for waste sorting, reuse and responsible disposal.", problem: "Mixed waste makes campus recycling and disposal less effective.", objective: "Make waste sorting easier to understand and follow.", solution: "Map waste stations and run a practical sorting awareness drive.", expectedImpact: "More informed waste handling across participating campus spaces.", category: "Environment", sdgNumbers: [11, 12], skillsRequired: ["Research", "Teamwork"] },
    { _id: "every-drop-counts", title: "Every Drop Counts", description: "DEMO PROJECT - A sample project for water conservation awareness and careful leak reporting.", problem: "Small leaks and avoidable water use can go unnoticed.", objective: "Help the campus identify water-saving opportunities.", solution: "Share conservation guidance and a safe process for reporting leaks.", expectedImpact: "Greater awareness of water conservation opportunities.", category: "Water Conservation", sdgNumbers: [6], skillsRequired: ["Observation", "Communication"] },
    { _id: "campus-tree-revival", title: "Native Tree Care", description: "DEMO PROJECT - A sample project focused on native trees, aftercare and local biodiversity.", problem: "Young trees and green spaces need ongoing care to thrive.", objective: "Promote informed planting and care of native trees.", solution: "Create a care plan and learning materials for campus green spaces.", expectedImpact: "Better awareness of native species and tree aftercare.", category: "Environment", sdgNumbers: [13, 15], skillsRequired: ["Ecology", "Planning"] },
    { _id: "smart-water-conservation-system", title: "Smart Water Conservation System", description: "DEMO PROJECT - A student proposal for monitoring campus water use, finding leaks and testing practical conservation steps. Admin approval is required before project work is available.", problem: "Campus water waste is difficult to spot without consistent observation and clear reporting.", objective: "Help students and facilities teams identify water-saving opportunities.", solution: "Combine careful observations, water-use readings and an action plan for conservation.", expectedImpact: "A clearer, reviewable process for finding and addressing campus water waste.", category: "Water Conservation", sdgNumbers: [6], skillsRequired: ["Observation", "Data analysis", "Teamwork"], status: "PENDING", approvalStatus: "PENDING_REVIEW", visibility: "PUBLIC", isPublished: false },
  ];
  const projectIds = demoProjects.map((project) => project._id);
  for (const project of demoProjects) {
    const startDate = new Date(seededAt.getTime() - 7 * 24 * 60 * 60 * 1000);
    const endDate = new Date(seededAt.getTime() + 60 * 24 * 60 * 60 * 1000);
    await upsertDemo("Project", {
      ...project,
      sdgId: project.sdgNumbers[0],
      ownerId: demoStudentId,
      ownerName: "Demo Student",
      memberIds: [demoStudentId],
      status: project.status ?? "PUBLISHED",
      approvalStatus: project.approvalStatus ?? "APPROVED",
      visibility: project.visibility ?? "PUBLIC",
      isPublished: project.isPublished ?? true,
      teamSize: 8,
      objectives: [project.objective],
      location: "Demo campus",
      startDate,
      endDate,
      progress: 10,
      participantCount: 1,
      createdAt: seededAt,
      updatedAt: seededAt,
    });
    await upsertDemo("ProjectMembership", {
      _id: `demo-membership-${project._id}-${demoStudentId}`,
      projectId: project._id,
      userId: demoStudentId,
      role: "OWNER",
      status: "APPROVED",
      joinedAt: seededAt,
      createdAt: seededAt,
      updatedAt: seededAt,
    });
  }
  await upsertDemo("ProjectMembership", {
    _id: `demo-membership-${demoProjects[0]._id}-${demoPeerStudentId}`,
    projectId: demoProjects[0]._id,
    userId: demoPeerStudentId,
    role: "MEMBER",
    status: "PENDING",
    requestedAt: seededAt,
    createdAt: seededAt,
    updatedAt: seededAt,
  });

  const projectMilestones = [
    { _id: "demo-milestone-smart-water-audit", projectId: "smart-water-conservation-system", title: "Map campus water use", description: "Record approved locations and review existing water-use information.", status: "PENDING", assignedTo: demoStudentId, dueDate: new Date(seededAt.getTime() + 14 * 86_400_000) },
    { _id: "demo-milestone-smart-water-action", projectId: "smart-water-conservation-system", title: "Review conservation options", description: "Prepare practical conservation steps for administrator review.", status: "PENDING", assignedTo: demoStudentId, dueDate: new Date(seededAt.getTime() + 30 * 86_400_000) },
    { _id: "demo-milestone-water-awareness", projectId: "every-drop-counts", title: "Share water-saving guidance", description: "Prepare clear water conservation information for the campus community.", status: "IN_PROGRESS", assignedTo: demoStudentId, dueDate: new Date(seededAt.getTime() + 14 * 86_400_000) },
  ];
  for (const milestone of projectMilestones) {
    await upsertDemo("ProjectMilestone", { ...milestone, createdBy: demoStudentId, createdAt: seededAt, updatedAt: seededAt });
  }

  await upsertDemo("ProjectMilestone", {
    _id: "demo-milestone-native-tree-care", projectId: "campus-tree-revival", title: "Record tree aftercare", description: "Complete a simulated follow-up observation for administrator review.", status: "COMPLETED", assignedTo: demoStudentId, completedAt: seededAt, createdBy: demoStudentId, createdAt: seededAt, updatedAt: seededAt,
  });
  const verifiedDemoActivityId = "demo-activity-verified-tree-care";
  await upsertDemo("Activity", {
    _id: verifiedDemoActivityId, title: "Native tree care follow-up", description: "DEMO VERIFIED - Simulated follow-up record reviewed by the demo workflow administrator.", location: "Demo green space", quantity: 5, points: demoVerifiedActivityPoints,
    userId: demoStudentId, sdgId: 15, projectId: "campus-tree-revival", category: "Project Evidence", status: "VERIFIED", reviewedBy: seedAdminId, reviewedAt: seededAt,
    reviewNote: "Simulated reviewed example; excluded from real-world impact totals.", reviewHistory: [{ status: "VERIFIED", note: "Simulated reviewed example.", reviewedBy: seedAdminId, createdAt: seededAt }], createdAt: seededAt,
  });
  await upsertDemo("ProjectEvidence", {
    _id: "demo-project-evidence-tree-care", projectId: "campus-tree-revival", milestoneId: "demo-milestone-native-tree-care", submittedBy: demoStudentId,
    description: "DEMO VERIFIED - Simulated tree-care follow-up evidence reviewed by an administrator.", files: [], sdgNumbers: [15], status: "APPROVED", activityId: verifiedDemoActivityId,
    reviewedBy: seedAdminId, reviewedAt: seededAt, reviewComment: "Simulated reviewed example.", createdAt: seededAt, updatedAt: seededAt,
  });
  const verifiedDemoActivity = await (await getCollection("Activity")).findOne({ _id: verifiedDemoActivityId, isDemo: true, status: "VERIFIED" });
  if (verifiedDemoActivity) {
    const session = (await getMongoClient()).startSession();
    try {
      await session.withTransaction(async () => {
        const current = await (await getCollection("Activity")).findOne({ _id: verifiedDemoActivityId, isDemo: true, status: "VERIFIED" }, { session });
        if (!current) return;
        await awardPointsInTransaction({
          userId: demoStudentId, points: Number(current.points ?? demoVerifiedActivityPoints),
          reason: "Verified activity: Native tree care follow-up", sourceType: "ACTIVITY_VERIFIED",
          sourceId: verifiedDemoActivityId, session, isDemo: true,
        });
      });
    } finally {
      await session.endSession();
    }
  }

  const evidenceActivityId = "demo-activity-water-evidence";
  await upsertDemo("Activity", {
    _id: evidenceActivityId, title: "Water conservation planning", description: "DEMO SUBMISSION - Review a campus water-saving opportunity and record a practical next step.", location: "Demo campus", quantity: 1, points: 0,
    userId: demoStudentId, sdgId: 6, projectId: "every-drop-counts", category: "Project Evidence", status: "PENDING", createdAt: seededAt, reviewedAt: null, reviewNote: null,
  });
  await upsertDemo("ProjectEvidence", {
    _id: "demo-project-evidence-water", projectId: "every-drop-counts", milestoneId: "demo-milestone-water-awareness", submittedBy: demoStudentId,
    description: "DEMO SUBMISSION - Sample pending evidence for review. Replace this with evidence uploaded through the student workspace before using it as a real demonstration.",
    files: [], sdgNumbers: [6], status: "PENDING", activityId: evidenceActivityId, createdAt: seededAt, updatedAt: seededAt,
  });

  await upsertDemo("ChallengeTaskProgress", {
    _id: `demo-task-progress-${demoChallenges[1]._id}-${demoStudentId}-${demoChallenges[1]._id}-learn`,
    challengeId: demoChallenges[1]._id, userId: demoStudentId, taskId: `${demoChallenges[1]._id}-learn`, completed: true, status: "SELF_REPORTED",
    description: "DEMO PROGRESS - Reviewed the challenge guidance and prepared an action plan.", evidenceUrls: [], completedAt: seededAt, updatedAt: seededAt,
  });
  await upsertDemo("Activity", {
    _id: "demo-challenge-submission-water", title: "Every Drop Counts action plan", description: "DEMO SUBMISSION - Sample water conservation action awaiting administrator review.", location: "Demo campus", evidenceUrl: "", quantity: 1, points: 0,
    userId: demoStudentId, sdgId: 6, challengeId: demoChallenges[1]._id, status: "PENDING", completedTaskIds: [`${demoChallenges[1]._id}-learn`], measurableResult: "Prepared one water-saving action plan for review.", completionDate: seededAt, createdAt: seededAt, reviewedAt: null, reviewNote: null,
  });

  const demoReports = [
    { _id: "report-open-drainage", title: "DEMO - Community health awareness", description: "DEMO SAMPLE - A community learning session is proposed to share trusted health and wellbeing resources.", category: "Community Safety and Accessibility", location: "Demo community centre", sdgNumbers: [3], status: "PENDING_REVIEW" },
    { _id: "report-plastic-park", title: "DEMO - Shared-space hygiene", description: "DEMO SAMPLE - This example report requests clearer hygiene guidance for a shared public space.", category: "Public Cleanliness", location: "Demo public space", sdgNumbers: [3, 6], status: "PENDING_REVIEW" },
    { _id: "report-street-light", title: "DEMO - Waste sorting information", description: "DEMO SAMPLE - This example suggests clearer waste-sorting information near campus bins.", category: "Waste Management", location: "Demo campus", sdgNumbers: [11, 12], status: "PENDING_REVIEW" },
    { _id: "demo-report-water-use", title: "DEMO - Water conservation awareness", description: "DEMO SAMPLE - This example proposes water-saving guidance and a safe way to report visible leaks.", category: "Water Problems", location: "Demo campus", sdgNumbers: [6], status: "PENDING_REVIEW" },
    { _id: "demo-report-tree-care", title: "DEMO - Native tree aftercare", description: "DEMO SAMPLE - This example asks for educational information about caring for native trees.", category: "Tree and Green Cover", location: "Demo green space", sdgNumbers: [13, 15], status: "PENDING_REVIEW" },
    { _id: "demo-report-approved-water", title: "DEMO - Water conservation information", description: "DEMO SAMPLE - An approved public example sharing practical water conservation guidance for campus visitors.", category: "Water Problems", location: "Demo campus", publicLocation: "Demo campus area", sdgNumbers: [6], status: "APPROVED", createdBy: demoCommunityId },
  ];
  for (const report of demoReports) {
    await upsertDemo("CommunityReport", {
      ...report,
      priority: "LOW",
      createdBy: report.createdBy ?? (report._id === "report-open-drainage" ? demoStudentId : demoCommunityId),
      publicLocation: report.publicLocation ?? "",
      createdAt: seededAt,
      updatedAt: seededAt,
      statusHistory: [],
      upvotes: [],
    });
  }

  const activityTopics = [
    { id: "demo-activity-health", title: "Health Awareness Circle", description: "DEMO ACTIVITY - A peer-led session for sharing trusted health and wellbeing resources.", sdgs: [3], projectId: demoProjects[0]._id, challengeId: demoChallenges[0]._id, days: 7 },
    { id: "demo-activity-hygiene", title: "Healthy Shared Spaces", description: "DEMO ACTIVITY - A practical campus session about hygiene habits and caring for shared spaces.", sdgs: [3, 6], projectId: demoProjects[1]._id, challengeId: demoChallenges[2]._id, days: 10 },
    { id: "demo-activity-waste", title: "Waste-Smart Campus Walk", description: "DEMO ACTIVITY - Learn how to sort common materials and reduce avoidable waste.", sdgs: [11, 12], projectId: demoProjects[2]._id, challengeId: demoChallenges[3]._id, days: 14 },
    { id: "demo-activity-water", title: "Every Drop Counts Workshop", description: "DEMO ACTIVITY - Discuss practical water conservation and responsible leak reporting.", sdgs: [6], projectId: demoProjects[3]._id, challengeId: demoChallenges[1]._id, days: 18 },
    { id: "demo-activity-trees", title: "Native Tree Care Day", description: "DEMO ACTIVITY - Learn about native trees, planting plans and long-term aftercare.", sdgs: [13, 15], projectId: demoProjects[4]._id, challengeId: demoChallenges[4]._id, days: 21 },
  ];
  for (const [index, topic] of activityTopics.entries()) {
    const eventDate = new Date(seededAt.getTime() + topic.days * 24 * 60 * 60 * 1000);
    const registrationDeadline = new Date(eventDate.getTime() - 24 * 60 * 60 * 1000);
    await upsertDemo("CommunityActivity", {
      _id: topic.id,
      title: topic.title,
      description: topic.description,
      sdgNumbers: topic.sdgs,
      relatedProjectIds: [topic.projectId],
      relatedChallengeIds: [topic.challengeId],
      location: "Demo campus",
      eventDate,
      registrationDeadline,
      maxParticipants: 30,
      registeredCount: 1,
      requiredMaterials: ["Notebook", "Reusable water bottle"],
      safetyInstructions: ["Follow the organizer's instructions.", "Do not enter restricted areas or handle unsafe materials."],
      coverImageUrl: "",
      organizerName: "Demo Community Team",
      rewardPoints: 0,
      status: "PUBLISHED",
      createdBy: demoCommunityId,
      createdAt: seededAt,
      updatedAt: seededAt,
    });
    await upsertDemo("ActivityRegistration", {
      _id: `demo-registration-${topic.id}-${demoStudentId}`,
      activityId: topic.id,
      studentId: demoStudentId,
      status: "REGISTERED",
      registeredAt: seededAt,
      createdAt: seededAt,
      updatedAt: seededAt,
      isDemo: true,
    });
  }

  const environmentalStationId = "demo-monitoring-station-air";
  await upsertDemo("MonitoringStation", {
    _id: environmentalStationId, stationId: "DEMO-AIR-01", name: "Demo Campus Air Station", monitoringType: "AIR",
    location: { area: "Demo campus", city: "Demo City", state: "Demo State", country: "Demo Country", coordinates: { type: "Point", coordinates: [77.5946, 12.9716] } },
    dataSourceId: null, dataSourceName: "Simulated demonstration reading", sourceType: "MANUAL", status: "ACTIVE", publicListing: true,
    installedAt: seededAt, staleAfterMinutes: 60, lastReadingAt: seededAt, lastValidReadingAt: seededAt, createdBy: seedAdminId, createdAt: seededAt, updatedAt: seededAt,
  });
  await upsertDemo("EnvironmentalReading", {
    _id: "demo-reading-campus-aqi", stationId: environmentalStationId, stationName: "Demo Campus Air Station", monitoringType: "AIR", measurementType: "AQI", value: 137, unit: "index",
    observedAt: seededAt, receivedAt: seededAt, sourceType: "MANUAL", sourceId: environmentalStationId, sourceName: "Simulated demonstration reading", eventId: "demo-aqi-reading-001",
    qualityStatus: "VALID", qualityNote: "Simulated demo reading; not a live sensor observation.", method: "Illustrative sample value", createdBy: seedAdminId, createdAt: seededAt,
  });
  await upsertDemo("EnvironmentalThreshold", {
    _id: "demo-threshold-aqi", stationId: environmentalStationId, measurementType: "AQI", comparison: "GT", value: 100, severity: "MEDIUM", active: true,
    cooldownMinutes: 30, hysteresisPercent: 5, createdBy: seedAdminId, createdAt: seededAt, updatedAt: seededAt,
  });
  await upsertDemo("EnvironmentalAlert", {
    _id: "demo-alert-aqi", openKey: `${environmentalStationId}:AQI`, stationId: environmentalStationId, stationName: "Demo Campus Air Station", monitoringType: "AIR", measurementType: "AQI", observedValue: 137,
    unit: "index", thresholdValue: 100, thresholdMaxValue: null, comparison: "GT", severity: "MEDIUM", status: "ACTIVE", isPublic: true,
    publicLocation: "Demo campus area", triggeredAt: seededAt, lastTriggeredAt: seededAt, createdAt: seededAt, updatedAt: seededAt,
  });
  await upsertDemo("EnvironmentalObservation", {
    _id: "demo-observation-water", title: "Demo campus water observation", description: "DEMO OBSERVATION - A student reported a water-use observation for administrator review.",
    observationType: "WATER", location: { area: "Demo campus", city: "Demo City" }, publicLocation: "", sdgNumbers: [6], evidenceUrls: [], submittedBy: demoStudentId,
    status: "PENDING_REVIEW", isPublic: false, relatedProjectId: "smart-water-conservation-system", relatedChallengeId: null, communityReportId: null,
    observedAt: seededAt, createdAt: seededAt, updatedAt: seededAt,
  });
  await upsertDemo("EnvironmentalObservation", {
    _id: "demo-observation-green-cover", title: "Demo native green-cover observation", description: "DEMO OBSERVATION - An illustrative community observation shared for public UI review.",
    observationType: "GREEN_COVER", location: { area: "Demo green space", city: "Demo City" }, publicLocation: "Demo green space", sdgNumbers: [15], evidenceUrls: [], submittedBy: demoPeerStudentId,
    status: "VERIFIED", isPublic: true, publicSummary: "Simulated example of a native green-cover observation.", reviewComment: "Sample record for demonstration only.", reviewedBy: seedAdminId, reviewedAt: seededAt,
    relatedProjectId: null, relatedChallengeId: null, communityReportId: null, observedAt: seededAt, createdAt: seededAt, updatedAt: seededAt,
  });

  const demoNotifications = [
    { _id: "demo-notification-student-project", userId: demoStudentId, title: "Project proposal submitted", message: "Smart Water Conservation System is awaiting administrator review." },
    { _id: "demo-notification-student-challenge", userId: demoStudentId, title: "Challenge submission awaiting review", message: "Your Every Drop Counts sample submission is pending administrator review." },
    { _id: "demo-notification-admin-project", userId: seedAdminId, title: "Demo project proposal awaiting review", message: "Smart Water Conservation System is a simulated project proposal for the shared-data workflow." },
  ];
  for (const notification of demoNotifications) await upsertDemo("Notification", { ...notification, read: false, createdAt: seededAt });

  const ecoGuardHighlights = [
    { title: "Native tree care", description: "Demo learning track: understand native species, planting conditions and long-term aftercare.", href: "/ecoguard" },
    { title: "Water conservation", description: "Demo learning track: explore careful water use and responsible reporting.", href: "/ecoguard" },
    { title: "Waste reduction", description: "Demo learning track: practice sorting, reuse and waste prevention.", href: "/ecoguard" },
    { title: "Campus biodiversity", description: "Demo learning track: learn how to observe and protect local biodiversity.", href: "/ecoguard" },
    { title: "Climate action", description: "Demo learning track: connect daily choices with climate awareness.", href: "/ecoguard" },
  ];
  const communityHighlights = activityTopics.map((topic) => ({
    title: topic.title,
    description: topic.description,
    href: "/community/activities",
  }));
  const chatGroups = [
    { _id: "demo-chat-announcements", title: "Demo - SustainX Announcements", description: "Official demo group for platform announcements.", category: "Announcements" },
    { _id: "demo-chat-health", title: "Demo - Health Awareness Group", description: "A sample group for health and wellbeing learning.", category: "Health" },
    { _id: "demo-chat-hygiene", title: "Demo - Campus Hygiene Group", description: "A sample group for hygiene awareness and shared-space care.", category: "Community" },
    { _id: "demo-chat-sustainability", title: "Demo - Campus Sustainability Group", description: "A sample group for water, waste and climate learning.", category: "Environment" },
    { _id: "demo-chat-volunteers", title: "Demo - Community Volunteers", description: "A sample group for coordinating demo community activities.", category: "Volunteering" },
  ];
  const chatMembers = [seedAdminId, demoStudentId, demoPeerStudentId, demoCommunityId];
  for (const [groupIndex, group] of chatGroups.entries()) {
    await upsertDemo("Conversation", {
      ...group,
      type: "GROUP",
      groupType: "OFFICIAL",
      status: "ACTIVE",
      visibility: "PUBLIC",
      joinPermission: "ADMIN_APPROVAL",
      messagePermission: "ALL_MEMBERS",
      createdBy: seedAdminId,
      groupAdminIds: [seedAdminId],
      memberIds: chatMembers,
      createdAt: seededAt,
      updatedAt: seededAt,
    });
    for (const userId of chatMembers) {
      await upsertDemo("ConversationMember", {
        _id: `${group._id}:${userId}`,
        conversationId: group._id,
        userId,
        joinedAt: seededAt,
        lastReadAt: userId === demoStudentId ? null : seededAt,
        muted: false,
      });
    }
    for (let messageIndex = 0; messageIndex < 3; messageIndex += 1) {
      const userId = chatMembers[(groupIndex + messageIndex) % chatMembers.length];
      await upsertDemo("Message", {
        _id: `demo-message-${group._id}-${messageIndex + 1}`,
        conversationId: group._id,
        userId,
        content: `DEMO MESSAGE - ${groupIndex + 1}.${messageIndex + 1}: Welcome to this sample group. Share learning and coordinate respectfully.`,
        moderationStatus: "VISIBLE",
        createdAt: new Date(seededAt.getTime() - (3 - messageIndex) * 60 * 60 * 1000),
      });
    }
  }

  const homePageContent = {
    ...DEFAULT_HOME_PAGE_CONTENT,
    hero: {
      title: "Learn together. Make a difference.",
      subtitle: "Explore five linked demo journeys across health, hygiene, waste, water and native tree care. All sample records are labeled and verified-impact totals remain real.",
      backgroundImageUrl: "",
    },
    featuredSdgNumbers: [3, 6, 11, 12, 15],
    featuredProjectIds: projectIds,
    featuredChallengeIds: challengeIds,
    communityHighlights,
    ecoGuardHighlights,
    announcements: [
      { title: "Demo announcement - Explore SustainX", body: "These examples demonstrate how learning can connect to community activities. They are illustrative records, not verified impact.", published: true },
      { title: "Demo announcement - Student participation", body: "Use the Demo Student account to explore linked projects, challenges, activities and official sample chat groups.", published: true },
      { title: "Demo announcement - Evidence review", body: "Verified actions and points remain unchanged until genuine evidence is reviewed by an administrator.", published: true },
    ],
    impactStatistics: DEFAULT_HOME_PAGE_CONTENT.impactStatistics.map((item) => ({ ...item })),
    sections: DEFAULT_HOME_PAGE_CONTENT.sections.map((item) => ({ ...item })),
    seo: {
      title: "SustainX - Demo journeys for people and planet",
      description: "Explore sample SustainX learning, community and EcoGuard journeys. Verified impact totals only include reviewed records.",
      socialImageUrl: "",
    },
  };
  await (await getCollection("SiteSetting")).updateOne(
    { _id: "home-page-content" },
    {
      $setOnInsert: {
        draft: homePageContent,
        published: homePageContent,
        draftUpdatedAt: seededAt,
        publishedAt: seededAt,
      publishedBy: seedAdminId,
        updatedBy: seedAdminId,
        isDemo: true,
      },
    },
    { upsert: true }
  );

  console.log(`Seeded ${sdgs.length} SDGs, ${seedUsers.length} demo accounts, ${demoChallenges.length} challenges, ${demoProjects.length} projects, ${demoReports.length} community reports, ${activityTopics.length} community activities, ${ecoGuardHighlights.length} EcoGuard highlights and ${chatGroups.length} official demo chat groups.`);
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(closeMongoDB);
