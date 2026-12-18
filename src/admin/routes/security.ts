import type { Route } from "../context.ts";

export const securityRoutes: Route[] = [
  {
    method: "GET",
    path: "/api/security/events",
    auth: "admin",
    handle: (ctx) => {
      const { security, config } = ctx.deps;
      const q = ctx.query;
      const events = security.list({
        before: q.get("before") ? Number(q.get("before")) : undefined,
        limit: q.get("limit") ? Number(q.get("limit")) : undefined,
        alertsOnly: q.get("alerts") === "1",
      });
      return {
        events,
        webhook: Boolean(config.alertWebhookUrl),
        retention: { maxEvents: security.maxEvents, days: Math.round(security.maxAgeMs / 86_400_000) },
      };
    },
  },
];
