import { execFile } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { escapeXml, type PlistInput } from "../gcal/launchd.js";

// Slack DM 을 읽는 inbox 데몬을 로그인 동안 계속 띄워 두는 LaunchAgent.

export const INBOX_LABEL = "local.jade-mcp.inbox";
export const INBOX_PLIST_PATH = join(homedir(), "Library", "LaunchAgents", `${INBOX_LABEL}.plist`);

/**
 * 비정상 종료일 때만 다시 띄운다(KeepAlive.SuccessfulExit=false). 토큰이 취소된 경우처럼 다시 떠도
 * 소용없는 상황에서는 데몬이 종료 코드 0 으로 끝나야 launchd 가 재기동을 되풀이하지 않는다.
 * ProgramArguments 와 환경변수에 토큰 같은 비밀을 넣지 않는다 — plist 는 평문 파일이다.
 */
export function buildInboxPlist({ programArguments, workingDirectory, logDir }: PlistInput): string {
  const args = programArguments.map((a) => `    <string>${escapeXml(a)}</string>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${INBOX_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>WorkingDirectory</key><string>${escapeXml(workingDirectory)}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key><false/>
  </dict>
  <key>StandardOutPath</key><string>${escapeXml(join(logDir, "inbox.out.log"))}</string>
  <key>StandardErrorPath</key><string>${escapeXml(join(logDir, "inbox.err.log"))}</string>
</dict>
</plist>
`;
}

const run = promisify(execFile);

function target(): string {
  return `gui/${process.getuid?.() ?? ""}`;
}

export async function installInboxAgent(input: PlistInput): Promise<void> {
  await mkdir(input.logDir, { recursive: true });
  await mkdir(join(homedir(), "Library", "LaunchAgents"), { recursive: true });
  await writeFile(INBOX_PLIST_PATH, buildInboxPlist(input));
  await run("plutil", ["-lint", INBOX_PLIST_PATH]);
  await run("launchctl", ["bootout", `${target()}/${INBOX_LABEL}`]).catch(() => {});
  await run("launchctl", ["bootstrap", target(), INBOX_PLIST_PATH]);
}

export async function uninstallInboxAgent(): Promise<void> {
  await run("launchctl", ["bootout", `${target()}/${INBOX_LABEL}`]).catch(() => {});
  await rm(INBOX_PLIST_PATH, { force: true });
}

/** launchctl print 의 요약 줄(상태·실행 횟수·마지막 종료코드). 등록되지 않았으면 undefined. */
export async function inboxAgentState(): Promise<string[] | undefined> {
  try {
    const { stdout } = await run("launchctl", ["print", `${target()}/${INBOX_LABEL}`]);
    const lines = new Map<string, string>();
    for (const line of stdout.split("\n").map((l) => l.trim())) {
      const key = line.match(/^(state|runs|last exit code) =/)?.[1];
      if (key && !lines.has(key)) lines.set(key, line);
    }
    return [...lines.values()];
  } catch {
    return undefined;
  }
}
