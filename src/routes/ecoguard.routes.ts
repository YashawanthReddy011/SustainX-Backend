import { Router } from "express";
import { z } from "zod";
import { auth, requireRole } from "../middleware/auth";
import { validate } from "../middleware/validate";
import {
  createDataSource,
  createEnvironmentalObservation,
  createEnvironmentalReport,
  createManualReading,
  createMonitoringStation,
  getEnvironmentalImpactMap,
  getEcoGuardOverview,
  getStationReadings,
  heartbeatDevice,
  ingestDeviceReading,
  listAdminAlerts,
  listAdminEnvironmentalObservations,
  listAdminEnvironmentalReports,
  listAdminReadings,
  listAdminStations,
  listAirQuality,
  listDataSources,
  listEnvironmentalSettings,
  listMyEnvironmentalObservations,
  listObservationsPublic,
  listPublicAlerts,
  listPublicEnvironmentalReports,
  listPublicStations,
  listThresholds,
  listWaterQuality,
  listWasteMonitoring,
  reviewEnvironmentalObservation,
  reviewReadingQuality,
  rotateStationDeviceKey,
  saveThreshold,
  updateDataSource,
  updateEnvironmentalAlert,
  updateEnvironmentalReport,
  updateEnvironmentalSettings,
  updateMonitoringStation,
  updateThreshold,
} from "../controllers/ecoguardMonitoring.controller";

const router = Router();
const monitoringType = z.enum(["AIR", "WATER", "WASTE", "MULTI"]);
const qualityStatus = z.enum(["VALID", "PROVISIONAL", "SUSPECT", "INVALID"]);

router.get("/ecoguard/overview", getEcoGuardOverview);
router.get("/ecoguard/air-quality", listAirQuality);
router.get("/ecoguard/water-quality", listWaterQuality);
router.get("/ecoguard/waste", listWasteMonitoring);
router.get("/ecoguard/stations", listPublicStations);
router.get("/ecoguard/readings/:stationId", getStationReadings);
router.get("/ecoguard/alerts", listPublicAlerts);
router.get("/ecoguard/impact-map", getEnvironmentalImpactMap);
router.get("/ecoguard/reports", listPublicEnvironmentalReports);
router.get("/ecoguard/observations", listObservationsPublic);

router.post("/ecoguard/observations", auth, validate(z.object({
  title: z.string().trim().min(3).max(120),
  description: z.string().trim().min(20).max(2000),
  observationType: z.enum(["AIR", "WATER", "WASTE", "NOISE", "GREEN_COVER", "OTHER"]),
  area: z.string().trim().min(2).max(180),
  city: z.string().trim().max(100).optional(),
  latitude: z.number().min(-90).max(90).optional(),
  longitude: z.number().min(-180).max(180).optional(),
  evidenceUrls: z.array(z.string().url()).max(6).optional(),
  sdgNumbers: z.array(z.number().int().min(1).max(17)).max(17).optional(),
  observedAt: z.string().datetime().optional(),
})), createEnvironmentalObservation);
router.get("/ecoguard/observations/my", auth, listMyEnvironmentalObservations);

router.get("/admin/ecoguard/overview", auth, requireRole("ADMIN"), getEcoGuardOverview);
router.get("/admin/ecoguard/stations", auth, requireRole("ADMIN"), listAdminStations);
router.post("/admin/ecoguard/stations", auth, requireRole("ADMIN"), validate(z.object({
  stationId: z.string().trim().min(2).max(100),
  name: z.string().trim().min(2).max(180),
  monitoringType,
  area: z.string().trim().min(2).max(180),
  city: z.string().trim().max(100).optional(),
  state: z.string().trim().max(100).optional(),
  country: z.string().trim().max(100).optional(),
  latitude: z.number().min(-90).max(90).optional(),
  longitude: z.number().min(-180).max(180).optional(),
  dataSourceId: z.string().trim().optional(),
  dataSourceName: z.string().trim().max(180).optional(),
  sourceType: z.enum(["IOT", "MANUAL", "EXTERNAL_API"]).optional(),
  status: z.enum(["ACTIVE", "INACTIVE", "MAINTENANCE"]).optional(),
  publicListing: z.boolean().optional(),
  installedAt: z.string().datetime().optional(),
  staleAfterMinutes: z.number().int().positive().max(10080).optional(),
})), createMonitoringStation);
router.put("/admin/ecoguard/stations/:id", auth, requireRole("ADMIN"), updateMonitoringStation);
router.patch("/admin/ecoguard/stations/:id/status", auth, requireRole("ADMIN"), validate(z.union([
  z.object({ status: z.enum(["ACTIVE", "INACTIVE", "MAINTENANCE"]) }),
  z.object({ active: z.boolean() }),
])), updateMonitoringStation);
router.post("/admin/ecoguard/stations/:id/rotate-device-key", auth, requireRole("ADMIN"), rotateStationDeviceKey);

router.get("/admin/ecoguard/readings", auth, requireRole("ADMIN"), listAdminReadings);
router.post("/admin/ecoguard/readings/manual", auth, requireRole("ADMIN"), validate(z.object({
  stationId: z.string().trim().min(1),
  measurementType: z.string().trim().min(1).max(40),
  value: z.number().finite(),
  unit: z.string().trim().min(1).max(30),
  observedAt: z.string().datetime(),
  qualityStatus: qualityStatus.optional(),
  qualityNote: z.string().trim().max(500).optional(),
  sourceName: z.string().trim().max(180).optional(),
  sourceId: z.string().trim().max(180).optional(),
  eventId: z.string().trim().max(160).optional(),
  method: z.string().trim().max(500).optional(),
})), createManualReading);
router.patch("/admin/ecoguard/readings/:id/quality", auth, requireRole("ADMIN"), validate(z.object({
  qualityStatus,
  qualityNote: z.string().trim().max(500).optional(),
})), reviewReadingQuality);

router.get("/admin/ecoguard/observations", auth, requireRole("ADMIN"), listAdminEnvironmentalObservations);
router.patch("/admin/ecoguard/observations/:id/review", auth, requireRole("ADMIN"), validate(z.object({
  status: z.enum(["ACCEPTED", "INVESTIGATING", "VERIFIED", "REJECTED"]),
  reviewComment: z.string().trim().min(5).max(1000),
  publicSummary: z.string().trim().max(1000).optional(),
  publicLocation: z.string().trim().max(180).optional(),
  isPublic: z.boolean().optional(),
  communityReportId: z.string().trim().optional(),
  relatedProjectId: z.string().trim().optional(),
  relatedChallengeId: z.string().trim().optional(),
})), reviewEnvironmentalObservation);

router.get("/admin/ecoguard/alerts", auth, requireRole("ADMIN"), listAdminAlerts);
router.patch("/admin/ecoguard/alerts/:id", auth, requireRole("ADMIN"), validate(z.object({
  status: z.enum(["ACTIVE", "ACKNOWLEDGED", "INVESTIGATING", "RESOLVED", "DISMISSED"]),
  resolutionNotes: z.string().trim().max(1000).optional(),
  isPublic: z.boolean().optional(),
  publicLocation: z.string().trim().max(180).optional(),
  assignedAdminId: z.string().trim().optional(),
})), updateEnvironmentalAlert);

router.get("/admin/ecoguard/thresholds", auth, requireRole("ADMIN"), listThresholds);
router.post("/admin/ecoguard/thresholds", auth, requireRole("ADMIN"), validate(z.object({
  stationId: z.string().trim().optional(),
  measurementType: z.string().trim().min(1).max(40),
  comparison: z.enum(["GT", "LT", "OUTSIDE_RANGE"]),
  value: z.number().finite(),
  maxValue: z.number().finite().optional(),
  severity: z.enum(["LOW", "MEDIUM", "HIGH", "CRITICAL"]),
  hysteresisPercent: z.number().min(0).max(50).optional(),
  cooldownMinutes: z.number().int().positive().max(10080).optional(),
  active: z.boolean().optional(),
  jurisdiction: z.string().trim().max(180).optional(),
})), saveThreshold);
router.put("/admin/ecoguard/thresholds/:id", auth, requireRole("ADMIN"), updateThreshold);

router.get("/admin/ecoguard/data-sources", auth, requireRole("ADMIN"), listDataSources);
router.post("/admin/ecoguard/data-sources", auth, requireRole("ADMIN"), validate(z.object({
  name: z.string().trim().min(2).max(180),
  sourceType: z.enum(["IOT", "EXTERNAL_API", "MANUAL"]),
  provider: z.string().trim().max(180).optional(),
  baseUrl: z.string().url().optional().or(z.literal("")),
  credential: z.string().trim().max(4000).optional(),
  active: z.boolean().optional(),
})), createDataSource);
router.patch("/admin/ecoguard/data-sources/:id", auth, requireRole("ADMIN"), updateDataSource);

router.get("/admin/ecoguard/settings", auth, requireRole("ADMIN"), listEnvironmentalSettings);
router.put("/admin/ecoguard/settings", auth, requireRole("ADMIN"), validate(z.object({
  staleAfterMinutes: z.number().int().positive().max(10080),
  defaultCooldownMinutes: z.number().int().positive().max(10080),
  retentionDays: z.number().int().positive().max(36500),
})), updateEnvironmentalSettings);

router.get("/admin/ecoguard/reports", auth, requireRole("ADMIN"), listAdminEnvironmentalReports);
router.post("/admin/ecoguard/reports", auth, requireRole("ADMIN"), validate(z.object({
  title: z.string().trim().min(3).max(180),
  description: z.string().trim().min(10).max(3000),
  publicSummary: z.string().trim().max(1000).optional(),
  sourceType: z.string().trim().min(2).max(80),
  sourceName: z.string().trim().min(2).max(180),
  stationId: z.string().trim().optional(),
  measurementIds: z.array(z.string()).optional(),
  observationIds: z.array(z.string()).optional(),
  measurementDate: z.string().datetime().optional(),
  location: z.string().trim().min(2).max(180),
  publicLocation: z.string().trim().max(180).optional(),
  qualityStatus,
  sdgNumbers: z.array(z.number().int().min(1).max(17)).optional(),
  status: z.enum(["DRAFT", "PENDING_REVIEW", "APPROVED", "REJECTED"]).optional(),
})), createEnvironmentalReport);
router.patch("/admin/ecoguard/reports/:id", auth, requireRole("ADMIN"), updateEnvironmentalReport);

router.post("/ingestion/readings", validate(z.object({
  measurementType: z.string().trim().min(1).max(40),
  value: z.number().finite(),
  unit: z.string().trim().min(1).max(30),
  observedAt: z.string().datetime(),
  eventId: z.string().trim().min(8).max(160),
  qualityStatus: qualityStatus.optional(),
  qualityNote: z.string().trim().max(500).optional(),
  sourceName: z.string().trim().max(180).optional(),
  sourceId: z.string().trim().max(180).optional(),
  method: z.string().trim().max(500).optional(),
})), ingestDeviceReading);
router.post("/ingestion/heartbeat", heartbeatDevice);

export default router;
