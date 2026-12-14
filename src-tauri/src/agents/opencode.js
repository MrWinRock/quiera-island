// Quiera-managed OpenCode plugin
import { spawn } from "node:child_process";

const executable = __QUIERA_EXE__;

function bridge(directory) {
  const sessions = new Set();
  const requests = new Map();

  function start(session, event, fields = {}) {
    if (typeof session !== "string" || !session) return null;
    try {
      const child = spawn(executable, ["--agent-event", "opencode"], {
        windowsHide: true,
        stdio: ["pipe", "pipe", "ignore"],
      });
      child.on("error", () => {});
      child.stdin.on("error", () => {});
      child.stdin.end(JSON.stringify({ session, event, cwd: directory, ...fields }));
      return child;
    } catch {
      return null;
    }
  }

  function report(session, event, fields = {}) {
    if (!session) return;
    if (event === "SessionEnd") sessions.delete(session);
    else sessions.add(session);
    start(session, event, fields)?.stdout.resume();
  }

  function resolved(id, session) {
    requests.get(id)?.kill();
    requests.delete(id);
    if (sessions.has(session)) report(session, "PermissionResolved");
  }

  function ask(data, reply) {
    const session = data.sessionID;
    const id = data.id;
    if (!session || !id || requests.has(id)) return;
    const action = data.action ?? data.permission ?? data.type;
    const resources = data.resources ?? data.patterns ?? data.pattern ?? [];
    const scope = Array.isArray(resources) ? resources.join("\n") : String(resources);
    const command = typeof data.metadata?.command === "string" ? data.metadata.command : null;
    const patch = typeof data.metadata?.diff === "string" ? data.metadata.diff : null;
    sessions.add(session);
    const child = start(session, "PermissionRequest", {
      tool: action,
      target: scope.slice(0, 800),
      detail: (command ?? scope).slice(0, 32768),
      exactCommand: command !== null && command.length <= 32768,
      diff: patch?.slice(0, 22000),
    });
    if (!child) return;
    requests.set(id, child);
    let output = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (part) => { if (output.length < 4096) output += part; });
    child.on("close", () => {
      if (requests.get(id) !== child) return;
      requests.delete(id);
      try {
        const behavior = JSON.parse(output).behavior;
        if (behavior === "allow" || behavior === "deny") {
          Promise.resolve(reply(behavior === "allow" ? "once" : "reject")).catch(() => {});
        }
      } catch {
        // The native prompt remains available when Quiera is closed or the user switches to OpenCode.
      }
    });
  }

  function dispose() {
    for (const child of requests.values()) child.kill();
    requests.clear();
    for (const id of sessions) start(id, "SessionEnd")?.stdout.resume();
    sessions.clear();
  }

  function tool(session, event, name, input) {
    const target = input?.filePath ?? input?.path ?? input?.command ?? input?.pattern ?? input?.url;
    report(session, event, { tool: name, target: typeof target === "string" ? target.slice(0, 300) : undefined });
  }

  return { sessions, report, resolved, ask, dispose, tool };
}

async function server({ client, directory }) {
  const app = bridge(directory);
  return {
    event: async ({ event }) => {
      const data = event.properties ?? {};
      const session = data.sessionID ?? data.info?.id;
      switch (event.type) {
        case "session.created": app.report(session, "SessionStart"); break;
        case "session.deleted": app.report(session, "SessionEnd"); break;
        case "session.status":
          if (data.status?.type === "busy") app.report(session, "UserPromptSubmit");
          break;
        case "session.idle": app.report(session, "Stop"); break;
        case "session.error": app.report(session, "StopFailure"); break;
        case "permission.asked":
        case "permission.updated":
          app.ask(data, (decision) => client.postSessionIdPermissionsPermissionId({
            path: { id: session, permissionID: data.id }, body: { response: decision },
          }));
          break;
        case "permission.replied": app.resolved(data.requestID ?? data.permissionID, session); break;
        case "server.instance.disposed": app.dispose(); break;
      }
    },
    "tool.execute.before": async (input, output) => app.tool(input.sessionID, "PreToolUse", input.tool, output.args),
    "tool.execute.after": async (input) => app.tool(input.sessionID, "PostToolUse", input.tool),
  };
}

const v2Events = {
  "session.created": "SessionStart",
  "session.archived": "SessionEnd",
  "session.deleted": "SessionEnd",
  "session.execution.started": "UserPromptSubmit",
  "session.execution.succeeded": "Stop",
  "session.execution.failed": "StopFailure",
  "session.execution.interrupted": "Stop",
};

async function setup(context) {
  const directory = context.location.directory;
  const app = bridge(directory);
  const controller = new AbortController();
  const types = [...Object.keys(v2Events), "permission.asked", "permission.replied"];
  const local = (path) => typeof path === "string" && path.replaceAll("\\", "/").replace(/\/$/, "").toLowerCase()
    === directory.replaceAll("\\", "/").replace(/\/$/, "").toLowerCase();
  await context.tool.hook("execute.before", (event) => app.tool(event.sessionID, "PreToolUse", event.tool, event.input));
  await context.tool.hook("execute.after", (event) => app.tool(event.sessionID, "PostToolUse", event.tool));
  void (async () => {
    for await (const event of context.event.subscribe({ types, signal: controller.signal })) {
      const data = event.data;
      const session = data?.sessionID;
      if (!session) continue;
      const origin = event.location?.directory;
      if (origin && !local(origin)) continue;
      if (!origin && !app.sessions.has(session)) {
        const info = await context.session.get({ sessionID: session }).catch(() => null);
        if (!local(info?.directory ?? info?.location?.directory)) continue;
      }
      if (controller.signal.aborted) return;
      if (event.type === "permission.asked") {
        app.ask(data, (decision) => context.permission.reply({ sessionID: session, requestID: data.id, decision }));
      } else if (event.type === "permission.replied") {
        app.resolved(data.requestID, session);
      } else {
        app.report(session, v2Events[event.type]);
      }
    }
  })().catch(() => {});
  return () => { controller.abort(); app.dispose(); };
}

export default { id: "quiera-island", server, setup };
