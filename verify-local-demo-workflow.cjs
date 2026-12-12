const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
require("dotenv").config({ path: path.join(__dirname, ".env.local-demo") });
require("dotenv").config({ path: path.join(__dirname, ".env") });
const { MongoClient } = require("mongodb");

const baseUrl = `http://127.0.0.1:${process.env.PORT || "5055"}`;
const seededProjectId = "smart-water-conservation-system";
let projectId = seededProjectId;
const demoPassword = process.env.DEMO_ACCOUNT_PASSWORD;
let serverProcess;
let mongoProcess;
let mongo;
const sessionByCookie = new Map();

async function ensureLocalMongo() {
	const uri = "mongodb://127.0.0.1:27017/?replicaSet=sustainxDemoRs";
	const probe = new MongoClient(uri, { serverSelectionTimeoutMS: 700 });
	try {
		await probe.connect();
		const hello = await probe.db("admin").command({ hello: 1 });
		check(hello.setName === "sustainxDemoRs" && hello.isWritablePrimary === true, "A different or non-writable database is listening on localhost:27017.");
		return;
	} catch (error) {
		if (error.message.includes("different or non-writable")) throw error;
	} finally {
		await probe.close().catch(() => undefined);
	}

	const tempRoot = process.env.TEMP || process.env.TMP;
	check(Boolean(tempRoot), "Windows temporary directory is unavailable.");
	const binary = path.join(tempRoot, "sustainx-mongodb-9.0.8-local", "bin", "mongod.exe");
	const dbPath = path.join(tempRoot, "sustainx-mongodb-rs0-localdata");
	const logPath = path.join(tempRoot, "sustainx-local-demo-mongod.log");
	check(require("node:fs").existsSync(binary), "Verified local mongod binary is missing.");
	check(require("node:fs").existsSync(dbPath), "Local MongoDB data directory is missing.");
	const logFd = fs.openSync(logPath, "a");
	mongoProcess = spawn(binary, [
		"--dbpath", dbPath,
		"--bind_ip", "127.0.0.1",
		"--port", "27017",
		"--replSet", "sustainxDemoRs",
		"--setParameter", "diagnosticDataCollectionEnabled=false",
	], { stdio: ["ignore", logFd, logFd], windowsHide: true });
	fs.closeSync(logFd);
	const deadline = Date.now() + 180000;
	while (Date.now() < deadline) {
		if (mongoProcess.exitCode !== null) throw new Error(`Local mongod exited with code ${mongoProcess.exitCode}.`);
		const client = new MongoClient(uri, { serverSelectionTimeoutMS: 800 });
		try {
			await client.connect();
			const hello = await client.db("admin").command({ hello: 1 });
			if (hello.setName === "sustainxDemoRs" && hello.isWritablePrimary === true) return;
		} catch {
			await new Promise((resolve) => setTimeout(resolve, 250));
		} finally {
			await client.close().catch(() => undefined);
		}
	}
	const logTail = fs.readFileSync(logPath, "utf8").slice(-4000);
	throw new Error(`Local MongoDB replica set did not become primary within 180 seconds. MongoDB log tail:\n${logTail}`);
}

function check(condition, message) {
	assert.ok(condition, message);
}

function validateLocalConfig() {
	check(Boolean(process.env.DATABASE_URL), "Local DATABASE_URL is missing.");
	const parsed = new URL(process.env.DATABASE_URL);
	check(["localhost", "127.0.0.1", "::1"].includes(parsed.hostname), "Refusing a non-local database host.");
	check(process.env.NODE_ENV !== "production", "Refusing production mode.");
	check(process.env.ALLOW_REMOTE_DEMO_SEED === "false", "Remote seed opt-in must remain disabled.");
	check(parsed.searchParams.get("replicaSet") === "sustainxDemoRs", "Expected local replica-set name is missing.");
	check(typeof demoPassword === "string" && demoPassword.length >= 12, "Local demo password is missing.");
	check(Boolean(process.env.ADMIN_ACCESS_KEY), "Configured Admin portal access key was not loaded.");
}

function selectFreshLocalTestDatabase() {
	const uri = new URL(process.env.DATABASE_URL);
	const baseName = process.env.MONGODB_DATABASE || uri.pathname.replace(/^\/+/, "").split("/")[0] || "sustainx_demo_local";
	const testName = `${baseName}_verify_${Date.now()}`;
	process.env.MONGODB_DATABASE = testName;
	uri.pathname = `/${testName}`;
	process.env.DATABASE_URL = uri.toString();
}

function recordId(record) {
	return String(record?.id ?? record?._id ?? "");
}

function records(value) {
	if (Array.isArray(value)) return value;
	if (Array.isArray(value?.items)) return value.items;
	if (Array.isArray(value?.results)) return value.results;
	return [];
}

async function request(route, { method = "GET", cookie, body, expected = 200, tabSessionId } = {}) {
	const requestTabSessionId = tabSessionId ?? sessionByCookie.get(cookie);
	const response = await fetch(`${baseUrl}${route}`, {
		method,
		headers: {
			accept: "application/json",
			origin: process.env.CLIENT_URL || "http://localhost:3000",
			...(requestTabSessionId ? { "x-tab-session": requestTabSessionId } : {}),
			...(body ? { "content-type": "application/json" } : {}),
			...(cookie ? { cookie } : {}),
		},
		...(body ? { body: JSON.stringify(body) } : {}),
		signal: AbortSignal.timeout(15000),
	});
	let payload;
	try { payload = await response.json(); } catch { payload = null; }
	if (response.status !== expected) {
		throw new Error(`${method} ${route}: expected HTTP ${expected}, got ${response.status}: ${JSON.stringify(payload)}`);
	}
	const data = payload && payload.success === true && Object.hasOwn(payload, "data") ? payload.data : payload;
	return { status: response.status, data, payload, headers: response.headers };
}

async function login(email, portal) {
	const tabSessionId = randomUUID();
	const body = { email, password: demoPassword, portal };
	if (portal === "ADMIN") body.accessKey = process.env.ADMIN_ACCESS_KEY;
	const result = await request("/api/auth/login", { method: "POST", body, tabSessionId });
	const setCookies = result.headers.getSetCookie?.() ?? [result.headers.get("set-cookie") ?? ""];
	const cookie = setCookies.map((item) => item.split(";")[0]).filter(Boolean).join("; ");
	check(Boolean(cookie), `${portal} login did not set the session cookie`);
	check(result.data?.user?.isDemo === true, `${portal} login was not a demo account`);
	sessionByCookie.set(cookie, tabSessionId);
	return { cookie, tabSessionId, user: result.data.user };
}

async function createStudentProposalFromDemoSeed(db, student) {
	const seeded = await db.collection("Project").findOne({ _id: seededProjectId, isDemo: true, ownerId: student.user.id, status: "PENDING" });
	check(Boolean(seeded), "The seeded pending Smart Water proposal is missing before the Student API creation step.");
	for (const collectionName of ["ProjectMembership", "ProjectMilestone", "ProjectEvidence", "Activity"]) {
		const linked = await db.collection(collectionName).find({ projectId: seededProjectId }).toArray();
		check(linked.every((row) => row.isDemo === true), `Refusing to replace a non-demo ${collectionName} record.`);
		if (linked.length) await db.collection(collectionName).deleteMany({ projectId: seededProjectId, isDemo: true });
	}
	const observations = await db.collection("EnvironmentalObservation").find({ relatedProjectId: seededProjectId }).toArray();
	check(observations.every((row) => row.isDemo === true), "Refusing to replace a non-demo project observation.");
	if (observations.length) await db.collection("EnvironmentalObservation").deleteMany({ relatedProjectId: seededProjectId, isDemo: true });
	const removed = await db.collection("Project").deleteOne({ _id: seededProjectId, isDemo: true, ownerId: student.user.id, status: "PENDING" });
	check(removed.deletedCount === 1, "Could not prepare the isolated local test database for API project creation.");

	const created = await request("/api/projects", {
		method: "POST", cookie: student.cookie, expected: 201,
		body: {
			title: "Smart Water Conservation System",
			description: "DEMO PROJECT - A student proposal for monitoring campus water use, finding leaks and testing practical conservation steps.",
			problem: "Campus water waste is difficult to spot without consistent observation and clear reporting.",
			objective: "Help students and facilities teams identify water-saving opportunities.",
			solution: "Combine careful observations, water-use readings and an action plan for conservation.",
			teamSize: 4,
			skillsRequired: ["Observation", "Data analysis", "Teamwork"],
			expectedImpact: "A clearer, reviewable process for finding and addressing campus water waste.",
			category: "Water Conservation",
			sdgNumbers: [6],
			location: "Demo campus",
			startDate: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
			endDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
			visibility: "PUBLIC",
		},
	});
	projectId = recordId(created.data);
	check(Boolean(projectId) && projectId !== seededProjectId, "Student project creation did not return a new project ID.");
	check(created.data.ownerId === student.user.id && created.data.isDemo === true && created.data.status === "PENDING" && created.data.approvalStatus === "PENDING_REVIEW", "Student API-created proposal has incorrect owner, marker, or pending status.");
	const membership = await db.collection("ProjectMembership").findOne({ projectId, userId: student.user.id, role: "OWNER", status: "APPROVED", isDemo: true });
	check(Boolean(membership), "Student project creation did not create the linked demo owner membership.");
	check(await db.collection("Project").countDocuments({ title: "Smart Water Conservation System" }) === 1, "The local workflow database contains duplicate Smart Water projects.");
	console.log(`PASS Student proposal creation: POST /api/projects created the single Smart Water record ${projectId} with a linked owner membership.`);
}

async function collectionCounts(db) {
	const names = (await db.listCollections({}, { nameOnly: true }).toArray()).map((item) => item.name).sort();
	const result = {};
	for (const name of names) result[name] = await db.collection(name).countDocuments();
	return result;
}

function runSeedProcess() {
	return spawnSync(process.execPath, [
		"--require", path.join(__dirname, "scripts", "tsx-userinfo-shim.cjs"),
		path.join(__dirname, "node_modules", "tsx", "dist", "cli.mjs"),
		"src/scripts/seed.ts",
	], { cwd: __dirname, env: process.env, encoding: "utf8", maxBuffer: 4 * 1024 * 1024 });
}

async function seedEmptyLocalDatabase() {
	const client = new MongoClient(process.env.DATABASE_URL, { serverSelectionTimeoutMS: 5000 });
	try {
		await client.connect();
		const db = client.db(process.env.MONGODB_DATABASE);
		const existing = await db.listCollections({}, { nameOnly: true }).toArray();
		if (existing.length) throw new Error(`Refusing to seed non-empty local E2E database ${process.env.MONGODB_DATABASE}.`);
		const result = runSeedProcess();
		if (result.status !== 0) throw new Error(`Initial local seed failed: ${(result.stderr || result.stdout || "unknown error").trim()}`);
		console.log(`PASS initial seed: ${process.env.MONGODB_DATABASE} was empty and received the shared demo dataset.`);
	} finally {
		await client.close();
	}
}

function assertSameCounts(before, after) {
	const names = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
	const changes = names.filter((name) => before[name] !== after[name]).map((name) => ({ collection: name, before: before[name] ?? 0, after: after[name] ?? 0 }));
	assert.deepEqual(changes, [], `Second seed changed collection counts: ${JSON.stringify(changes)}`);
}

async function startApi() {
	serverProcess = spawn(process.execPath, [path.join(__dirname, "dist", "server.js")], {
		cwd: __dirname,
		env: process.env,
		stdio: "inherit",
		windowsHide: true,
	});
	const deadline = Date.now() + 20000;
	while (Date.now() < deadline) {
		if (serverProcess.exitCode !== null) throw new Error(`Backend server exited before startup (code ${serverProcess.exitCode}).`);
		try {
			const health = await request("/api/health");
			check(health.data?.database === "ready", "Backend health check did not confirm database readiness.");
			return;
		} catch {
			await new Promise((resolve) => setTimeout(resolve, 300));
		}
	}
	throw new Error("Backend API did not become healthy within 20 seconds.");
}

async function main() {
	const uri = process.env.DATABASE_URL;
	check(Boolean(uri), "Local DATABASE_URL is missing.");
	const parsed = new URL(uri);
	check(["localhost", "127.0.0.1", "::1"].includes(parsed.hostname), "Refusing a non-local database host.");
	check(process.env.NODE_ENV !== "production", "Refusing production mode.");
	check(process.env.ALLOW_REMOTE_DEMO_SEED === "false", "Remote seed opt-in must remain disabled.");
	check(parsed.searchParams.get("replicaSet") === "sustainxDemoRs", "Expected local replica-set name is missing.");
	check(typeof demoPassword === "string" && demoPassword.length >= 12, "Local demo password is missing.");
	check(Boolean(process.env.ADMIN_ACCESS_KEY), "Configured Admin portal access key was not loaded.");

	mongo = new MongoClient(uri, { serverSelectionTimeoutMS: 6000 });
	await mongo.connect();
	const db = mongo.db(process.env.MONGODB_DATABASE);
	const hello = await mongo.db("admin").command({ hello: 1 });
	check(hello.setName === "sustainxDemoRs" && hello.isWritablePrimary === true, "Local replica set is not writable.");
	console.log("PASS local MongoDB replica set: sustainxDemoRs primary on 127.0.0.1; remote seed opt-in is false.");

	const smartWater = await db.collection("Project").findOne({ _id: projectId, isDemo: true });
	check(Boolean(smartWater), "Seeded Smart Water project record is missing.");
	check(smartWater.ownerId === "demo-student", "Smart Water owner does not reference the Demo Student record.");
	check(smartWater.status === "PENDING" && smartWater.approvalStatus === "PENDING_REVIEW" && smartWater.isPublished === false, "Smart Water proposal is not pending and private to public visitors.");
	const demoUsers = await db.collection("User").find({ isDemo: true }, { projection: { _id: 1, role: 1 } }).toArray();
	check(demoUsers.length === 4, `Expected four demo accounts, found ${demoUsers.length}.`);
	const userIds = new Set(demoUsers.map((user) => String(user._id)));
	const projectIds = new Set((await db.collection("Project").find({}, { projection: { _id: 1 } }).toArray()).map((item) => String(item._id)));
	const challengeIds = new Set((await db.collection("Challenge").find({}, { projection: { _id: 1 } }).toArray()).map((item) => String(item._id)));
	const activities = new Map((await db.collection("Activity").find({}, { projection: { _id: 1 } }).toArray()).map((item) => [String(item._id), item]));
	const memberships = await db.collection("ProjectMembership").find({ isDemo: true }).toArray();
	for (const row of memberships) {
		check(projectIds.has(String(row.projectId)), `Project membership ${row._id} has no project.`);
		check(userIds.has(String(row.userId)), `Project membership ${row._id} has no user.`);
	}
	const milestones = await db.collection("ProjectMilestone").find({ isDemo: true }).toArray();
	for (const row of milestones) {
		check(projectIds.has(String(row.projectId)), `Project milestone ${row._id} has no project.`);
		if (row.assignedTo) check(userIds.has(String(row.assignedTo)), `Project milestone ${row._id} has no assigned user.`);
	}
	const evidenceRows = await db.collection("ProjectEvidence").find({ isDemo: true }).toArray();
	for (const row of evidenceRows) {
		check(projectIds.has(String(row.projectId)), `Project evidence ${row._id} has no project.`);
		check(userIds.has(String(row.submittedBy)), `Project evidence ${row._id} has no submitter.`);
		if (row.milestoneId) check(milestones.some((milestone) => String(milestone._id) === String(row.milestoneId)), `Project evidence ${row._id} has no milestone.`);
		if (row.activityId) check(activities.has(String(row.activityId)), `Project evidence ${row._id} has no linked activity.`);
	}
	const participationRows = await db.collection("ChallengeParticipation").find({ isDemo: true }).toArray();
	for (const row of participationRows) {
		check(challengeIds.has(String(row.challengeId)), `Challenge participation ${row._id} has no challenge.`);
		check(userIds.has(String(row.userId)), `Challenge participation ${row._id} has no student.`);
	}
	for (const row of await db.collection("Activity").find({ isDemo: true }).toArray()) {
		check(userIds.has(String(row.userId)), `Demo activity ${row._id} has no user.`);
		if (row.projectId) check(projectIds.has(String(row.projectId)), `Demo activity ${row._id} has no project.`);
		if (row.challengeId) check(challengeIds.has(String(row.challengeId)), `Demo activity ${row._id} has no challenge.`);
	}
	for (const row of await db.collection("CommunityReport").find({ isDemo: true }).toArray()) {
		check(userIds.has(String(row.createdBy)), `Community report ${row._id} has no creator.`);
	}
	for (const row of await db.collection("CommunityActivity").find({ isDemo: true }).toArray()) {
		check(userIds.has(String(row.createdBy)), `Community activity ${row._id} has no organizer.`);
		for (const id of row.relatedProjectIds ?? []) check(projectIds.has(String(id)), `Community activity ${row._id} has no related project.`);
		for (const id of row.relatedChallengeIds ?? []) check(challengeIds.has(String(id)), `Community activity ${row._id} has no related challenge.`);
	}
	for (const row of await db.collection("ActivityRegistration").find({ isDemo: true }).toArray()) {
		check(userIds.has(String(row.studentId)), `Community activity registration ${row._id} has no student.`);
		check(await db.collection("CommunityActivity").findOne({ _id: String(row.activityId), isDemo: true }), `Community activity registration ${row._id} has no activity.`);
	}
	const stationIds = new Set((await db.collection("MonitoringStation").find({ isDemo: true }, { projection: { _id: 1 } }).toArray()).map((item) => String(item._id)));
	for (const collectionName of ["EnvironmentalReading", "EnvironmentalThreshold", "EnvironmentalAlert"]) {
		for (const row of await db.collection(collectionName).find({ isDemo: true }).toArray()) check(stationIds.has(String(row.stationId)), `${collectionName} ${row._id} has no monitoring station.`);
	}
	for (const row of await db.collection("EnvironmentalObservation").find({ isDemo: true }).toArray()) {
		check(userIds.has(String(row.submittedBy)), `Environmental observation ${row._id} has no submitter.`);
		if (row.relatedProjectId) check(projectIds.has(String(row.relatedProjectId)), `Environmental observation ${row._id} has no project.`);
	}
	const conversationIds = new Set((await db.collection("Conversation").find({ isDemo: true }, { projection: { _id: 1 } }).toArray()).map((item) => String(item._id)));
	for (const row of await db.collection("ConversationMember").find({ isDemo: true }).toArray()) {
		check(conversationIds.has(String(row.conversationId)), `Conversation member ${row._id} has no group.`);
		check(userIds.has(String(row.userId)), `Conversation member ${row._id} has no user.`);
	}
	for (const row of await db.collection("Message").find({ isDemo: true }).toArray()) {
		check(conversationIds.has(String(row.conversationId)), `Chat message ${row._id} has no conversation.`);
		check(userIds.has(String(row.userId)), `Chat message ${row._id} has no author.`);
	}
	for (const row of await db.collection("Notification").find({ isDemo: true }).toArray()) check(userIds.has(String(row.userId)), `Notification ${row._id} has no recipient.`);
	for (const collectionName of ["PointsTransaction", "UserBadge"]) {
		for (const row of await db.collection(collectionName).find({ isDemo: true }).toArray()) check(userIds.has(String(row.userId)), `${collectionName} ${row._id} has no user.`);
	}
	const sdgCount = await db.collection("Sdg").countDocuments();
	check(sdgCount === 17, `Expected all 17 SDGs, found ${sdgCount}.`);
	const countsBeforeIdempotentSeed = await collectionCounts(db);
	const demoMarkedCounts = {};
	for (const name of Object.keys(countsBeforeIdempotentSeed)) {
		const marked = await db.collection(name).countDocuments({ isDemo: true });
		if (marked) demoMarkedCounts[name] = marked;
	}
	console.log(`PASS seeded database records: ${JSON.stringify({ demoAccounts: demoUsers.length, sdgs: sdgCount, projects: await db.collection("Project").countDocuments({ isDemo: true }), projectMemberships: memberships.length, projectMilestones: milestones.length, projectEvidence: evidenceRows.length, challenges: await db.collection("Challenge").countDocuments({ isDemo: true }), challengeParticipations: participationRows.length, communityReports: await db.collection("CommunityReport").countDocuments({ isDemo: true }), communityActivities: await db.collection("CommunityActivity").countDocuments({ isDemo: true }), collections: Object.keys(countsBeforeIdempotentSeed).length })}`);
	console.log(`PASS demo-marked collections: ${JSON.stringify(demoMarkedCounts)}`);
	console.log("PASS seed relationships: project, challenge, community, EcoGuard, chat, notification, and reward references resolve to database records; all 17 SDGs exist.");

	const seedRun = runSeedProcess();
	if (seedRun.status !== 0) throw new Error(`Second local seed failed: ${(seedRun.stderr || seedRun.stdout || "unknown error").trim()}`);
	const countsAfterIdempotentSeed = await collectionCounts(db);
	assertSameCounts(countsBeforeIdempotentSeed, countsAfterIdempotentSeed);
	const stillPending = await db.collection("Project").findOne({ _id: projectId, status: "PENDING", approvalStatus: "PENDING_REVIEW", isPublished: false });
	check(Boolean(stillPending), "Idempotent seed changed the pending Smart Water workflow state.");
	console.log("PASS seed idempotence: repeated local seed added no duplicate records and preserved the pending proposal.");

	const demoStudent = await login("student@sustainx.local", "STUDENT");
	const demoPeer = await login("student.peer@sustainx.local", "STUDENT");
	const demoAdmin = await login("admin@sustainx.local", "ADMIN");
	const sharedBrowserCookies = `${demoStudent.cookie}; ${demoAdmin.cookie}`;
	const studentTabProfile = await request("/api/auth/me", { cookie: sharedBrowserCookies, tabSessionId: demoStudent.tabSessionId });
	const adminTabProfile = await request("/api/auth/me", { cookie: sharedBrowserCookies, tabSessionId: demoAdmin.tabSessionId });
	check(studentTabProfile.data?.id === demoStudent.user.id && adminTabProfile.data?.id === demoAdmin.user.id, "Tabs with the same cookie jar did not retain their independent Student and Admin accounts.");
	await request("/api/auth/me", { cookie: sharedBrowserCookies, tabSessionId: demoAdmin.tabSessionId, expected: 200 });
	await request("/api/auth/me", { cookie: demoStudent.cookie, tabSessionId: demoAdmin.tabSessionId, expected: 401 });
	await request(`/api/projects/${encodeURIComponent(projectId)}/join`, { method: "POST", cookie: demoAdmin.cookie, expected: 403 });
	console.log("PASS tab session isolation: Student and Admin cookies in one browser jar resolve only for their matching tab identifiers.");
	const profile = await request("/api/v1/users/me", { cookie: demoStudent.cookie });
	check(recordId(profile.data) === demoStudent.user.id && profile.data.isDemo === true && profile.data.studentProfile?.studentId === "DEMO-STU-001", "Student profile API did not return the student's own demo record.");
	const studentDashboard = await request("/api/v1/dashboard/student", { cookie: demoStudent.cookie });
	const adminDashboard = await request("/api/admin/overview", { cookie: demoAdmin.cookie });
	check(Boolean(studentDashboard.data) && Boolean(adminDashboard.data), "Student/Admin dashboard API failed.");
	await request("/api/admin/projects?status=PENDING", { cookie: demoStudent.cookie, expected: 403 });
	await request(`/api/projects?mine=1&search=Smart%20Water%20Conservation%20System`, { expected: 401 });
	console.log("PASS role authorization: Admin and Student dashboards load; Student cannot access Admin APIs; guest cannot request private projects.");
	await createStudentProposalFromDemoSeed(db, demoStudent);

	const adminPending = records((await request("/api/admin/projects?status=PENDING", { cookie: demoAdmin.cookie })).data);
	const adminProject = adminPending.find((item) => recordId(item) === projectId);
	check(Boolean(adminProject) && adminProject.isDemo === true, "Admin Project Management API did not show the pending Smart Water record.");
	const adminMemberships = records((await request(`/api/admin/projects/${encodeURIComponent(projectId)}/memberships`, { cookie: demoAdmin.cookie })).data);
	check(adminMemberships.some((row) => row.userId === demoStudent.user.id && row.status === "APPROVED"), "Admin did not see the owner's linked project membership.");
	const studentProjects = records((await request("/api/projects?mine=1&status=ALL&search=Smart%20Water%20Conservation%20System", { cookie: demoStudent.cookie })).data);
	check(studentProjects.length === 1 && recordId(studentProjects[0]) === projectId && studentProjects[0].status === "PENDING", "Student My Projects API did not show the same pending database record.");
	const peerProjects = records((await request("/api/projects?mine=1&status=ALL&search=Smart%20Water%20Conservation%20System", { cookie: demoPeer.cookie })).data);
	check(!peerProjects.some((item) => recordId(item) === projectId), "An unrelated student can see another student's private proposal.");
	const publicBeforeApproval = records((await request("/api/projects?status=ALL&search=Smart%20Water%20Conservation%20System")).data);
	check(!publicBeforeApproval.some((item) => recordId(item) === projectId), "Public API exposed a pending proposal.");
	console.log(`PASS shared pending record: Admin sees ${projectId}; its owner Student sees the same ID; unrelated Student and Public do not.`);

	const approval = await request(`/api/admin/projects/${encodeURIComponent(projectId)}/review`, {
		method: "PATCH", cookie: demoAdmin.cookie,
		body: { decision: "APPROVE", reviewNote: "Local Smart Water demo proposal approved." },
	});
	check(recordId(approval.data) === projectId && approval.data.approvalStatus === "APPROVED" && approval.data.isPublished === true, "Admin approval did not publish the same project record.");
	const studentWorkspace = await request(`/api/projects/${encodeURIComponent(projectId)}`, { cookie: demoStudent.cookie });
	check(recordId(studentWorkspace.data) === projectId && studentWorkspace.data.canParticipate === true, "Student project workspace did not open after Admin approval.");
	console.log("PASS approval/workspace: Admin approved the student-created proposal; Student opened the same active project workspace.");
	const membershipRequest = await request(`/api/projects/${encodeURIComponent(projectId)}/join`, { method: "POST", cookie: demoPeer.cookie, expected: 201 });
	check(membershipRequest.data.status === "PENDING", "Project membership was not left pending for owner/admin review.");
	const peerProjectsAfterRequest = records((await request(`/api/projects?mine=1&status=ALL&search=Smart%20Water%20Conservation%20System`, { cookie: demoPeer.cookie })).data);
	check(peerProjectsAfterRequest.some((item) => recordId(item) === projectId && item.membershipStatus === "PENDING" && item.joined === false), "Student My Projects did not show the pending membership request separately from an approved membership.");
	await request(`/api/admin/projects/${encodeURIComponent(projectId)}/memberships/${encodeURIComponent(demoPeer.user.id)}`, { method: "PATCH", cookie: demoAdmin.cookie, body: { status: "REJECTED" } });
	const peerProjectsAfterRejection = records((await request(`/api/projects?mine=1&status=ALL&search=Smart%20Water%20Conservation%20System`, { cookie: demoPeer.cookie })).data);
	check(peerProjectsAfterRejection.some((item) => recordId(item) === projectId && item.membershipStatus === "REJECTED" && item.joined === false), "Student My Projects did not retain a rejected membership for status display.");
	const renewedRequest = await request(`/api/projects/${encodeURIComponent(projectId)}/join`, { method: "POST", cookie: demoPeer.cookie, expected: 201 });
	check(renewedRequest.data.status === "PENDING", "A student could not submit a new request after rejection.");
	await request(`/api/admin/projects/${encodeURIComponent(projectId)}/memberships/${encodeURIComponent(demoPeer.user.id)}`, { method: "PATCH", cookie: demoAdmin.cookie, body: { status: "APPROVED" } });
	const peerProjectsAfterApproval = records((await request(`/api/projects?mine=1&status=ALL&search=Smart%20Water%20Conservation%20System`, { cookie: demoPeer.cookie })).data);
	check(peerProjectsAfterApproval.some((item) => recordId(item) === projectId && item.membershipStatus === "APPROVED" && item.joined === true), "Student My Projects did not show the approved workspace membership.");
	console.log("PASS project membership workflow: request stayed pending, rejection stayed visible, a new request was allowed, and approval unlocked membership.");

	const createdMilestone = await request(`/api/projects/${encodeURIComponent(projectId)}/milestones`, {
		method: "POST", cookie: demoStudent.cookie, expected: 201,
		body: { title: "Log a campus water-use check", description: "Record a simulated water-use check for the local demo workflow.", assignedTo: demoStudent.user.id },
	});
	const milestoneId = recordId(createdMilestone.data);
	check(Boolean(milestoneId) && createdMilestone.data.isDemo === true, "Student activity/milestone was not created or did not retain the demo marker.");
	const progress = await request(`/api/projects/${encodeURIComponent(projectId)}/milestones/${encodeURIComponent(milestoneId)}`, {
		method: "PATCH", cookie: demoStudent.cookie, body: { status: "IN_PROGRESS" },
	});
	check(progress.data.status === "IN_PROGRESS", "Student could not update their project activity.");
	const adminActivityFeed = records((await request(`/api/admin/projects/${encodeURIComponent(projectId)}/activities`, { cookie: demoAdmin.cookie })).data);
	check(adminActivityFeed.some((item) => recordId(item) === milestoneId && item.status === "IN_PROGRESS" && item.isDemo === true), "Admin activity review API did not show the Student's same activity record.");
	console.log("PASS project activities: Student created and updated a demo milestone; Admin activity API returned that same record.");

	const evidenceSubmission = await request(`/api/projects/${encodeURIComponent(projectId)}/evidence`, {
		method: "POST", cookie: demoStudent.cookie, expected: 201,
		body: {
			description: "DEMO evidence: completed a simulated campus water-use check and recorded a conservation opportunity.",
			milestoneId,
			evidenceUrls: ["https://example.invalid/sustainx-demo-water-evidence.jpg"],
		},
	});
	const evidenceId = recordId(evidenceSubmission.data);
	const activityId = String(evidenceSubmission.data.activityId ?? "");
	check(Boolean(evidenceId && activityId) && evidenceSubmission.data.isDemo === true, "Student evidence submission did not create linked demo evidence and activity records.");
	const adminEvidence = records((await request(`/api/admin/project-evidence?projectId=${encodeURIComponent(projectId)}&status=ALL`, { cookie: demoAdmin.cookie })).data);
	check(adminEvidence.some((item) => recordId(item) === evidenceId && item.status === "PENDING" && item.activityId === activityId && item.isDemo === true), "Admin evidence API did not show the student's pending submission.");
	const activityBeforeReview = await db.collection("Activity").findOne({ _id: activityId });
	check(activityBeforeReview?.status === "PENDING" && activityBeforeReview?.isDemo === true && activityBeforeReview?.projectId === projectId, "Evidence activity was not linked correctly in MongoDB.");
	console.log("PASS evidence submission: Student API created one pending ProjectEvidence record linked to one pending Activity record.");

	const initialPoints = Number((await db.collection("User").findOne({ _id: demoStudent.user.id }))?.impactPoints ?? 0);
	const verified = await request(`/api/admin/project-evidence/${encodeURIComponent(evidenceId)}/review`, {
		method: "PATCH", cookie: demoAdmin.cookie,
		body: { status: "APPROVED", reviewComment: "Verified simulated local demo evidence." },
	});
	check(recordId(verified.data) === evidenceId && verified.data.status === "APPROVED", "Admin did not approve the student's evidence.");
	await request(`/api/admin/project-evidence/${encodeURIComponent(evidenceId)}/review`, {
		method: "PATCH", cookie: demoAdmin.cookie,
		body: { status: "APPROVED", reviewComment: "Repeated request must not award points again." },
		expected: 404,
	});
	const [savedEvidence, savedActivity, completedMilestone, pointTransactions, savedStudent] = await Promise.all([
		db.collection("ProjectEvidence").findOne({ _id: evidenceId }),
		db.collection("Activity").findOne({ _id: activityId }),
		db.collection("ProjectMilestone").findOne({ _id: milestoneId }),
		db.collection("PointsTransaction").find({ sourceType: "ACTIVITY_VERIFIED", sourceId: activityId, isDemo: true }).toArray(),
		db.collection("User").findOne({ _id: demoStudent.user.id }),
	]);
	check(savedEvidence?.status === "APPROVED" && savedEvidence?.isDemo === true, "Verified evidence was not persisted in MongoDB.");
	check(savedActivity?.status === "VERIFIED" && savedActivity?.isDemo === true && Number(savedActivity.points) > 0, "Verified Activity was not persisted with positive demo points.");
	check(completedMilestone?.status === "COMPLETED", "Evidence verification did not complete the related activity milestone.");
	check(pointTransactions.length === 1, `Expected exactly one points transaction for this activity; found ${pointTransactions.length}.`);
	check(Number(savedStudent?.impactPoints ?? 0) === initialPoints + Number(pointTransactions[0].points), "Student points balance did not increase by exactly the verified transaction.");
	const studentRewards = (await request("/api/points/mine", { cookie: demoStudent.cookie })).data;
	check(records(studentRewards?.transactions).some((item) => item.sourceId === activityId), "Student rewards API did not return the newly verified transaction.");
	const studentActivities = records((await request("/api/v1/submissions?limit=100", { cookie: demoStudent.cookie })).data);
	check(studentActivities.some((item) => recordId(item) === activityId && item.status === "VERIFIED"), "Student submissions API did not show the verified activity.");
	console.log(`PASS verification/reward: evidence approved; milestone completed; ${pointTransactions[0].points} points posted once; repeat review returned 404 and created no duplicate transaction.`);

	const updatedWorkspace = await request(`/api/projects/${encodeURIComponent(projectId)}`, { cookie: demoStudent.cookie });
	check(recordId(updatedWorkspace.data) === projectId && updatedWorkspace.data.evidence?.some((item) => recordId(item) === evidenceId && item.status === "APPROVED"), "Student workspace did not reflect the same approved evidence record.");
	const publicProjects = records((await request("/api/projects?status=ALL&search=Smart%20Water%20Conservation%20System")).data);
	const publicProject = publicProjects.find((item) => recordId(item) === projectId);
	check(Boolean(publicProject) && publicProject.isPublished === true && publicProject.approvalStatus === "APPROVED", "Public project list did not show the approved record.");
	const publicDetail = await request(`/api/projects/${encodeURIComponent(projectId)}`);
	check(recordId(publicDetail.data) === projectId && publicDetail.data.evidence?.some((item) => recordId(item) === evidenceId && item.status === "APPROVED"), "Public detail did not show the same published project and approved impact evidence.");
	const publicStats = (await request("/api/projects/stats")).data;
	check(Number(publicStats.publishedProjects ?? 0) === 0, "Simulated demo projects inflated verified public project-impact statistics.");
	console.log(`PASS public visibility: anonymous API now returns project ${projectId} and its approved evidence; simulated demo content remains excluded from real impact statistics.`);

	const allProjectIds = [recordId(adminProject), recordId(studentProjects[0]), recordId(publicProject)];
	check(allProjectIds.every((id) => id === projectId), "Admin, Student, and Public did not consume the same project database record.");
	console.log("PASS end-to-end: pending proposal → Admin approval → Student workspace/activity → evidence → Admin verification → one points award → published Public project.");
	console.log(JSON.stringify({ projectId, milestoneId, evidenceId, activityId, studentId: demoStudent.user.id, adminId: demoAdmin.user.id, demoRecordViews: { admin: allProjectIds[0], student: allProjectIds[1], public: allProjectIds[2] } }));

}

Promise.resolve().then(validateLocalConfig).then(selectFreshLocalTestDatabase).then(ensureLocalMongo).then(seedEmptyLocalDatabase).then(() => startApi()).then(() => main()).catch((error) => {
	console.error(`FAIL ${error.stack || error.message}`);
	process.exitCode = 1;
}).finally(async () => {
	await mongo?.close().catch(() => undefined);
	if (serverProcess && serverProcess.exitCode === null) serverProcess.kill();
	if (mongoProcess && mongoProcess.exitCode === null) mongoProcess.kill();
});
