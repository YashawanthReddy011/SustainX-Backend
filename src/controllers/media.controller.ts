import type { Request, Response, NextFunction } from "express";
import type { UploadApiResponse } from "cloudinary";
import { GridFSBucket, ObjectId } from "mongodb";

import { connectToMongoDB, getCollection, toApiDocument } from "../config/db";
import { randomUUID } from "node:crypto";
import { cloudinary, isCloudinaryConfigured } from "../config/cloudinary";
import { logger } from "../utils/logger";

function detectImageMimeType(buffer: Buffer) {
	if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
	if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return "image/jpeg";
	if (buffer.length >= 6 && ["GIF87a", "GIF89a"].includes(buffer.toString("ascii", 0, 6))) return "image/gif";
	if (buffer.length >= 12 && buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP") return "image/webp";
	return null;
}

function uploadImage(buffer: Buffer): Promise<UploadApiResponse> {
	return new Promise((resolve, reject) => {
		const stream = cloudinary.uploader.upload_stream(
			{ folder: "sustainx", resource_type: "image" },
			(error, result) => {
				if (error) {
					reject(error);
					return;
				}

				if (!result) {
					reject(new Error("Cloudinary returned no upload result."));
					return;
				}

				resolve(result);
			}
		);

		stream.end(buffer);
	});
}

async function uploadImageToMongo(buffer: Buffer, fileName: string, mimeType: string) {
	const bucket = new GridFSBucket(await connectToMongoDB(), { bucketName: "mediaUploads" });
	const id = new ObjectId();
	try {
		await new Promise<void>((resolve, reject) => {
			const stream = bucket.openUploadStreamWithId(id, fileName, { metadata: { contentType: mimeType } });
			stream.once("error", reject);
			stream.once("finish", resolve);
			stream.end(buffer);
		});
	} catch (error) {
		await bucket.delete(id).catch(() => undefined);
		throw error;
	}
	return { bucket, id };
}

export async function uploadMedia(
	req: Request,
	res: Response,
	next: NextFunction
) {
	if (!req.file) {
		return res.status(400).json({
			error: "Choose a JPEG, PNG, WebP, or GIF image to upload.",
		});
	}
	const actualMimeType = detectImageMimeType(req.file.buffer);
	if (!actualMimeType || actualMimeType !== req.file.mimetype) {
		return res.status(400).json({ error: "The uploaded file is not a valid JPEG, PNG, WebP, or GIF image." });
	}

	let url = "";
	let publicId: string | undefined;
	let storageProvider: "CLOUDINARY" | "MONGODB_GRIDFS" = "MONGODB_GRIDFS";
	let gridFsBucket: GridFSBucket | undefined;
	let gridFsId: ObjectId | undefined;
	if (isCloudinaryConfigured) {
		try {
			const uploaded = await uploadImage(req.file.buffer);
			url = uploaded.secure_url;
			publicId = uploaded.public_id;
			storageProvider = "CLOUDINARY";
		} catch (error) {
			logger.warn("Cloudinary image upload failed; falling back to MongoDB GridFS.", {
				requestId: req.requestId,
				...logger.formatError(error),
			});
		}
	} else {
		logger.warn("Cloudinary is not configured; storing image in MongoDB GridFS.", { requestId: req.requestId });
	}

	if (!url) {
		try {
			const stored = await uploadImageToMongo(req.file.buffer, req.file.originalname, actualMimeType);
			gridFsBucket = stored.bucket;
			gridFsId = stored.id;
			const host = req.get("host");
			if (!host) throw new Error("Could not determine the API host for the stored image URL.");
			url = `${req.protocol}://${host}${req.baseUrl}/${gridFsId.toHexString()}`;
		} catch (error) {
			if (gridFsBucket && gridFsId) await gridFsBucket.delete(gridFsId).catch(() => undefined);
			logger.error("MongoDB GridFS image storage failed.", {
				requestId: req.requestId,
				...logger.formatError(error),
			});
			return res.status(503).json({ error: "Image storage is temporarily unavailable. Try again shortly." });
		}
	}

	const document = {
		_id: randomUUID(),
		userId: req.user!.id,
		url,
		...(publicId ? { publicId } : {}),
		storageProvider,
		fileName: req.file.originalname,
		mimeType: actualMimeType,
		createdAt: new Date(),
	};
	try {
		await (await getCollection("Media")).insertOne(document);
		const media = toApiDocument(document);

		return res.status(201).json({ media });
	} catch (error) {
		if (publicId) await cloudinary.uploader.destroy(publicId, { resource_type: "image" }).catch(() => undefined);
		if (gridFsBucket && gridFsId) await gridFsBucket.delete(gridFsId).catch(() => undefined);

		return next(error);
	}
}

export async function serveStoredMedia(req: Request, res: Response, next: NextFunction) {
	const mediaId = req.params.id;
	if (typeof mediaId !== "string" || !/^[0-9a-f]{24}$/i.test(mediaId)) {
		return res.status(404).json({ error: "Image not found." });
	}
	try {
		const bucket = new GridFSBucket(await connectToMongoDB(), { bucketName: "mediaUploads" });
		const id = new ObjectId(mediaId);
		const file = await bucket.find({ _id: id }).next();
		if (!file) return res.status(404).json({ error: "Image not found." });
		const contentType = file.metadata?.contentType;
		if (typeof contentType !== "string" || !contentType.startsWith("image/")) return res.status(404).json({ error: "Image not found." });
		res.set({ "Content-Type": contentType, "Cache-Control": "public, max-age=31536000, immutable", "X-Content-Type-Options": "nosniff" });
		return bucket.openDownloadStream(id).on("error", next).pipe(res);
	} catch (error) {
		return next(error);
	}
}
