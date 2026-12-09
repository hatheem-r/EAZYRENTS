import config from "./config.js"
import express from "express"
import helmet from "helmet"
import cors from "cors"
import pinoHttp from "pino-http"
import rateLimit from "express-rate-limit"
import { query, pool } from "./db/index.js"
import authRoutes from "./routes/auth.routes.js"
import vehicleRoutes from "./routes/vehicle.routes.js"
import bookingRoutes from "./routes/booking.routes.js"
import hostRoutes from "./routes/host.routes.js"
import extensionRoutes from "./routes/extension.routes.js"
import { errorHandler } from "./middleware/errorHandler.js"
import { startJobs } from "./jobs/bookingLifecycle.js"
import logger from "./logger.js"
import { UPLOADS_DIR } from "./storage/localStorage.js"

const app = express()

// Behind a load balancer every request arrives from the proxy's IP. Without
// this, the rate limiters below would put every user in one shared bucket.
// Set TRUST_PROXY to the exact number of proxies in front of the API; trusting
// more hops than exist lets clients spoof their IP with X-Forwarded-For.
app.set("trust proxy", config.TRUST_PROXY)

app.use(helmet())
app.use(cors({ origin: config.CORS_ORIGIN }))
app.use(express.json())
app.use(pinoHttp({ logger }))

const authRateLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 20,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (req, res) => {
        res.status(429).json({ error: { message: "too many requests" } })
    },
})

app.get("/healthz", async (req, res) => {
    try {
        await query("SELECT 1")
        res.json({ status: "ok", db: "up" })
    } catch (err) {
        res.status(503).json({ status: "degraded", db: "down" })
    }
})

// image URLs are not secrets; public like any website asset. helmet()'s
// default Cross-Origin-Resource-Policy is "same-origin", which blocks the
// frontend (a different origin/port) from loading these in <img> tags —
// relax it just for this route rather than globally.
app.use(
    "/uploads",
    helmet.crossOriginResourcePolicy({ policy: "cross-origin" }),
    express.static(UPLOADS_DIR, { fallthrough: false })
)

app.use("/auth", authRateLimiter, authRoutes)
app.use("/vehicles", vehicleRoutes)
app.use("/bookings", bookingRoutes)
app.use("/host", hostRoutes)
app.use("/extensions", extensionRoutes)

app.use(errorHandler)

let jobs = []

const server = app.listen(config.PORT, () => {
    logger.info(`listening on ${config.PORT}`)

    if (config.RUN_JOBS) {
        jobs = startJobs()
    }
})

let shuttingDown = false

function shutdown(reason) {
    if (shuttingDown) return
    shuttingDown = true

    logger.info({ reason }, "shutting down")

    const forceExitTimer = setTimeout(() => {
        logger.error("graceful shutdown timed out, forcing exit")
        process.exit(1)
    }, 10_000)

    server.close(async (err) => {
        if (err) {
            logger.error(err)
        }

        jobs.forEach((job) => job.stop())

        try {
            await pool.end()
        } catch (err) {
            logger.error(err)
        }

        clearTimeout(forceExitTimer)
        process.exit(0)
    })
}

process.on("SIGTERM", () => shutdown("SIGTERM"))
process.on("SIGINT", () => shutdown("SIGINT"))

process.on("unhandledRejection", (reason) => {
    logger.error(reason, "unhandled rejection")
    shutdown("unhandledRejection")
})

process.on("uncaughtException", (err) => {
    logger.error(err, "uncaught exception")
    shutdown("uncaughtException")
})