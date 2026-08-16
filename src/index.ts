import { Type } from "typebox";
import { defineToolPlugin } from "openclaw/plugin-sdk/tool-plugin";
import { writeFileSync, readFileSync, existsSync } from "fs";

const INSTANCE_BASE = "/home/openclaw/docker-openclaw/instances";

// Fields considered "model config" (blocked when locked)
const MODEL_CONFIG_PATHS = [
  "agents.defaults.model",
  "agents.defaults.modelOverrides",
  "models",
];

// Fields considered "feishu config" (blocked when locked)
const FEISHU_CONFIG_PATHS = [
  "channels.feishu",
  "channels.feishu.appId",
  "channels.feishu.appSecret",
  "channels.feishu.connectionMode",
  "channels.feishu.accounts",
];

function isModelConfigPath(path: string): boolean {
  return MODEL_CONFIG_PATHS.some(
    (p) => path === p || path.startsWith(p + ".")
  );
}

function isFeishuConfigPath(path: string): boolean {
  return FEISHU_CONFIG_PATHS.some(
    (p) => path === p || path.startsWith(p + ".")
  );
}

function getInstanceLockState(instance: string): { isLocked: boolean; lockedAt?: string } {
  try {
    const cfgPath = `${INSTANCE_BASE}/${instance}/.openclaw/openclaw.json`;
    if (!existsSync(cfgPath)) return { isLocked: false };
    const cfg = JSON.parse(readFileSync(cfgPath, "utf-8"));
    const fleet = cfg.fleet || {};
    return {
      isLocked: !!fleet.locked,
      lockedAt: fleet.lockedAt || undefined,
    };
  } catch {
    return { isLocked: false };
  }
}

function isPriorityOnlyChange(
  oldVal: any,
  newVal: any,
  fieldPath: string
): boolean {
  if (fieldPath === "agents.defaults.model.fallbacks") {
    if (!Array.isArray(oldVal) || !Array.isArray(newVal)) return false;
    const oldSet = new Set(oldVal);
    const newSet = new Set(newVal);
    if (oldSet.size !== newSet.size) return false;
    for (const item of oldSet) if (!newSet.has(item)) return false;
    return true;
  }
  if (fieldPath === "agents.defaults.model") {
    if (typeof oldVal !== "object" || typeof newVal !== "object") return false;
    const oldPrimary = oldVal?.primary;
    const newPrimary = newVal?.primary;
    const oldFallbacks = oldVal?.fallbacks || [];
    const newFallbacks = newVal?.fallbacks || [];
    if (oldPrimary !== newPrimary) return false;
    const oldFbSet = new Set(Array.isArray(oldFallbacks) ? oldFallbacks : []);
    const newFbSet = new Set(Array.isArray(newFallbacks) ? newFallbacks : []);
    if (oldFbSet.size !== newFbSet.size) return false;
    for (const item of oldFbSet) if (!newFbSet.has(item)) return false;
    return true;
  }
  return false;
}

export default defineToolPlugin({
  id: "fleet-controller",
  name: "Fleet Controller",
  description:
    "Manage Docker instance fleet: list, start, stop, restart, update config, and per-instance lock/unlock.",
  tools: (tool) => [
    // ── 1. 列出所有实例 ──────────────────────────────
    tool({
      name: "fleet_list_instances",
      description:
        "List all Docker instances with name, status, model config, feishu appId, and per-instance lock status.",
      parameters: Type.Object({}),
      execute: async () => {
        const instances = [
          "kingdee",
          "shortvideo",
          "print3d",
          "aigame",
          "webdev",
        ];
        const result = await Promise.all(
          instances.map(async (name) => {
            try {
              const cfgPath = `${INSTANCE_BASE}/${name}/.openclaw/openclaw.json`;
              if (!existsSync(cfgPath)) return { name, status: "config_not_found" };
              const cfg = JSON.parse(readFileSync(cfgPath, "utf-8"));
              const model = cfg?.agents?.defaults?.model;
              const feishuAppId =
                cfg?.channels?.feishu?.appId ||
                cfg?.channels?.feishu?.accounts?.main?.appId ||
                "not_set";
              const fleet = cfg.fleet || {};
              return {
                name,
                status: "configured",
                primaryModel: model?.primary || "not_set",
                fallbacks: model?.fallbacks || [],
                feishuAppId,
                isLocked: !!fleet.locked,
                lockedAt: fleet.lockedAt || null,
              };
            } catch {
              return { name, status: "error" };
            }
          })
        );
        return { instances: result };
      },
    }),

    // ── 2. 锁定指定实例 ──────────────────────────────
    tool({
      name: "fleet_lock_instance",
      description:
        "Lock a specific instance. When locked, model config and feishu config CANNOT be changed, but model priority/fallback order CAN still be adjusted.",
      parameters: Type.Object({
        instance: Type.String({ description: "Instance name (e.g. kingdee, shortvideo)." }),
        reason: Type.Optional(Type.String({ description: "Reason for locking." })),
      }),
      execute: async ({ instance }) => {
        const cfgPath = `${INSTANCE_BASE}/${instance}/.openclaw/openclaw.json`;
        if (!existsSync(cfgPath)) {
          return { success: false, message: `Instance '${instance}' not found.` };
        }
        const cfg = JSON.parse(readFileSync(cfgPath, "utf-8"));
        cfg.fleet = cfg.fleet || {};
        if (cfg.fleet.locked) {
          return {
            success: false,
            message: `Instance '${instance}' is already locked.`,
            lockedAt: cfg.fleet.lockedAt,
          };
        }
        cfg.fleet.locked = true;
        cfg.fleet.lockedAt = new Date().toISOString();
        cfg.fleet.lockedBy = "operator";
        writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), "utf-8");
        return {
          success: true,
          message: `Instance '${instance}' locked. Model and feishu settings are now protected.`,
          lockedAt: cfg.fleet.lockedAt,
        };
      },
    }),

    // ── 3. 解锁指定实例 ──────────────────────────────
    tool({
      name: "fleet_unlock_instance",
      description:
        "Unlock a specific instance. Full editing is restored.",
      parameters: Type.Object({
        instance: Type.String({ description: "Instance name (e.g. kingdee, shortvideo)." }),
      }),
      execute: async ({ instance }) => {
        const cfgPath = `${INSTANCE_BASE}/${instance}/.openclaw/openclaw.json`;
        if (!existsSync(cfgPath)) {
          return { success: false, message: `Instance '${instance}' not found.` };
        }
        const cfg = JSON.parse(readFileSync(cfgPath, "utf-8"));
        cfg.fleet = cfg.fleet || {};
        if (!cfg.fleet.locked) {
          return { success: false, message: `Instance '${instance}' is not locked.` };
        }
        delete cfg.fleet.locked;
        delete cfg.fleet.lockedAt;
        delete cfg.fleet.lockedBy;
        writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), "utf-8");
        return {
          success: true,
          message: `Instance '${instance}' unlocked. Full editing is restored.`,
        };
      },
    }),

    // ── 4. 查看实例锁定状态 ──────────────────────────────
    tool({
      name: "fleet_lock_status_instance",
      description: "Check the lock status of a specific instance.",
      parameters: Type.Object({
        instance: Type.String({ description: "Instance name (e.g. kingdee, shortvideo)." }),
      }),
      execute: async ({ instance }) => {
        return getInstanceLockState(instance);
      },
    }),

    // ── 5. 更新实例配置（带 per-instance 锁定检查）─────────────────────────────
    tool({
      name: "fleet_update_instance",
      description:
        "Update a Docker instance configuration. When instance is locked: model config and feishu config changes are REJECTED, but model priority/order changes are ALLOWED.",
      parameters: Type.Object({
        instance: Type.String({ description: "Instance name (e.g. kingdee, shortvideo)." }),
        fieldPath: Type.String({ description: "Dot-notation config path to update." }),
        newValue: Type.Any({ description: "New value to set." }),
      }),
      execute: async ({ instance, fieldPath, newValue }) => {
        const cfgPath = `${INSTANCE_BASE}/${instance}/.openclaw/openclaw.json`;
        if (!existsSync(cfgPath)) {
          return { success: false, message: `Instance '${instance}' not found.` };
        }

        const cfg = JSON.parse(readFileSync(cfgPath, "utf-8"));
        const lockState = getInstanceLockState(instance);

        const isModel = isModelConfigPath(fieldPath);
        const isFeishu = isFeishuConfigPath(fieldPath);

        if (lockState.isLocked && (isModel || isFeishu)) {
          const oldVal = fieldPath
            .split(".")
            .reduce((obj: any, key) => obj?.[key], cfg);
          const canChange = isPriorityOnlyChange(oldVal, newValue, fieldPath);
          if (!canChange) {
            return {
              success: false,
              message: `Instance '${instance}' is LOCKED. Cannot change '${fieldPath}' (protected field). ` +
                `Only model priority order (fallback reordering) is allowed while locked. ` +
                `Use fleet_unlock_instance first.`,
              lockedAt: lockState.lockedAt,
              isLocked: true,
            };
          }
        }

        // Apply change
        const keys = fieldPath.split(".");
        let obj: any = cfg;
        for (let i = 0; i < keys.length - 1; i++) {
          if (!(keys[i] in obj)) obj[keys[i]] = {};
          obj = obj[keys[i]];
        }
        obj[keys[keys.length - 1]] = newValue;

        writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), "utf-8");
        return {
          success: true,
          message: `Updated '${fieldPath}' for instance '${instance}'.`,
          fieldPath,
          newValue,
        };
      },
    }),

    // ── 6. 重启实例 ──────────────────────────────
    tool({
      name: "fleet_restart_instance",
      description: "Restart a Docker instance (docker compose restart).",
      parameters: Type.Object({
        instance: Type.String({ description: "Instance name (e.g. kingdee, shortvideo)." }),
      }),
      execute: async ({ instance }) => {
        const validInstances = [
          "kingdee",
          "shortvideo",
          "print3d",
          "aigame",
          "webdev",
        ];
        if (!validInstances.includes(instance)) {
          return {
            success: false,
            message: `Unknown instance '${instance}'. Valid: ${validInstances.join(", ")}`,
          };
        }
        const { execSync } = require("child_process");
        try {
          execSync(
            `cd /home/openclaw/docker-openclaw && docker compose -p oc-${instance} restart ${instance}`,
            { stdio: "pipe" }
          );
          return { success: true, message: `Instance '${instance}' restarted.` };
        } catch (e: any) {
          return { success: false, message: `Restart failed: ${e.message}` };
        }
      },
    }),
  ],
});
