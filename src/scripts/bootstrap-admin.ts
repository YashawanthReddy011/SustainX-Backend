import { randomUUID } from "node:crypto";
import { closeMongoDB, connectToMongoDB, getCollection, getMongoClient } from "../config/db";
import { env } from "../config/env";
import { ensureAuthIndexes } from "../middleware/auth";
import { hashPassword } from "../utils/password";
import { ADMIN_PERMISSIONS } from "../utils/adminPermissions";

async function main() {
	if (!process.argv.includes("--confirm-initial-admin")) {
		throw new Error("Pass --confirm-initial-admin to run the one-time initial-admin setup.");
	}
	const allowShortAccessKey = process.argv.includes("--allow-short-admin-key");
	if (!env.adminAccessKey || env.adminAccessKey.length < (allowShortAccessKey ? 6 : 16)) {
		throw new Error(allowShortAccessKey
			? "ADMIN_ACCESS_KEY must contain at least 6 characters."
			: "Configure an ADMIN_ACCESS_KEY with at least 16 characters, or pass --allow-short-admin-key to explicitly accept a shorter key.");
	}

	const name = process.env.BOOTSTRAP_ADMIN_NAME?.trim() ?? "";
	const email = process.env.BOOTSTRAP_ADMIN_EMAIL?.trim().toLowerCase() ?? "";
	const password = process.env.BOOTSTRAP_ADMIN_PASSWORD ?? "";
	const phoneNumber = process.env.BOOTSTRAP_ADMIN_PHONE?.trim() ?? "";
	const department = process.env.BOOTSTRAP_ADMIN_DEPARTMENT?.trim() ?? "";
	if (name.length > 100) throw new Error("BOOTSTRAP_ADMIN_NAME must contain 100 characters or fewer.");
	if (email.length > 254 || !/^\S+@\S+\.\S+$/.test(email)) throw new Error("Set a valid BOOTSTRAP_ADMIN_EMAIL.");
	if (password.length < 12 || password.length > 128) throw new Error("BOOTSTRAP_ADMIN_PASSWORD must contain 12 to 128 characters.");
	if (phoneNumber.length > 40) throw new Error("BOOTSTRAP_ADMIN_PHONE must be 40 characters or fewer.");
	if (department.length > 100) throw new Error("BOOTSTRAP_ADMIN_DEPARTMENT must be 100 characters or fewer.");

	await connectToMongoDB();
	await ensureAuthIndexes();
	const users = await getCollection("User");
	const controls = await getCollection("SystemControl");
	const passwordHash = await hashPassword(password);
	const now = new Date();
	const user = {
		_id: randomUUID(),
		name,
		email,
		role: "ADMIN",
		...(phoneNumber ? { phoneNumber } : {}),
		...(department ? { department } : {}),
		permissions: [...ADMIN_PERMISSIONS],
		avatarUrl: "",
		passwordHash,
		emailVerified: true,
		emailVerifiedAt: now,
		tokenVersion: 0,
		impactPoints: 0,
		status: "ACTIVE",
		createdAt: now,
		updatedAt: now,
	};

	const session = (await getMongoClient()).startSession();
	let upgradedExistingAccount = false;
	try {
		await session.withTransaction(async () => {
			await controls.insertOne({ _id: "initial-admin-bootstrap", createdAt: now }, { session });
			if (await users.findOne({ role: "ADMIN" }, { projection: { _id: 1 }, session })) {
				throw new Error("An administrator already exists. Use User Management to add another admin.");
			}
			const existingAccount = await users.findOne({ email }, { session });
			if (existingAccount) {
				if (existingAccount.status === "SUSPENDED") throw new Error("The existing account is suspended. Resolve its status before admin setup.");
				await users.updateOne(
					{ _id: existingAccount._id, role: { $ne: "ADMIN" }, status: { $ne: "SUSPENDED" } },
					{
						$set: {
							role: "ADMIN",
							...(name ? { name } : {}),
							permissions: [...ADMIN_PERMISSIONS],
							passwordHash,
							emailVerified: true,
							emailVerifiedAt: now,
							status: "ACTIVE",
							updatedAt: now,
						},
						$inc: { tokenVersion: 1 },
						$unset: {
							verificationTokenHash: "",
							verificationTokenExpiresAt: "",
							passwordResetTokenHash: "",
							passwordResetTokenExpiresAt: "",
							passwordResetOtpHash: "",
							passwordResetOtpExpiresAt: "",
							passwordResetOtpAttempts: "",
						},
					},
					{ session },
				);
				upgradedExistingAccount = true;
			} else {
				if (name.length < 2) throw new Error("BOOTSTRAP_ADMIN_NAME must contain 2 to 100 characters when creating a new account.");
				await users.insertOne(user, { session });
			}
		});
	} catch (error) {
		if (typeof error === "object" && error !== null && "code" in error && error.code === 11000) {
			throw new Error("Initial admin setup has already been claimed, or this email already exists.");
		}
		throw error;
	} finally {
		await session.endSession();
	}

	console.info(upgradedExistingAccount
		? "The existing account was provisioned as the sole initial SustainX ADMIN. Sign in with the backend-configured admin access key."
		: "Initial SustainX ADMIN account created. Sign in with the backend-configured admin access key.");
}

main()
	.catch((error) => {
		console.error(error instanceof Error ? error.message : "Initial admin setup failed.");
		process.exitCode = 1;
	})
	.finally(closeMongoDB);
