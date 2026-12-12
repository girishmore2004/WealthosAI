import { Controller, Get, Header } from "@nestjs/common";

// GET /health — the cheapest possible "are you awake?" check. No auth, no database, no Redis, so
// a keep-warm pinger or the web app's warm-up call never touches user data and costs nothing.
@Controller("health")
export class HealthController {
  @Get()
  @Header("Cache-Control", "no-store")
  check() {
    return { ok: true, time: new Date().toISOString() };
  }
}
