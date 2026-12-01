import { createPushRouter, requireOpsToken } from "../push/route";

/**
 * Mount point for admin OPS routes.
 *
 * This module exists solely so src/api.ts can import a single router that
 * mounts /ops/push under OPS_TOKEN auth without cors(). Admin OPS routes are
 * not browser-facing and cors() on them would quietly relax that barrier.
 *
 * Mount in src/api.ts:
 *   import { createOpsRouter } from "./api/routes";
 *   app.use("/ops", createOpsRouter());
 *
 * Which yields /ops/push for the push sender.
 */
export function createOpsRouter() {
  const router = require("express").Router();
  router.use("/push", requireOpsToken, createPushRouter());
  return router;
}
