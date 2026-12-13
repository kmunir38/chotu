import { homedir } from "node:os";
import path from "node:path";

/**
 * `critical` approval mode: the server approves routine tool calls itself and sends only the
 * calls below to the browser. Command matching is a heuristic over the command text; it catches
 * ordinary destructive or boundary-crossing commands, not a determined attempt to disguise one.
 */
/** `full` host access (operator-chosen): sudo and changes outside the project are routine; only the most destructive actions wait. */
export type PolicyContext = { cwd: string; protectedPaths: string[]; hostAccess?: "project" | "full" };

// A quote also delimits a command word, as in `bash -c 'sudo …'`.
const privilegeRule: [RegExp, string] = [/(^|[;&|(`'"]|\s)(sudo|su|doas|pkexec)(\s|$|['"])/, "uses elevated privileges"];
const commandRules: Array<[RegExp, string]> = [
  [/\b(shutdown|reboot|poweroff|halt)\b|\bsystemctl\s+(reboot|poweroff|halt|suspend|hibernate|isolate)\b|\binit\s+[06]\b/, "shuts down or reboots the server"],
  [/codex-remote-workspace/, "acts on the workspace service itself"],
  [/\b(pkill|killall)\b|\bkill\s+(-\S+\s+)*-1\b/, "stops processes by name or all processes"],
  [/\b(mkfs(\.\w+)?|fdisk|sfdisk|parted|wipefs|mkswap|swapoff|mount|umount|chattr)\b|\bdd\b[^;&|]*\bof=\/dev\/|>\s*\/dev\/(sd|nvme|xvd|vd|hd)/, "modifies disks or filesystems"],
  [/\b(iptables|ip6tables|nft|ufw|firewall-cmd)\b|\bip\s+(link|route|addr|rule)\s+(add|del|delete|set|flush|change|replace)\b/, "changes firewall or network configuration"],
  [/\b(useradd|userdel|usermod|groupadd|groupdel|passwd|chpasswd|visudo|adduser|deluser)\b/, "changes system users"],
  [/\bcrontab\s+-r\b/, "deletes the crontab"],
  [/\bgit\s+push\b[^;&|]*(\s--force(-with-lease)?\b|\s-f\b|\s--delete\b|\s--mirror\b|\s\+\S)|\bgit\s+reset\s+--hard\b|\bgit\s+clean\s+-\w*f|\bgit\s+(branch|tag)\s+-D\b|\bgit\s+filter-(branch|repo)\b|\bgit\s+checkout\s+(--\s+)?\.\s*$|\bgit\s+stash\s+(drop|clear)\b/, "rewrites or discards Git history or work"],
  [/\b(drop\s+(database|table|schema|user)|truncate\s+table)\b|\bdropdb\b|\bflushall\b/i, "deletes database data"],
  [/\b(curl|wget)\b[^;&]*\|\s*(sudo\s+)?(ba|z|da|k)?sh\b|\bbase64\s+(-d|--decode)\b[^;&]*\|\s*(ba)?sh\b|(^|[;&|]\s*)eval\s/, "runs downloaded or encoded code"],
  [/\bdocker\s+(system|volume|image|container)\s+prune\b|\bdocker\s+volume\s+rm\b/, "deletes Docker data"],
];

const projectWriteTools = new Set(["Edit", "Write", "NotebookEdit"]);
const routineTools = new Set(["Read", "Glob", "Grep", "WebFetch", "WebSearch", "TodoWrite", "TaskStop", "Agent", "SandboxNetworkAccess"]);

/** Returns why a tool call needs the user's review, or null when the server may approve it. */
export function criticalReason(toolName: string, input: Record<string, unknown>, context: PolicyContext): string | null {
  if (toolName === "AskUserQuestion") return "asks you a question";
  if (toolName === "Bash") return commandReason(typeof input.command === "string" ? input.command : "", context);
  if (projectWriteTools.has(toolName)) {
    if (context.hostAccess === "full") return null;
    // A Codex patch lists every file it touches in `paths`.
    const targets = Array.isArray(input.paths) ? input.paths.map(String) : [String(input.file_path ?? input.notebook_path ?? "")];
    return targets.some(target => target && path.isAbsolute(target) && !inside(path.resolve(target), context.cwd) && !inside(path.resolve(target), "/tmp")) ? "edits a file outside this project" : null;
  }
  if (routineTools.has(toolName)) return null;
  return "uses a tool this workspace does not pre-approve";
}

function commandReason(command: string, context: PolicyContext): string | null {
  if (!command.trim()) return null;
  for (const protectedPath of context.protectedPaths) for (const form of pathForms(protectedPath)) if (command.includes(form)) return "touches credentials or workspace service data";
  const full = context.hostAccess === "full";
  for (const [pattern, reason] of full ? commandRules : [privilegeRule, ...commandRules]) if (pattern.test(command)) return reason;
  if (recursiveRemoveOutside(command, context.cwd)) return "recursively deletes files outside this project";
  if (!full && redirectOutside(command, context.cwd)) return "writes a file outside this project";
  if (/\bch(mod|own|grp)\b[^;&|]*\s-\w*R/.test(command) && /\s(~|\/)(\s|$)|\s\/(etc|usr|var|home|srv|opt|boot|root)\b/.test(command)) return "changes permissions on system paths";
  return null;
}

function recursiveRemoveOutside(command: string, cwd: string): boolean {
  for (const segment of command.split(/&&|\|\||[;|\n]/)) {
    const words = segment.trim().split(/\s+/);
    const at = words.findIndex(word => word === "rm" || word.endsWith("/rm"));
    if (at === -1) continue;
    const args = words.slice(at + 1);
    if (!args.some(arg => /^-\w*[rR]/.test(arg) || arg === "--recursive")) continue;
    for (const raw of args.filter(arg => !arg.startsWith("-"))) {
      const target = raw.replace(/^['"]|['"]$/g, "");
      if (["/", "/*", "~", "~/", "$HOME", "${HOME}", "*", ".", "..", "./", "../"].includes(target) || target.startsWith("../") || target.startsWith("~") || target.startsWith("$")) return true;
      if (path.isAbsolute(target) && !inside(path.resolve(target), cwd) && !inside(path.resolve(target), "/tmp")) return true;
    }
  }
  return false;
}

function redirectOutside(command: string, cwd: string): boolean {
  for (const match of command.matchAll(/(?:>>?|\btee\s+(?:-a\s+)?)\s*['"]?([~/][^\s'";&|]*)/g)) {
    const target = match[1]!.startsWith("~") ? path.join(homedir(), match[1]!.slice(1)) : match[1]!;
    if (target.startsWith("/dev/") || inside(path.resolve(target), "/tmp") || inside(path.resolve(target), cwd)) continue;
    return true;
  }
  return false;
}

function pathForms(target: string): string[] {
  const home = homedir();
  return target === home || !target.startsWith(`${home}/`) ? [target] : [target, `~${target.slice(home.length)}`, `$HOME${target.slice(home.length)}`];
}

function inside(target: string, root: string): boolean { const relative = path.relative(root, target); return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative)); }
