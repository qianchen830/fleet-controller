#!/usr/bin/env node
/**
 * fleet-controller - 主控 OpenClaw 插件
 * 提供工具: fleet_list / fleet_status / fleet_send / fleet_set_info
 * 数据源: ~/docker-openclaw/instances/<id>/instance.json + healthz/readyz
 */
"use strict";
const path = require("path");
const fs = require("fs");

const INSTANCES_DIR = path.join(process.env.HOME, "docker-openclaw/instances");
const PLUGIN_ID = "fleet-controller";

function loadInstances() {
  if (!fs.existsSync(INSTANCES_DIR)) return {};
  const instances = {};
  for (const id of fs.readdirSync(INSTANCES_DIR)) {
    const metaPath = path.join(INSTANCES_DIR, id, "instance.json");
    if (fs.existsSync(metaPath)) {
      try {
        instances[id] = JSON.parse(fs.readFileSync(metaPath, "utf8"));
      } catch {}
    }
  }
  return instances;
}

function saveInstance(id, data) {
  const metaPath = path.join(INSTANCES_DIR, id, "instance.json");
  fs.writeFileSync(metaPath, JSON.stringify(data, null, 2));
  // 同时写回 IDENTITY.md
  const identityPath = path.join(INSTANCES_DIR, id, ".openclaw/workspace/IDENTITY.md");
  const idMd = fs.existsSync(identityPath) ? fs.readFileSync(identityPath, "utf8") : "";
  // 只更新 name 和 direction 行
  const lines = idMd.split("\n");
  const newLines = lines.map(line => {
    if (line.startsWith("- **Name:**")) return `- **Name:** ${data.name || id}`;
    if (line.startsWith("- **Primary Direction:**")) return `- **Primary Direction:** ${data.direction || ""}`;
    return line;
  }).join("\n");
  fs.writeFileSync(identityPath, newLines);
}

async function checkHealth(port, token) {
  try {
    const http = require("http");
    return await new Promise((resolve) => {
      const req = http.get(`http://127.0.0.1:${port}/healthz`, { timeout: 4000 }, (res) => {
        let d = "";
        res.on("data", c => d += c);
        res.on("end", () => {
          try { resolve(JSON.parse(d)); }
          catch { resolve({ ok: false, status: "parse_error" }); }
        });
      });
      req.on("error", () => resolve({ ok: false, status: "unreachable" }));
      req.on("timeout", () => { req.destroy(); resolve({ ok: false, status: "timeout" }); });
    });
  } catch { return { ok: false, status: "error" }; }
}

async function sendTask(port, token, prompt) {
  try {
    const http = require("http");
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "agent.send", params: { message: prompt } });
    return await new Promise((resolve) => {
      const req = http.request({
        hostname: "127.0.0.1", port, path: "/__openclaw__/rpc",
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": `Bearer ${token}`, "Content-Length": Buffer.byteLength(body) },
        timeout: 5000,
      }, (res) => {
        let d = "";
        res.on("data", c => d += c);
        res.on("end", () => { try { resolve(JSON.parse(d)); } catch { resolve({ error: d }); } });
      });
      req.on("error", (e) => resolve({ error: e.message }));
      req.write(body);
      req.end();
    });
  } catch (e) { return { error: e.message }; }
}

// ── 工具定义 ──────────────────────────────────────────────────────────────

const fleet_list = {
  description: "列出所有从实例（名称/方向/状态/uptime）",
  parameters: {
    type: "object",
    properties: {},
    additionalProperties: false,
  },
  async execute({}, run) {
    const instances = loadInstances();
    const rows = [];
    for (const [id, meta] of Object.entries(instances)) {
      const health = await checkHealth(meta.port, meta.gateway_token);
      rows.push({
        id,
        name: meta.name || id,
        direction: meta.direction || "",
        port: meta.port,
        status: health.ok ? "online" : "offline",
        feishu_app_id: meta.feishu_app_id || "",
        current_task: meta.current_task || "",
      });
    }
    return { instances: rows, total: rows.length };
  },
};

const fleet_status = {
  description: "查单个实例健康状态",
  parameters: {
    type: "object",
    properties: {
      id: { type: "string", description: "实例 ID，如 shortvideo" },
    },
    required: ["id"],
    additionalProperties: false,
  },
  async execute({ id }, run) {
    const instances = loadInstances();
    const meta = instances[id];
    if (!meta) return { error: `实例 ${id} 不存在` };
    const health = await checkHealth(meta.port, meta.gateway_token);
    return { id, name: meta.name, direction: meta.direction, port: meta.port, health, gateway_token_prefix: meta.gateway_token.slice(0, 8) + "..." };
  },
};

const fleet_send = {
  description: "向指定实例派发 prompt 任务",
  parameters: {
    type: "object",
    properties: {
      id: { type: "string", description: "实例 ID" },
      prompt: { type: "string", description: "要派发的任务内容" },
    },
    required: ["id", "prompt"],
    additionalProperties: false,
  },
  async execute({ id, prompt }, run) {
    const instances = loadInstances();
    const meta = instances[id];
    if (!meta) return { error: `实例 ${id} 不存在` };
    // 更新 current_task
    meta.current_task = prompt.slice(0, 100);
    saveInstance(id, meta);
    // 发任务
    const result = await sendTask(meta.port, meta.gateway_token, prompt);
    return { id, name: meta.name, prompt_prefix: prompt.slice(0, 50), result };
  },
};

const fleet_set_info = {
  description: "修改实例名称或方向",
  parameters: {
    type: "object",
    properties: {
      id: { type: "string", description: "实例 ID" },
      name: { type: "string", description: "新名称" },
      direction: { type: "string", description: "新方向" },
    },
    required: ["id"],
    additionalProperties: false,
  },
  async execute({ id, name, direction }, run) {
    const instances = loadInstances();
    const meta = instances[id];
    if (!meta) return { error: `实例 ${id} 不存在` };
    if (name) meta.name = name;
    if (direction) meta.direction = direction;
    saveInstance(id, meta);
    return { id, name: meta.name, direction: meta.direction, updated: true };
  },
};

module.exports = {
  id: PLUGIN_ID,
  name: "Fleet Controller",
  tools: { fleet_list, fleet_status, fleet_send, fleet_set_info },
};
