import "dotenv/config"
import { z } from "zod"

// Every environment variable the API reads is validated here, once, at boot.
// A missing or weak value stops the process before it accepts traffic instead
// of failing at the first request that happens to need it.
const envSchema = z.object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
    JWT_SECRET: z.string().min(32, "JWT_SECRET must be at least 32 characters"),
    JWT_EXPIRES_IN: z.string().min(1).default("7d"),
    CORS_ORIGIN: z.string().min(1).default("http://localhost:5173"),
    // Number of reverse proxies in front of the API (load balancer, CDN, ...).
    // Express uses it to read the real client IP from X-Forwarded-For, which the
    // rate limiters depend on. 0 means "no proxy": never trust the header.
    TRUST_PROXY: z.coerce.number().int().min(0).default(0),
    // Set to "false" on API instances that must not run the booking lifecycle
    // jobs. The jobs are also guarded by Postgres advisory locks, so running
    // them on several instances is safe, only wasteful.
    RUN_JOBS: z
        .enum(["true", "false"])
        .default("true")
        .transform((value) => value === "true"),
})

const parsed = envSchema.safeParse(process.env)

if (!parsed.success) {
    const problems = parsed.error.issues.map((issue) => `  - ${issue.path.join(".")}: ${issue.message}`)
    // The logger is configured from this module, so it cannot be used yet.
    console.error(`Invalid environment configuration:\n${problems.join("\n")}`)
    process.exit(1)
}

const config = Object.freeze(parsed.data)

export default config
