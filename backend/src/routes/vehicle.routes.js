import { Router } from "express"
import { z } from "zod"
import { validate, validateQuery, validateParams } from "../middleware/validate.js"
import { requireAuth, requireRole } from "../middleware/auth.js"
import { uploadPhotos, verifyImageContent } from "../middleware/upload.js"
import * as vehicleController from "../controllers/vehicle.controller.js"
import { MAX_LENGTH } from "../validation/limits.js"

const VEHICLE_TYPES = ["car", "van", "suv", "bike", "scooter", "tuktuk"]

const listQuerySchema = z
    .object({
        type: z.enum(VEHICLE_TYPES).optional(),
        city: z.string().min(1).max(MAX_LENGTH.city).optional(),
        minPrice: z.coerce.number().min(0).optional(),
        maxPrice: z.coerce.number().min(0).optional(),
        page: z.coerce.number().int().positive().optional(),
        limit: z.coerce.number().int().positive().optional(),
    })
    .refine(
        (data) => data.minPrice === undefined || data.maxPrice === undefined || data.minPrice <= data.maxPrice,
        { message: "minPrice must not be greater than maxPrice", path: ["minPrice"] }
    )

const idParamSchema = z.object({
    id: z.string().uuid(),
})

const blockParamsSchema = z.object({
    id: z.string().uuid(),
    blockId: z.string().uuid(),
})

const photoParamsSchema = z.object({
    id: z.string().uuid(),
    photoId: z.string().uuid(),
})

const createBlockSchema = z
    .object({
        startDate: z.string().datetime(),
        endDate: z.string().datetime(),
        reason: z.string().trim().max(MAX_LENGTH.blockReason).optional(),
    })
    .refine((data) => new Date(data.endDate) > new Date(data.startDate), {
        message: "endDate must be after startDate",
        path: ["endDate"],
    })

// Matches numeric(10,2) in the database.
const MAX_PRICE_PER_DAY = 99_999_999.99

// No "photos" here: a photo can only be added by uploading a file to
// POST /vehicles/:id/photos. Unknown fields are stripped by zod.
const createVehicleSchema = z.object({
    type: z.enum(VEHICLE_TYPES),
    make: z.string().trim().min(1).max(MAX_LENGTH.make),
    model: z.string().trim().min(1).max(MAX_LENGTH.model),
    price_per_day: z.number().positive().max(MAX_PRICE_PER_DAY),
    city: z.string().trim().min(1).max(MAX_LENGTH.city),
    description: z.string().max(MAX_LENGTH.description).optional(),
})

const updateVehicleSchema = z
    .object({
        type: z.enum(VEHICLE_TYPES).optional(),
        make: z.string().trim().min(1).max(MAX_LENGTH.make).optional(),
        model: z.string().trim().min(1).max(MAX_LENGTH.model).optional(),
        price_per_day: z.number().positive().max(MAX_PRICE_PER_DAY).optional(),
        city: z.string().trim().min(1).max(MAX_LENGTH.city).optional(),
        description: z.string().max(MAX_LENGTH.description).optional(),
        // Photos are managed only through POST /:id/photos and
        // DELETE /:id/photos/:photoId, which handle the files too.
    })
    .refine((data) => Object.keys(data).length > 0, {
        message: "request body must include at least one field",
    })

const router = Router()

router.get("/facets", vehicleController.facets)
router.get("/", validateQuery(listQuerySchema), vehicleController.list)

router.get(
    "/:id/blocks",
    requireAuth,
    requireRole("host"),
    validateParams(idParamSchema),
    vehicleController.listBlocks
)
router.post(
    "/:id/blocks",
    requireAuth,
    requireRole("host"),
    validateParams(idParamSchema),
    validate(createBlockSchema),
    vehicleController.createBlock
)
router.delete(
    "/:id/blocks/:blockId",
    requireAuth,
    requireRole("host"),
    validateParams(blockParamsSchema),
    vehicleController.deleteBlock
)

router.post(
    "/:id/photos",
    requireAuth,
    requireRole("host"),
    validateParams(idParamSchema),
    uploadPhotos,
    verifyImageContent,
    vehicleController.uploadPhotos
)
router.delete(
    "/:id/photos/:photoId",
    requireAuth,
    requireRole("host"),
    validateParams(photoParamsSchema),
    vehicleController.deletePhoto
)

router.get("/:id", validateParams(idParamSchema), vehicleController.getById)

router.post(
    "/",
    requireAuth,
    requireRole("host"),
    validate(createVehicleSchema),
    vehicleController.create
)
router.patch(
    "/:id",
    requireAuth,
    requireRole("host"),
    validateParams(idParamSchema),
    validate(updateVehicleSchema),
    vehicleController.update
)
router.delete(
    "/:id",
    requireAuth,
    requireRole("host"),
    validateParams(idParamSchema),
    vehicleController.remove
)

export default router
