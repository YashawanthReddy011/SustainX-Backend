import { createCipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import type { Request, Response } from "express";
import { getCollection, toApiDocument } from "../config/db";
import { getApiPagination, setApiPaginationTotal } from "../middleware/apiV1";
import { recordAdminAction } from "../services/adminAudit.service";

type MonitoringType = "AIR" | "WATER" | "WASTE" | "MULTI";
type QualityStatus = "VALID" | "PROVISIONAL" | "SUSPECT" | "INVALID";

const measurements: Record<string, { type: Exclude<MonitoringType, "MULTI">; units: string[] }> = {
	AQI: { type: "AIR", units: ["index"] }, PM2_5: { type: "AIR", units: ["µg/m³", "ug/m3"] }, PM10: { type: "AIR", units: ["µg/m³", "ug/m3"] },
	CO2: { type: "AIR", units: ["ppm"] }, CO: { type: "AIR", units: ["ppm", "mg/m³"] }, NO2: { type: "AIR", units: ["ppb", "µg/m³", "ug/m3"] }, SO2: { type: "AIR", units: ["ppb", "µg/m³", "ug/m3"] }, O3: { type: "AIR", units: ["ppb", "µg/m³", "ug/m3"] },
	PH: { type: "WATER", units: ["pH"] }, TURBIDITY: { type: "WATER", units: ["NTU"] }, WATER_TEMPERATURE: { type: "WATER", units: ["°C", "C"] }, DISSOLVED_OXYGEN: { type: "WATER", units: ["mg/L"] }, TDS: { type: "WATER", units: ["mg/L"] }, CONDUCTIVITY: { type: "WATER", units: ["µS/cm", "uS/cm"] },
	WASTE_COLLECTED: { type: "WASTE", units: ["kg", "tonnes"] }, RECYCLABLE: { type: "WASTE", units: ["kg", "tonnes"] }, ORGANIC: { type: "WASTE", units: ["kg", "tonnes"] }, PLASTIC: { type: "WASTE", units: ["kg", "tonnes"] }, E_WASTE: { type: "WASTE", units: ["kg", "tonnes"] }, DISPOSAL: { type: "WASTE", units: ["kg", "tonnes"] }, DIVERTED_FROM_LANDFILL: { type: "WASTE", units: ["kg", "tonnes"] },
};

const id = () => randomUUID();
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const canonicalType = (value: unknown) => String(value ?? "").trim().toUpperCase() as MonitoringType;
const validDate = (value: unknown) => { const date = new Date(String(value)); return Number.isNaN(date.getTime()) ? null : date; };
const openAlertStatuses = ["ACTIVE", "ACKNOWLEDGED", "INVESTIGATING"];

function publicCoordinates(coordinates: unknown) {
	if (!Array.isArray(coordinates) || coordinates.length < 2 || typeof coordinates[0] !== "number" || typeof coordinates[1] !== "number") return undefined;
	return { longitude: Math.round(coordinates[0] * 100) / 100, latitude: Math.round(coordinates[1] * 100) / 100 };
}

function monitoringStatus(station: Record<string, any>) {
	if (station.status === "MAINTENANCE") return "MAINTENANCE";
	if (station.status !== "ACTIVE") return "INACTIVE";
	const candidates = [station.lastHeartbeatAt, station.lastValidReadingAt].filter(Boolean).map((value) => new Date(value).getTime());
	const mostRecent = candidates.length ? Math.max(...candidates) : 0;
	const staleAfterMs = Math.max(1, Number(station.staleAfterMinutes ?? 15)) * 60_000;
	return mostRecent > 0 && Date.now() - mostRecent <= staleAfterMs ? "ONLINE" : "OFFLINE";
}

function privateStation(station: Record<string, any>) {
	const { deviceKeyHash: _key, ...safe } = station;
	const coordinates = safe.location?.coordinates?.coordinates;
	return { ...toApiDocument(safe), deviceStatus: monitoringStatus(station), exactCoordinates: Array.isArray(coordinates) ? { longitude: coordinates[0], latitude: coordinates[1] } : undefined };
}

function publicStation(station: Record<string, any>) {
	const coordinates = publicCoordinates(station.location?.coordinates?.coordinates);
	return {
		id: String(station._id), stationId: station.stationId, name: station.name, monitoringType: station.monitoringType, isDemo: station.isDemo === true,
		location: { area: station.location?.area ?? "Public monitoring area", city: station.location?.city ?? "", state: station.location?.state ?? "", country: station.location?.country ?? "" },
		...(coordinates ? { coordinates } : {}), deviceStatus: monitoringStatus(station), lastReadingAt: station.lastValidReadingAt ?? null,
	};
}

function validateMeasurement(stationType: string, measurementTypeInput: unknown, unitInput: unknown, valueInput: unknown) {
	const measurementType = String(measurementTypeInput ?? "").trim().toUpperCase();
	const unit = String(unitInput ?? "").trim();
	const value = Number(valueInput);
	const definition = measurements[measurementType];
	if (!definition) return { error: "Unsupported environmental measurement type." };
	if (stationType !== "MULTI" && stationType !== definition.type) return { error: "This measurement does not match the station monitoring type." };
	if (!definition.units.includes(unit)) return { error: `Use a supported unit for ${measurementType}: ${definition.units.join(", ")}.` };
	if (!Number.isFinite(value)) return { error: "Measurement value must be a finite number." };
	if (measurementType === "PH" && (value < 0 || value > 14)) return { error: "pH must be between 0 and 14." };
	if (measurementType === "AQI" && (value < 0 || value > 1000)) return { error: "AQI must be between 0 and 1000 when supplied by the source." };
	if (value < 0 && !["PH"].includes(measurementType)) return { error: "Environmental measurements cannot be negative." };
	return { measurementType, unit, value, definition };
}

function thresholdCrossed(threshold: Record<string, any>, value: number) {
	if (threshold.comparison === "GT") return value > Number(threshold.value);
	if (threshold.comparison === "LT") return value < Number(threshold.value);
	if (threshold.comparison === "OUTSIDE_RANGE") return value < Number(threshold.value) || value > Number(threshold.maxValue);
	return false;
}

function thresholdRecovered(threshold: Record<string, any>, value: number) {
	const hysteresis = Math.max(0, Math.min(50, Number(threshold.hysteresisPercent ?? 5))) / 100;
	if (threshold.comparison === "GT") return value <= Number(threshold.value) * (1 - hysteresis);
	if (threshold.comparison === "LT") return value >= Number(threshold.value) * (1 + hysteresis);
	if (threshold.comparison === "OUTSIDE_RANGE") return value >= Number(threshold.value) * (1 + hysteresis) && value <= Number(threshold.maxValue) * (1 - hysteresis);
	return false;
}

async function createEnvironmentalAlert(station: Record<string, any>, threshold: Record<string, any>, reading: Record<string, any>) {
	const alerts = await getCollection("EnvironmentalAlert");
	const openKey = `${station._id}:${threshold.measurementType}`;
	const existing = await alerts.findOne({ openKey, status: { $in: openAlertStatuses } });
	if (existing) {
		await alerts.updateOne({ _id: existing._id }, { $set: { observedValue: reading.value, unit: reading.unit, lastTriggeredAt: reading.observedAt, updatedAt: new Date() } });
		return null;
	}
	const cooldownMs = Math.max(1, Number(threshold.cooldownMinutes ?? 30)) * 60_000;
	const recent = await alerts.findOne({ stationId: String(station._id), measurementType: threshold.measurementType, triggeredAt: { $gte: new Date(Date.now() - cooldownMs) } }, { sort: { triggeredAt: -1 } });
	if (recent) return null;
	const now = new Date();
	const alert = {
		_id: id(), openKey, stationId: String(station._id), stationName: station.name, monitoringType: station.monitoringType,
		measurementType: threshold.measurementType, observedValue: reading.value, unit: reading.unit, thresholdValue: threshold.value,
		thresholdMaxValue: threshold.maxValue ?? null, comparison: threshold.comparison, severity: threshold.severity ?? "MEDIUM",
		status: "ACTIVE", isPublic: false, ...(station.isDemo === true ? { isDemo: true } : {}), triggeredAt: now, lastTriggeredAt: reading.observedAt, createdAt: now, updatedAt: now,
	};
	try { await alerts.insertOne(alert); }
	catch (error) { if ((error as { code?: number }).code === 11000) return null; throw error; }
	const admins = await (await getCollection("User")).find({ role: "ADMIN", status: "ACTIVE" }, { projection: { _id: 1 } }).toArray();
	if (admins.length) await (await getCollection("Notification")).insertMany(admins.map((admin) => ({ _id: id(), userId: String(admin._id), title: "EcoGuard alert triggered", message: `${station.name}: ${threshold.measurementType} crossed its configured threshold.`, read: false, createdAt: now })));
	return alert;
}

async function processReading(station: Record<string, any>, reading: Record<string, any>, req?: Request) {
	const stations = await getCollection("MonitoringStation");
	const now = new Date();
	await stations.updateOne({ _id: station._id }, { $set: { lastReadingAt: reading.receivedAt, ...(reading.qualityStatus === "VALID" ? { lastValidReadingAt: reading.receivedAt } : {}), updatedAt: now } });
	if (reading.qualityStatus !== "VALID") return;
	const thresholds = await (await getCollection("EnvironmentalThreshold")).find({ active: true, measurementType: reading.measurementType, $or: [{ stationId: String(station._id) }, { stationId: null }, { stationId: { $exists: false } }] }).toArray();
	const alerts = await getCollection("EnvironmentalAlert");
	for (const threshold of thresholds) {
		const open = await alerts.findOne({ stationId: String(station._id), measurementType: reading.measurementType, status: { $in: openAlertStatuses } });
		if (open && thresholdRecovered(threshold, reading.value)) {
			await alerts.updateOne({ _id: open._id, status: { $in: openAlertStatuses } }, { $set: { status: "RESOLVED", resolutionNotes: "The reading returned inside the configured threshold with hysteresis.", resolvedBy: "SYSTEM", resolvedAt: now, updatedAt: now }, $unset: { openKey: "" } });
			const io = req?.app.get("io") as { emit?: (event: string, payload: unknown) => void } | undefined;
			io?.emit?.("ecoguard:alert-updated", { alertId: String(open._id), status: "RESOLVED" });
			continue;
		}
		if (!open && thresholdCrossed(threshold, reading.value)) {
			const created = await createEnvironmentalAlert(station, threshold, reading);
			if (created) {
				const io = req?.app.get("io") as { emit?: (event: string, payload: unknown) => void } | undefined;
				io?.emit?.("ecoguard:alert-triggered", { alertId: String(created._id), stationId: String(station._id), severity: created.severity });
			}
		}
	}
}

async function insertReading(station: Record<string, any>, input: Record<string, any>, source: "MANUAL" | "DEVICE" | "EXTERNAL", req?: Request) {
	const checked = validateMeasurement(station.monitoringType, input.measurementType, input.unit, input.value);
	if ("error" in checked) return { error: checked.error };
	const observedAt = validDate(input.observedAt);
	if (!observedAt || observedAt.getTime() > Date.now() + 5 * 60_000) return { error: "Provide a valid observation timestamp no more than five minutes in the future." };
	const qualityStatus = (source === "DEVICE" ? "PROVISIONAL" : input.qualityStatus ?? "VALID") as QualityStatus;
	if (source === "DEVICE" && (typeof input.eventId !== "string" || input.eventId.trim().length < 8 || input.eventId.trim().length > 160)) return { error: "Device readings must include a source event ID for duplicate protection." };
	const now = new Date();
	const reading = {
		_id: id(), stationId: String(station._id), stationName: station.name, monitoringType: checked.definition.type,
		measurementType: checked.measurementType, value: checked.value, unit: checked.unit, observedAt, receivedAt: now,
		sourceType: source, sourceId: source === "DEVICE" ? String(station._id) : String(input.sourceId ?? req?.user?.id ?? "ADMIN"),
		sourceName: String(input.sourceName ?? (source === "DEVICE" ? station.dataSourceName ?? station.name : source === "MANUAL" ? "Admin manual entry" : "External provider")),
		eventId: String(input.eventId ?? id()), qualityStatus, qualityNote: String(input.qualityNote ?? "").trim().slice(0, 500),
		method: String(input.method ?? (checked.measurementType === "AQI" ? "Source-provided AQI" : source === "MANUAL" ? "Manual measurement" : "Sensor measurement")),
		createdBy: req?.user?.id ?? null, ...(station.isDemo === true ? { isDemo: true } : {}), createdAt: now,
	};
	try { await (await getCollection("EnvironmentalReading")).insertOne(reading); }
	catch (error) { if ((error as { code?: number }).code === 11000) return { conflict: true }; throw error; }
	await processReading(station, reading, req);
	return { reading };
}

async function latestReading(stationId: string) {
	return (await getCollection("EnvironmentalReading")).findOne({ stationId, qualityStatus: { $in: ["VALID", "PROVISIONAL"] } }, { sort: { observedAt: -1, receivedAt: -1 } });
}

async function readingsForStations(stationIds: string[], measurementType?: string, publicOnly = true) {
	if (!stationIds.length) return [];
	const filter: Record<string, unknown> = { stationId: { $in: stationIds }, qualityStatus: publicOnly ? "VALID" : { $ne: "INVALID" } };
	if (measurementType) filter.measurementType = measurementType;
	return (await getCollection("EnvironmentalReading")).find(filter).sort({ observedAt: -1 }).limit(500).toArray();
}

export async function ensureEcoGuardMonitoringIndexes() {
	await Promise.all([
		getCollection("MonitoringStation").then((c) => Promise.all([c.createIndex({ stationId: 1 }, { unique: true, name: "ecoguard_station_id_unique" }), c.createIndex({ status: 1, monitoringType: 1 }, { name: "ecoguard_station_type_status" }), c.createIndex({ "location.coordinates": "2dsphere" }, { name: "ecoguard_station_geo" }), c.createIndex({ deviceKeyHash: 1 }, { unique: true, sparse: true, name: "ecoguard_device_key_unique" })])),
		getCollection("EnvironmentalReading").then((c) => Promise.all([c.createIndex({ stationId: 1, observedAt: -1 }, { name: "ecoguard_reading_station_time" }), c.createIndex({ monitoringType: 1, measurementType: 1, qualityStatus: 1, observedAt: -1 }, { name: "ecoguard_reading_public_query" }), c.createIndex({ sourceId: 1, eventId: 1 }, { unique: true, name: "ecoguard_reading_source_event_unique" })])),
		getCollection("EnvironmentalThreshold").then((c) => c.createIndex({ stationId: 1, measurementType: 1, active: 1 }, { name: "ecoguard_threshold_lookup" })),
		getCollection("EnvironmentalAlert").then((c) => Promise.all([c.createIndex({ openKey: 1 }, { unique: true, sparse: true, name: "ecoguard_alert_open_unique" }), c.createIndex({ status: 1, severity: 1, triggeredAt: -1 }, { name: "ecoguard_alert_status_recent" }), c.createIndex({ stationId: 1, measurementType: 1, triggeredAt: -1 }, { name: "ecoguard_alert_cooldown" })])),
		getCollection("EnvironmentalObservation").then((c) => Promise.all([c.createIndex({ submittedBy: 1, createdAt: -1 }, { name: "ecoguard_observation_owner" }), c.createIndex({ status: 1, createdAt: -1 }, { name: "ecoguard_observation_review" }), c.createIndex({ "location.coordinates": "2dsphere" }, { name: "ecoguard_observation_geo" })])),
		getCollection("EnvironmentalReport").then((c) => c.createIndex({ status: 1, isPublic: 1, measurementDate: -1 }, { name: "ecoguard_report_public" })),
		getCollection("EnvironmentalDataSource").then((c) => c.createIndex({ name: 1 }, { unique: true, name: "ecoguard_source_name_unique" })),
		getCollection("SensorCalibrationLog").then((c) => c.createIndex({ stationId: 1, calibratedAt: -1 }, { name: "ecoguard_calibration_station" })),
	]);
}

export async function getEcoGuardOverview(_req: Request, res: Response) {
	const stations = await getCollection("MonitoringStation");
	const readings = await getCollection("EnvironmentalReading");
	const alerts = await getCollection("EnvironmentalAlert");
	const activities = await getCollection("environmentalActivities");
	const [stationRows, readingCount, activeAlerts, verifiedActivities, air, water, waste] = await Promise.all([
		stations.find({ status: "ACTIVE" }, { projection: { lastHeartbeatAt: 1, lastValidReadingAt: 1 } }).toArray(),
		readings.countDocuments({}), alerts.countDocuments({ status: { $in: openAlertStatuses } }), activities.countDocuments({}),
		readings.countDocuments({ monitoringType: "AIR", qualityStatus: "VALID" }), readings.countDocuments({ monitoringType: "WATER", qualityStatus: "VALID" }), readings.countDocuments({ monitoringType: "WASTE", qualityStatus: "VALID" }),
	]);
	const onlineStations = stationRows.filter((station) => monitoringStatus(station) === "ONLINE").length;
	const recent = await readings.find({ qualityStatus: "VALID" }).sort({ observedAt: -1 }).limit(1000).toArray();
	const trends = new Map<string, Record<string, number>>();
	for (const reading of recent) {
		const month = new Date(reading.observedAt).toISOString().slice(0, 7);
		const row = trends.get(month) ?? { air: 0, water: 0, waste: 0 };
		row[reading.monitoringType === "AIR" ? "air" : reading.monitoringType === "WATER" ? "water" : "waste"] += 1;
		trends.set(month, row);
	}
	return res.json({ activeStations: onlineStations, totalStations: stationRows.length, environmentalReadings: readingCount, activeAlerts, verifiedActivities, readingCoverage: { air, water, waste }, monthlyReadings: [...trends.entries()].sort(([a], [b]) => a.localeCompare(b)).slice(-12).map(([month, values]) => ({ month, ...values })) });
}

export async function listPublicStations(_req: Request, res: Response) {
	const rows = await (await getCollection("MonitoringStation")).find({ status: "ACTIVE", publicListing: { $ne: false } }).sort({ name: 1 }).limit(300).toArray();
	return res.json(rows.map(publicStation));
}

export async function getStationReadings(req: Request, res: Response) {
	const station = await (await getCollection("MonitoringStation")).findOne({ _id: req.params.stationId, status: "ACTIVE", publicListing: { $ne: false } });
	if (!station) return res.status(404).json({ error: "Public monitoring station not found." });
	const pagination = getApiPagination(req);
	const filter: Record<string, unknown> = { stationId: String(station._id), qualityStatus: "VALID" };
	if (typeof req.query.measurementType === "string") filter.measurementType = req.query.measurementType.toUpperCase();
	const collection = await getCollection("EnvironmentalReading");
	const query = collection.find(filter).sort({ observedAt: -1 });
	if (pagination.enabled) query.skip(pagination.skip).limit(pagination.limit); else query.limit(200);
	const rows = await query.toArray();
	if (pagination.enabled) setApiPaginationTotal(req, res, await collection.countDocuments(filter));
	return res.json({ station: publicStation(station), readings: rows.map((row) => toApiDocument(row)) });
}

async function publicReadingsFor(type: "AIR" | "WATER" | "WASTE", req: Request, res: Response) {
	const filter: Record<string, unknown> = { status: "ACTIVE", publicListing: { $ne: false }, monitoringType: { $in: [type, "MULTI"] } };
	if (typeof req.query.location === "string" && req.query.location.trim()) filter.$or = [{ "location.area": { $regex: req.query.location.trim().slice(0, 80).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" } }, { "location.city": { $regex: req.query.location.trim().slice(0, 80).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" } }];
	const stations = await (await getCollection("MonitoringStation")).find(filter).limit(300).toArray();
	const stationIds = stations.map((station) => String(station._id));
	const readings = await readingsForStations(stationIds, typeof req.query.measurementType === "string" ? req.query.measurementType.toUpperCase() : undefined, true);
	const stationMap = new Map(stations.map((station) => [String(station._id), station]));
	return res.json(readings.map((reading) => ({ ...toApiDocument(reading), station: publicStation(stationMap.get(String(reading.stationId))!) })).filter((row: any) => type === "AIR" ? row.monitoringType === "AIR" : type === "WATER" ? row.monitoringType === "WATER" : row.monitoringType === "WASTE"));
}
export async function listAirQuality(req: Request, res: Response) { return publicReadingsFor("AIR", req, res); }
export async function listWaterQuality(req: Request, res: Response) { return publicReadingsFor("WATER", req, res); }
export async function listWasteMonitoring(req: Request, res: Response) { return publicReadingsFor("WASTE", req, res); }

export async function listPublicAlerts(_req: Request, res: Response) {
	const rows = await (await getCollection("EnvironmentalAlert")).find({ isPublic: true, status: { $in: [...openAlertStatuses, "RESOLVED"] } }).sort({ triggeredAt: -1 }).limit(100).toArray();
	return res.json(rows.map((row) => ({ id: String(row._id), stationName: row.stationName, monitoringType: row.monitoringType, measurementType: row.measurementType, observedValue: row.observedValue, thresholdValue: row.thresholdValue, unit: row.unit, severity: row.severity, status: row.status, triggeredAt: row.triggeredAt, updatedAt: row.updatedAt, location: row.publicLocation ?? "Monitoring area", isDemo: row.isDemo === true })));
}

export async function listPublicEnvironmentalReports(_req: Request, res: Response) {
	const rows = await (await getCollection("EnvironmentalReport")).find({ status: "APPROVED", isPublic: true }).sort({ measurementDate: -1 }).limit(100).toArray();
	return res.json(rows.map((row) => publicEnvironmentalReport(row)));
}

function publicEnvironmentalReport(row: Record<string, any>) {
	return { id: String(row._id), title: row.title, summary: row.publicSummary || row.description, sourceType: row.sourceType, sourceName: row.sourceName, measurementDate: row.measurementDate, location: row.publicLocation || "Environmental monitoring area", qualityStatus: row.qualityStatus, measurementIds: row.measurementIds ?? [], sdgNumbers: row.sdgNumbers ?? [], createdAt: row.createdAt, isDemo: row.isDemo === true };
}

export async function getEnvironmentalImpactMap(_req: Request, res: Response) {
	const [stations, observations, activities, alerts] = await Promise.all([
		(await getCollection("MonitoringStation")).find({ status: "ACTIVE", publicListing: { $ne: false }, "location.coordinates.coordinates": { $type: "array" } }).limit(300).toArray(),
		(await getCollection("EnvironmentalObservation")).find({ status: "VERIFIED", isPublic: true, "location.coordinates.coordinates": { $type: "array" } }).sort({ reviewedAt: -1 }).limit(300).toArray(),
		(await getCollection("environmentalActivities")).find({}).sort({ verifiedAt: -1 }).limit(300).toArray(),
		(await getCollection("EnvironmentalAlert")).find({ isPublic: true, status: { $in: openAlertStatuses } }).limit(200).toArray(),
	]);
	return res.json({ stations: stations.map(publicStation), observations: observations.map((row) => ({ id: String(row._id), title: row.title, type: row.observationType, location: row.publicLocation || "Community area", coordinates: publicCoordinates(row.location?.coordinates?.coordinates), status: row.status, observedAt: row.observedAt ?? row.createdAt, isDemo: row.isDemo === true })), activities: activities.map((row) => ({ id: String(row._id), title: row.title, type: row.type, location: row.location, quantity: row.quantity, unit: row.unit, verifiedAt: row.verifiedAt, sdgNumbers: row.sdgNumbers, isDemo: row.isDemo === true })), alerts: alerts.map((row) => ({ id: String(row._id), stationName: row.stationName, measurementType: row.measurementType, severity: row.severity, location: row.publicLocation || "Monitoring area", triggeredAt: row.triggeredAt, isDemo: row.isDemo === true })) });
}

export async function listAdminStations(_req: Request, res: Response) {
	const rows = await (await getCollection("MonitoringStation")).find({}).sort({ updatedAt: -1 }).limit(500).toArray();
	return res.json(await Promise.all(rows.map(async (row) => {
		const latest = await latestReading(String(row._id));
		return { ...privateStation(row), latestReading: latest ? toApiDocument(latest) : null };
	})));
}

export async function createMonitoringStation(req: Request, res: Response) {
	const stationId = String(req.body.stationId).trim().toUpperCase();
	const stations = await getCollection("MonitoringStation");
	if (await stations.findOne({ stationId })) return res.status(409).json({ error: "Station ID is already registered." });
	if (req.body.dataSourceId && !(await (await getCollection("EnvironmentalDataSource")).findOne({ _id: req.body.dataSourceId, active: true }))) return res.status(400).json({ error: "Choose an active EcoGuard data source." });
	const deviceKey = req.body.monitoringType === "AIR" || req.body.monitoringType === "WATER" || req.body.monitoringType === "WASTE" || req.body.monitoringType === "MULTI" ? randomBytes(32).toString("base64url") : "";
	const now = new Date();
	const coords = req.body.latitude !== undefined && req.body.longitude !== undefined ? { type: "Point", coordinates: [req.body.longitude, req.body.latitude] } : undefined;
	const station = {
		_id: id(), stationId, name: String(req.body.name).trim(), monitoringType: canonicalType(req.body.monitoringType),
		location: { area: String(req.body.area).trim(), city: String(req.body.city ?? "").trim(), state: String(req.body.state ?? "").trim(), country: String(req.body.country ?? "").trim(), ...(coords ? { coordinates: coords } : {}) },
		dataSourceId: req.body.dataSourceId || null, dataSourceName: String(req.body.dataSourceName ?? "Manual monitoring").trim(), sourceType: req.body.sourceType,
		status: req.body.status ?? "ACTIVE", publicListing: req.body.publicListing ?? true, installedAt: validDate(req.body.installedAt) ?? now,
		staleAfterMinutes: req.body.staleAfterMinutes ?? 15, deviceKeyHash: deviceKey ? digest(deviceKey) : undefined,
		createdBy: req.user!.id, createdAt: now, updatedAt: now,
	};
	await stations.insertOne(station);
	await recordAdminAction(req.user!.id, "ECOGUARD_STATION_CREATED", "MONITORING_STATION", String(station._id), `Registered ${station.name}.`);
	return res.status(201).json({ station: privateStation(station), ...(deviceKey ? { deviceKey } : {}) });
}

export async function updateMonitoringStation(req: Request, res: Response) {
	const stations = await getCollection("MonitoringStation");
	const current = await stations.findOne({ _id: req.params.id });
	if (!current) return res.status(404).json({ error: "Monitoring station not found." });
	const update: Record<string, any> = { updatedAt: new Date(), updatedBy: req.user!.id };
	for (const field of ["name", "monitoringType", "status", "publicListing", "dataSourceId", "dataSourceName", "staleAfterMinutes"] as const) if (req.body[field] !== undefined) update[field] = req.body[field];
	if (req.body.active !== undefined) update.status = req.body.active ? "ACTIVE" : "INACTIVE";
	if (req.body.stationId !== undefined) update.stationId = String(req.body.stationId).trim().toUpperCase();
	if (req.body.installedAt !== undefined) update.installedAt = validDate(req.body.installedAt);
	if (["area", "city", "state", "country", "latitude", "longitude"].some((field) => req.body[field] !== undefined)) {
		const previous = current.location ?? {};
		const longitude = req.body.longitude ?? previous.coordinates?.coordinates?.[0];
		const latitude = req.body.latitude ?? previous.coordinates?.coordinates?.[1];
		update.location = { area: req.body.area ?? previous.area ?? "", city: req.body.city ?? previous.city ?? "", state: req.body.state ?? previous.state ?? "", country: req.body.country ?? previous.country ?? "", ...(Number.isFinite(longitude) && Number.isFinite(latitude) ? { coordinates: { type: "Point", coordinates: [longitude, latitude] } } : {}) };
	}
	const saved = await stations.findOneAndUpdate({ _id: current._id }, { $set: update }, { returnDocument: "after", includeResultMetadata: false });
	await recordAdminAction(req.user!.id, "ECOGUARD_STATION_UPDATED", "MONITORING_STATION", String(current._id), `Updated ${String(saved?.name ?? current.name)}.`);
	return res.json(privateStation(saved ?? { ...current, ...update }));
}

export async function rotateStationDeviceKey(req: Request, res: Response) {
	const deviceKey = randomBytes(32).toString("base64url");
	const result = await (await getCollection("MonitoringStation")).findOneAndUpdate({ _id: req.params.id }, { $set: { deviceKeyHash: digest(deviceKey), updatedAt: new Date(), updatedBy: req.user!.id } }, { returnDocument: "after", includeResultMetadata: false });
	if (!result) return res.status(404).json({ error: "Monitoring station not found." });
	await recordAdminAction(req.user!.id, "ECOGUARD_DEVICE_KEY_ROTATED", "MONITORING_STATION", String(result._id), `Rotated the device credential for ${String(result.name)}.`);
	return res.json({ station: privateStation(result), deviceKey });
}

export async function createManualReading(req: Request, res: Response) {
	const station = await (await getCollection("MonitoringStation")).findOne({ _id: req.body.stationId, status: "ACTIVE" });
	if (!station) return res.status(404).json({ error: "Active monitoring station not found." });
	const result = await insertReading(station, { ...req.body, sourceName: req.body.sourceName || station.dataSourceName }, "MANUAL", req);
	if ("error" in result) return res.status(400).json({ error: result.error });
	if ("conflict" in result) return res.status(409).json({ error: "This source event has already been recorded." });
	await recordAdminAction(req.user!.id, "ECOGUARD_READING_RECORDED", "ENVIRONMENTAL_READING", String(result.reading._id), `${result.reading.measurementType} ${result.reading.value} ${result.reading.unit}.`);
	const io = req.app.get("io") as { emit?: (event: string, payload: unknown) => void } | undefined;
	io?.emit?.("ecoguard:reading-updated", { stationId: String(station._id), measurementType: result.reading.measurementType });
	return res.status(201).json(toApiDocument(result.reading));
}

export async function ingestDeviceReading(req: Request, res: Response) {
	const key = String(req.header("x-device-key") ?? "");
	if (key.length < 32) return res.status(401).json({ error: "Valid monitoring device credentials are required." });
	const station = await (await getCollection("MonitoringStation")).findOne({ deviceKeyHash: digest(key), status: "ACTIVE" });
	if (!station) return res.status(401).json({ error: "Monitoring device credentials are invalid or disabled." });
	const result = await insertReading(station, req.body, "DEVICE", req);
	if ("error" in result) return res.status(400).json({ error: result.error });
	if ("conflict" in result) return res.status(409).json({ error: "This device event has already been ingested." });
	const io = req.app.get("io") as { to?: (room: string) => { emit: (event: string, payload: unknown) => void } } | undefined;
	io?.to?.("role:ADMIN").emit("ecoguard:reading-updated", { stationId: String(station._id), measurementType: result.reading.measurementType });
	return res.status(201).json({ accepted: true, readingId: String(result.reading._id), qualityStatus: result.reading.qualityStatus });
}

export async function heartbeatDevice(req: Request, res: Response) {
	const key = String(req.header("x-device-key") ?? "");
	if (key.length < 32) return res.status(401).json({ error: "Valid monitoring device credentials are required." });
	const station = await (await getCollection("MonitoringStation")).findOneAndUpdate({ deviceKeyHash: digest(key), status: "ACTIVE" }, { $set: { lastHeartbeatAt: new Date(), updatedAt: new Date() } }, { returnDocument: "after", includeResultMetadata: false });
	if (!station) return res.status(401).json({ error: "Monitoring device credentials are invalid or disabled." });
	const io = req.app.get("io") as { emit?: (event: string, payload: unknown) => void } | undefined;
	io?.emit?.("ecoguard:station-online", { stationId: String(station._id) });
	return res.json({ accepted: true, stationId: station.stationId, receivedAt: station.lastHeartbeatAt });
}

export async function listAdminReadings(req: Request, res: Response) {
	const filter: Record<string, unknown> = {};
	for (const field of ["stationId", "measurementType", "qualityStatus", "monitoringType", "sourceType"] as const) if (typeof req.query[field] === "string" && req.query[field] !== "ALL") filter[field] = field === "measurementType" || field === "monitoringType" || field === "qualityStatus" || field === "sourceType" ? String(req.query[field]).toUpperCase() : req.query[field];
	const pagination = getApiPagination(req);
	const collection = await getCollection("EnvironmentalReading");
	const query = collection.find(filter).sort({ observedAt: -1 });
	if (pagination.enabled) query.skip(pagination.skip).limit(pagination.limit); else query.limit(100);
	const rows = await query.toArray();
	if (pagination.enabled) setApiPaginationTotal(req, res, await collection.countDocuments(filter));
	return res.json(rows.map(toApiDocument));
}

export async function reviewReadingQuality(req: Request, res: Response) {
	const status = req.body.qualityStatus as QualityStatus;
	const reading = await (await getCollection("EnvironmentalReading")).findOneAndUpdate({ _id: req.params.id }, { $set: { qualityStatus: status, qualityNote: req.body.qualityNote ?? "", reviewedBy: req.user!.id, reviewedAt: new Date() } }, { returnDocument: "after", includeResultMetadata: false });
	if (!reading) return res.status(404).json({ error: "Environmental reading not found." });
	await recordAdminAction(req.user!.id, "ECOGUARD_READING_QUALITY_REVIEWED", "ENVIRONMENTAL_READING", String(reading._id), `Marked reading ${status.toLowerCase()}.`);
	const station = await (await getCollection("MonitoringStation")).findOne({ _id: reading.stationId });
	if (station && status === "VALID") await processReading(station, reading, req);
	return res.json(toApiDocument(reading));
}

export async function listThresholds(_req: Request, res: Response) {
	return res.json((await (await getCollection("EnvironmentalThreshold")).find({}).sort({ measurementType: 1 }).toArray()).map(toApiDocument));
}

export async function saveThreshold(req: Request, res: Response) {
	const stationId = req.body.stationId || null;
	if (stationId && !(await (await getCollection("MonitoringStation")).findOne({ _id: stationId }))) return res.status(404).json({ error: "Monitoring station not found." });
	const threshold = { _id: id(), stationId, measurementType: req.body.measurementType, comparison: req.body.comparison, value: req.body.value, ...(req.body.comparison === "OUTSIDE_RANGE" ? { maxValue: req.body.maxValue } : {}), severity: req.body.severity, hysteresisPercent: req.body.hysteresisPercent ?? 5, cooldownMinutes: req.body.cooldownMinutes ?? 30, active: req.body.active ?? true, jurisdiction: req.body.jurisdiction ?? "SustainX configured threshold", createdBy: req.user!.id, createdAt: new Date(), updatedAt: new Date() };
	await (await getCollection("EnvironmentalThreshold")).insertOne(threshold);
	await recordAdminAction(req.user!.id, "ECOGUARD_THRESHOLD_CREATED", "ENVIRONMENTAL_THRESHOLD", String(threshold._id), `Configured ${threshold.measurementType} alert threshold.`);
	return res.status(201).json(toApiDocument(threshold));
}

export async function updateThreshold(req: Request, res: Response) {
	const update: Record<string, unknown> = { ...req.body, updatedAt: new Date(), updatedBy: req.user!.id };
	const saved = await (await getCollection("EnvironmentalThreshold")).findOneAndUpdate({ _id: req.params.id }, { $set: update }, { returnDocument: "after", includeResultMetadata: false });
	if (!saved) return res.status(404).json({ error: "Environmental threshold not found." });
	await recordAdminAction(req.user!.id, "ECOGUARD_THRESHOLD_UPDATED", "ENVIRONMENTAL_THRESHOLD", String(saved._id), `Updated ${String(saved.measurementType)} alert threshold.`);
	return res.json(toApiDocument(saved));
}

export async function listAdminAlerts(req: Request, res: Response) {
	const filter: Record<string, unknown> = {};
	if (typeof req.query.status === "string" && req.query.status !== "ALL") filter.status = req.query.status.toUpperCase();
	if (typeof req.query.severity === "string" && req.query.severity !== "ALL") filter.severity = req.query.severity.toUpperCase();
	const rows = await (await getCollection("EnvironmentalAlert")).find(filter).sort({ triggeredAt: -1 }).limit(500).toArray();
	return res.json(rows.map(toApiDocument));
}

export async function updateEnvironmentalAlert(req: Request, res: Response) {
	const status = String(req.body.status).toUpperCase();
	const resolutionNotes = String(req.body.resolutionNotes ?? "").trim();
	if (["RESOLVED", "DISMISSED"].includes(status) && resolutionNotes.length < 5) return res.status(400).json({ error: "Add resolution notes or a dismissal reason." });
	const alerts = await getCollection("EnvironmentalAlert");
	const current = await alerts.findOne({ _id: req.params.id });
	if (!current) return res.status(404).json({ error: "Environmental alert not found." });
	const terminal = ["RESOLVED", "DISMISSED"].includes(status);
	const now = new Date();
	const update = { $set: { status, resolutionNotes, isPublic: req.body.isPublic ?? current.isPublic ?? false, publicLocation: req.body.publicLocation ?? current.publicLocation ?? "", assignedAdminId: req.body.assignedAdminId ?? req.user!.id, updatedAt: now, ...(status === "ACKNOWLEDGED" ? { acknowledgedBy: req.user!.id, acknowledgedAt: now } : {}), ...(status === "RESOLVED" ? { resolvedBy: req.user!.id, resolvedAt: now } : {}), ...(status === "DISMISSED" ? { dismissedBy: req.user!.id, dismissedAt: now } : {}) } as Record<string, unknown>, ...(terminal ? { $unset: { openKey: "" } } : {}) };
	const updated = await alerts.findOneAndUpdate({ _id: current._id, status: current.status }, update, { returnDocument: "after", includeResultMetadata: false });
	if (!updated) return res.status(409).json({ error: "Alert changed while being reviewed. Reload and try again." });
	await recordAdminAction(req.user!.id, `ECOGUARD_ALERT_${status}`, "ENVIRONMENTAL_ALERT", String(updated._id), resolutionNotes || `Updated alert to ${status}.`);
	const io = req.app.get("io") as { emit?: (event: string, payload: unknown) => void } | undefined;
	io?.emit?.("ecoguard:alert-updated", { alertId: String(updated._id), status });
	return res.json(toApiDocument(updated));
}

function observationOwnerView(row: Record<string, any>) {
	const coordinates = row.location?.coordinates?.coordinates;
	const { location, submittedBy: _owner, evidenceUrls, ...fields } = row;
	return { ...toApiDocument(fields), location: { area: location?.area ?? "", city: location?.city ?? "", ...(Array.isArray(coordinates) ? { coordinates: { latitude: coordinates[1], longitude: coordinates[0] } } : {}) }, evidenceUrls: evidenceUrls ?? [] };
}
function publicObservationView(row: Record<string, any>) {
	return { id: String(row._id), title: row.title, description: row.publicSummary || row.description, observationType: row.observationType, location: row.publicLocation || row.location?.area || "Community area", sdgNumbers: row.sdgNumbers ?? [], status: row.status, observedAt: row.observedAt ?? row.createdAt, relatedProjectId: row.relatedProjectId, relatedChallengeId: row.relatedChallengeId, communityReportId: row.communityReportId, isDemo: row.isDemo === true };
}

export async function createEnvironmentalObservation(req: Request, res: Response) {
	const recent = await (await getCollection("EnvironmentalObservation")).countDocuments({ submittedBy: req.user!.id, createdAt: { $gte: new Date(Date.now() - 60 * 60_000) } });
	if (recent >= 5) return res.status(429).json({ error: "You have submitted several observations recently. Try again later." });
	const evidenceUrls = [...new Set(req.body.evidenceUrls ?? [])];
	if (evidenceUrls.length) {
		const count = await (await getCollection("Media")).countDocuments({ userId: req.user!.id, url: { $in: evidenceUrls } });
		if (count !== evidenceUrls.length) return res.status(400).json({ error: "Evidence must be uploaded through the verified SustainX image upload flow." });
	}
	const coordinates = req.body.latitude !== undefined ? { type: "Point", coordinates: [req.body.longitude, req.body.latitude] } : undefined;
	const now = new Date();
	const submitter = await (await getCollection("User")).findOne({ _id: req.user!.id }, { projection: { isDemo: 1 } });
	const row = { _id: id(), title: String(req.body.title).trim(), description: String(req.body.description).trim(), observationType: req.body.observationType, location: { area: String(req.body.area).trim(), city: String(req.body.city ?? "").trim(), ...(coordinates ? { coordinates } : {}) }, publicLocation: "", sdgNumbers: [...new Set(req.body.sdgNumbers ?? [])], evidenceUrls, submittedBy: req.user!.id, ...(submitter?.isDemo === true ? { isDemo: true } : {}), status: "PENDING_REVIEW", isPublic: false, relatedProjectId: null, relatedChallengeId: null, communityReportId: null, observedAt: validDate(req.body.observedAt) ?? now, createdAt: now, updatedAt: now };
	await (await getCollection("EnvironmentalObservation")).insertOne(row);
	const admins = await (await getCollection("User")).find({ role: "ADMIN", status: "ACTIVE" }, { projection: { _id: 1 } }).toArray();
	if (admins.length) await (await getCollection("Notification")).insertMany(admins.map((admin) => ({ _id: id(), userId: String(admin._id), title: "Environmental observation submitted", message: "A student submitted an EcoGuard observation for review.", read: false, ...(row.isDemo ? { isDemo: true } : {}), createdAt: now })));
	const io = req.app.get("io") as { to?: (room: string) => { emit: (event: string, payload: unknown) => void } } | undefined;
	io?.to?.("role:ADMIN").emit("ecoguard:observation-submitted", { observationId: String(row._id) });
	return res.status(201).json(observationOwnerView(row));
}

export async function listMyEnvironmentalObservations(req: Request, res: Response) {
	const filter: Record<string, unknown> = { submittedBy: req.user!.id };
	if (typeof req.query.status === "string" && req.query.status !== "ALL") filter.status = req.query.status.toUpperCase();
	const pagination = getApiPagination(req);
	const collection = await getCollection("EnvironmentalObservation");
	const query = collection.find(filter).sort({ createdAt: -1 });
	if (pagination.enabled) query.skip(pagination.skip).limit(pagination.limit); else query.limit(100);
	const rows = await query.toArray();
	if (pagination.enabled) setApiPaginationTotal(req, res, await collection.countDocuments(filter));
	return res.json(rows.map(observationOwnerView));
}

export async function listAdminEnvironmentalObservations(req: Request, res: Response) {
	const filter: Record<string, unknown> = {};
	if (typeof req.query.status === "string" && req.query.status !== "ALL") filter.status = req.query.status.toUpperCase();
	const pagination = getApiPagination(req);
	const collection = await getCollection("EnvironmentalObservation");
	const query = collection.find(filter).sort({ createdAt: -1 });
	if (pagination.enabled) query.skip(pagination.skip).limit(pagination.limit); else query.limit(100);
	const rows = await query.toArray();
	if (pagination.enabled) setApiPaginationTotal(req, res, await collection.countDocuments(filter));
	const users = rows.length ? await (await getCollection("User")).find({ _id: { $in: rows.map((row) => String(row.submittedBy)) } }, { projection: { name: 1, email: 1 } }).toArray() : [];
	const byId = new Map(users.map((user) => [String(user._id), user]));
	return res.json(rows.map((row) => ({ ...observationOwnerView(row), submittedBy: String(row.submittedBy), studentName: byId.get(String(row.submittedBy))?.name ?? "Student", studentEmail: byId.get(String(row.submittedBy))?.email ?? "" })));
}

export async function getEnvironmentalObservation(req: Request, res: Response) {
	const row = await (await getCollection("EnvironmentalObservation")).findOne({ _id: req.params.id });
	if (!row) return res.status(404).json({ error: "Environmental observation not found." });
	if (row.submittedBy === req.user!.id) return res.json(observationOwnerView(row));
	if (req.user!.role === "ADMIN") return res.json({ ...observationOwnerView(row), submittedBy: row.submittedBy });
	if (row.status !== "VERIFIED" || !row.isPublic) return res.status(404).json({ error: "Environmental observation not found." });
	return res.json(publicObservationView(row));
}

export async function reviewEnvironmentalObservation(req: Request, res: Response) {
	const observations = await getCollection("EnvironmentalObservation");
	const current = await observations.findOne({ _id: req.params.id });
	if (!current) return res.status(404).json({ error: "Environmental observation not found." });
	const status = String(req.body.status).toUpperCase();
	const transitions: Record<string, string[]> = { PENDING_REVIEW: ["ACCEPTED", "INVESTIGATING", "REJECTED"], ACCEPTED: ["INVESTIGATING", "VERIFIED", "REJECTED"], INVESTIGATING: ["ACCEPTED", "VERIFIED", "REJECTED"] };
	if (!transitions[current.status]?.includes(status)) return res.status(409).json({ error: `An observation cannot move from ${current.status} to ${status}.` });
	const reviewComment = String(req.body.reviewComment).trim();
	const related = { communityReportId: req.body.communityReportId ?? current.communityReportId ?? null, relatedProjectId: req.body.relatedProjectId ?? current.relatedProjectId ?? null, relatedChallengeId: req.body.relatedChallengeId ?? current.relatedChallengeId ?? null };
	if (related.communityReportId && !(await (await getCollection("CommunityReport")).findOne({ _id: related.communityReportId, status: { $in: ["APPROVED", "UNDER_INVESTIGATION", "RESOLVED"] } }))) return res.status(400).json({ error: "Choose a public community report." });
	if (related.relatedProjectId && !(await (await getCollection("Project")).findOne({ _id: related.relatedProjectId, status: { $in: ["PUBLISHED", "ACTIVE", "COMPLETED"] }, visibility: { $ne: "PRIVATE" } }))) return res.status(400).json({ error: "Choose a public project." });
	if (related.relatedChallengeId && !(await (await getCollection("Challenge")).findOne({ _id: related.relatedChallengeId, status: { $in: ["ACTIVE", "PUBLISHED"] } }))) return res.status(400).json({ error: "Choose a published challenge." });
	const now = new Date();
	const update = { status, reviewComment, reviewedBy: req.user!.id, reviewedAt: now, publicSummary: String(req.body.publicSummary ?? "").trim(), publicLocation: String(req.body.publicLocation ?? "").trim(), isPublic: status === "VERIFIED" && req.body.isPublic === true, ...related, updatedAt: now };
	const matched = await observations.updateOne({ _id: current._id, status: current.status }, { $set: update, $push: { reviewHistory: { status, reviewerId: req.user!.id, note: reviewComment, createdAt: now } } } as any);
	if (!matched.matchedCount) return res.status(409).json({ error: "Observation changed while being reviewed." });
	const result = await observations.findOne({ _id: current._id });
	if (!result) return res.status(409).json({ error: "Observation changed while being reviewed." });
	await recordAdminAction(req.user!.id, `ECOGUARD_OBSERVATION_${status}`, "ENVIRONMENTAL_OBSERVATION", String(result._id), reviewComment);
	await (await getCollection("Notification")).insertOne({ _id: id(), userId: current.submittedBy, title: "EcoGuard observation reviewed", message: reviewComment, read: false, ...(current.isDemo === true ? { isDemo: true } : {}), createdAt: now });
	const io = req.app.get("io") as { to?: (room: string) => { emit: (event: string, payload: unknown) => void }; emit?: (event: string, payload: unknown) => void } | undefined;
	io?.to?.(`user:${current.submittedBy}`).emit("ecoguard:observation-reviewed", { observationId: String(result._id), status });
	if (result.isPublic) io?.emit?.("ecoguard:observation-reviewed", { observationId: String(result._id), status });
	return res.json({ ...observationOwnerView(result), pointsAwarded: 0 });
}

export async function listDataSources(_req: Request, res: Response) {
	const rows = await (await getCollection("EnvironmentalDataSource")).find({}).sort({ createdAt: -1 }).limit(300).toArray();
	return res.json(rows.map((row) => ({ ...toApiDocument(row), credentialConfigured: Boolean(row.credentialCiphertext), credentialCiphertext: undefined })));
}

function encryptSourceSecret(secret: string) {
	const keyText = process.env.ECOGUARD_ENCRYPTION_KEY ?? "";
	if (keyText.length < 32) return null;
	const key = createHash("sha256").update(keyText).digest();
	const iv = randomBytes(12);
	const cipher = createCipheriv("aes-256-gcm", key, iv);
	const ciphertext = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
	return { iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), ciphertext: ciphertext.toString("base64") };
}

export async function createDataSource(req: Request, res: Response) {
	let encrypted: ReturnType<typeof encryptSourceSecret> = null;
	if (req.body.credential) {
		encrypted = encryptSourceSecret(String(req.body.credential));
		if (!encrypted) return res.status(503).json({ error: "Set ECOGUARD_ENCRYPTION_KEY before storing provider credentials." });
	}
	const now = new Date();
	const source = { _id: id(), name: String(req.body.name).trim(), sourceType: req.body.sourceType, provider: String(req.body.provider ?? "").trim(), baseUrl: String(req.body.baseUrl ?? "").trim(), credentialCiphertext: encrypted, active: req.body.active ?? true, syncStatus: req.body.active === false ? "DISABLED" : "MANUAL", lastSyncAt: null, createdBy: req.user!.id, createdAt: now, updatedAt: now };
	try { await (await getCollection("EnvironmentalDataSource")).insertOne(source); }
	catch (error) { if ((error as { code?: number }).code === 11000) return res.status(409).json({ error: "A data source with this name already exists." }); throw error; }
	await recordAdminAction(req.user!.id, "ECOGUARD_DATA_SOURCE_CREATED", "ENVIRONMENTAL_DATA_SOURCE", String(source._id), `Registered ${source.name}.`);
	const { credentialCiphertext: _secret, ...safe } = source;
	return res.status(201).json({ ...toApiDocument(safe), credentialConfigured: Boolean(encrypted) });
}

export async function updateDataSource(req: Request, res: Response) {
	const update: Record<string, unknown> = { updatedAt: new Date(), updatedBy: req.user!.id, ...(req.body.active !== undefined ? { active: req.body.active, syncStatus: req.body.active ? "MANUAL" : "DISABLED" } : {}) };
	if (req.body.credential) {
		const encrypted = encryptSourceSecret(String(req.body.credential));
		if (!encrypted) return res.status(503).json({ error: "Set ECOGUARD_ENCRYPTION_KEY before storing provider credentials." });
		update.credentialCiphertext = encrypted;
	}
	const row = await (await getCollection("EnvironmentalDataSource")).findOneAndUpdate({ _id: req.params.id }, { $set: update }, { returnDocument: "after", includeResultMetadata: false });
	if (!row) return res.status(404).json({ error: "Environmental data source not found." });
	await recordAdminAction(req.user!.id, "ECOGUARD_DATA_SOURCE_UPDATED", "ENVIRONMENTAL_DATA_SOURCE", String(row._id), `Updated ${String(row.name)}.`);
	const { credentialCiphertext: _secret, ...safe } = row;
	return res.json({ ...toApiDocument(safe), credentialConfigured: Boolean(row.credentialCiphertext) });
}

export async function listEnvironmentalSettings(_req: Request, res: Response) {
	const settings = await (await getCollection("EcoGuardSettings")).findOne({ _id: "global" });
	return res.json({ staleAfterMinutes: settings?.staleAfterMinutes ?? 15, defaultCooldownMinutes: settings?.defaultCooldownMinutes ?? 30, publicCoordinatePrecision: 2, retentionDays: settings?.retentionDays ?? 365 });
}

export async function updateEnvironmentalSettings(req: Request, res: Response) {
	const settings = { _id: "global", staleAfterMinutes: req.body.staleAfterMinutes, defaultCooldownMinutes: req.body.defaultCooldownMinutes, retentionDays: req.body.retentionDays, updatedBy: req.user!.id, updatedAt: new Date() };
	await (await getCollection("EcoGuardSettings")).updateOne({ _id: "global" }, { $set: settings }, { upsert: true });
	await recordAdminAction(req.user!.id, "ECOGUARD_SETTINGS_UPDATED", "ECOGUARD_SETTINGS", "global", "Updated EcoGuard settings.");
	return res.json({ staleAfterMinutes: settings.staleAfterMinutes, defaultCooldownMinutes: settings.defaultCooldownMinutes, retentionDays: settings.retentionDays, publicCoordinatePrecision: 2 });
}

export async function listAdminEnvironmentalReports(_req: Request, res: Response) {
	return res.json((await (await getCollection("EnvironmentalReport")).find({}).sort({ updatedAt: -1 }).limit(300).toArray()).map(toApiDocument));
}

export async function createEnvironmentalReport(req: Request, res: Response) {
	const now = new Date();
	const measurementIds = [...new Set(req.body.measurementIds ?? [])];
	const observationIds = [...new Set(req.body.observationIds ?? [])];
	const creator = await (await getCollection("User")).findOne({ _id: req.user!.id }, { projection: { isDemo: 1 } });
	if (measurementIds.length && (await (await getCollection("EnvironmentalReading")).countDocuments({ _id: { $in: measurementIds } })) !== measurementIds.length) return res.status(400).json({ error: "One or more measurement records do not exist." });
	if (observationIds.length && (await (await getCollection("EnvironmentalObservation")).countDocuments({ _id: { $in: observationIds } })) !== observationIds.length) return res.status(400).json({ error: "One or more observation records do not exist." });
	const report = { _id: id(), title: String(req.body.title).trim(), description: String(req.body.description).trim(), publicSummary: String(req.body.publicSummary ?? "").trim(), sourceType: req.body.sourceType, sourceName: String(req.body.sourceName).trim(), stationId: req.body.stationId || null, measurementIds, observationIds, measurementDate: validDate(req.body.measurementDate) ?? now, location: String(req.body.location).trim(), publicLocation: String(req.body.publicLocation ?? "").trim(), qualityStatus: req.body.qualityStatus ?? "PROVISIONAL", sdgNumbers: [...new Set(req.body.sdgNumbers ?? [])], status: req.body.status ?? "DRAFT", isPublic: false, createdBy: req.user!.id, ...(creator?.isDemo === true ? { isDemo: true } : {}), createdAt: now, updatedAt: now };
	await (await getCollection("EnvironmentalReport")).insertOne(report);
	await recordAdminAction(req.user!.id, "ECOGUARD_REPORT_CREATED", "ENVIRONMENTAL_REPORT", String(report._id), `Created ${report.title}.`);
	return res.status(201).json(toApiDocument(report));
}

export async function updateEnvironmentalReport(req: Request, res: Response) {
	const update: Record<string, any> = { updatedAt: new Date(), updatedBy: req.user!.id };
	for (const field of ["title", "description", "publicSummary", "sourceType", "sourceName", "location", "publicLocation", "qualityStatus", "sdgNumbers", "status", "isPublic", "measurementIds", "observationIds", "stationId"] as const) if (req.body[field] !== undefined) update[field] = req.body[field];
	if (req.body.measurementDate !== undefined) update.measurementDate = validDate(req.body.measurementDate);
	if (update.status === "APPROVED" && (!String(update.publicSummary ?? "").trim() || !String(update.publicLocation ?? "").trim())) return res.status(400).json({ error: "Add a public summary and generalized public location before approving this report." });
	const row = await (await getCollection("EnvironmentalReport")).findOneAndUpdate({ _id: req.params.id }, { $set: update }, { returnDocument: "after", includeResultMetadata: false });
	if (!row) return res.status(404).json({ error: "Environmental report not found." });
	await recordAdminAction(req.user!.id, "ECOGUARD_REPORT_UPDATED", "ENVIRONMENTAL_REPORT", String(row._id), `${String(row.title)}: ${String(row.status)}.`);
	return res.json(toApiDocument(row));
}

export async function listObservationsPublic(_req: Request, res: Response) {
	const rows = await (await getCollection("EnvironmentalObservation")).find({ status: "VERIFIED", isPublic: true }).sort({ reviewedAt: -1 }).limit(100).toArray();
	return res.json(rows.map(publicObservationView));
}
