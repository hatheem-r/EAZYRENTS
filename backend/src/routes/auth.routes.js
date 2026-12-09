import { Router } from "express"
import { z } from "zod"
import { validate } from "../middleware/validate.js"
import * as authController from "../controllers/auth.controller.js"
import { MAX_LENGTH, PASSWORD_MIN_LENGTH, PASSWORD_MAX_BYTES, utf8Bytes } from "../validation/limits.js"

const registerSchema = z.object({
    email: z.string().max(MAX_LENGTH.email).email(),
    password: z
        .string()
        .min(PASSWORD_MIN_LENGTH)
        .refine((value) => utf8Bytes(value) <= PASSWORD_MAX_BYTES, {
            message: `password must be at most ${PASSWORD_MAX_BYTES} bytes`,
        }),
    name: z.string().trim().min(1).max(MAX_LENGTH.name),
    role: z.enum(["host", "renter"]),
})

// Login only caps the size of what it hashes. Rejecting long passwords here
// with a specific message would tell an attacker about the register rules.
const loginSchema = z.object({
    email: z.string().max(MAX_LENGTH.email).email(),
    password: z.string().min(1).max(1024),
})

const router = Router()

router.post("/register", validate(registerSchema), authController.register)
router.post("/login", validate(loginSchema), authController.login)

export default router
