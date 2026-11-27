import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";

function findVSCodeExtensionsDir() {
  if (process.env.VSCODE_RESOURCES_DIR) {
    const extDir = path.join(process.env.VSCODE_RESOURCES_DIR, "app", "extensions");
    if (fs.existsSync(extDir)) return extDir;
  }

  const candidateBases = [];
  if (process.platform === "win32") {
    if (process.env.LOCALAPPDATA) {
      candidateBases.push(path.join(process.env.LOCALAPPDATA, "Programs", "Microsoft VS Code"));
      candidateBases.push(path.join(process.env.LOCALAPPDATA, "Programs", "Microsoft VS Code Insiders"));
    }
    candidateBases.push("C:\\Program Files\\Microsoft VS Code");
  } else if (process.platform === "darwin") {
    candidateBases.push("/Applications/Visual Studio Code.app/Contents/Resources");
    candidateBases.push("/Applications/Visual Studio Code Insiders.app/Contents/Resources");
  } else {
    candidateBases.push("/usr/share/code/resources");
    candidateBases.push("/opt/visual-studio-code/resources");
  }

  for (const base of candidateBases) {
    const direct = path.join(base, "resources", "app", "extensions");
    if (fs.existsSync(direct)) return direct;
    const directMacLinux = path.join(base, "app", "extensions");
    if (fs.existsSync(directMacLinux)) return directMacLinux;

    if (fs.existsSync(base)) {
      for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          const nested = path.join(base, entry.name, "resources", "app", "extensions");
          if (fs.existsSync(nested)) return nested;
        }
      }
    }
  }

  throw new Error(
    "Could not locate VS Code built-in extensions directory. Set VSCODE_RESOURCES_DIR to override."
  );
}

const extensionsDir = findVSCodeExtensionsDir();
const tsGrammar = path.join(extensionsDir, "typescript-basics", "syntaxes", "TypeScript.tmLanguage.json");
const jsGrammar = path.join(extensionsDir, "javascript", "syntaxes", "JavaScript.tmLanguage.json");

if (!fs.existsSync(tsGrammar) || !fs.existsSync(jsGrammar)) {
  throw new Error(`Missing built-in grammars in ${extensionsDir}`);
}

const args = [
  "run",
  "--allow-read",
  "--allow-env",
  "npm:vscode-tmgrammar-test",
  "-g",
  tsGrammar,
  "-g",
  jsGrammar,
  "test/*.test.tscm",
];

const res = spawnSync("deno", args, {
  stdio: "inherit",
  cwd: path.resolve(import.meta.dirname, ".."),
});

process.exit(res.status ?? 1);
