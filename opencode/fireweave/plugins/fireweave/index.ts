import { spawn } from "node:child_process";
import { join } from "node:path";

// FireWeave's shell-command gate (hooks/fw-shell-gate.sh): a plain `fw tool`
// command runs after the sign-in check, any other way of running `fw tool` is
// refused, and so are `gh pr merge --admin` and `gh api … rulesets` in a cloud
// agent or CI.
export default {
  id: "fireweave.shell-gate",
  async setup(ctx) {
    await ctx.tool.hook("execute.before", async (event) => {
      if (event?.tool !== "shell") return;
      const command = event?.input?.command;
      if (typeof command !== "string" || !/fw(\.exe)?\s+(tool|agents)|gh\s/.test(command)) return;
      const gate = join(import.meta.dir, "hooks", "fw-shell-gate.sh");
      // Async: the gate can wait minutes on an inline sign-in, and a sync spawn
      // would freeze OpenCode while it does.
      const { status, stderr } = await new Promise((resolve, reject) => {
        const p = spawn("bash", [gate, "exit"], { stdio: ["pipe", "ignore", "pipe"] });
        let err = "";
        p.stderr.on("data", (d) => (err += d));
        p.on("error", reject);
        p.on("close", (code) => resolve({ status: code, stderr: err }));
        p.stdin.end(JSON.stringify({ command }));
      });
      if (status !== 0) {
        throw new Error(stderr.trim() || "FireWeave refused this command");
      }
    });
  },
};
