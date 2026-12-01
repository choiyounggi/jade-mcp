import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { storePasswordSilently } from "../account.js";

// Slack 사용자 토큰은 macOS Keychain 에만 둔다. 파일·환경변수·plist 에 쓰지 않는다.

const run = promisify(execFile);
export const SLACK_KEYCHAIN_SERVICE = "jade-mcp-slack";
const ACCOUNT = "session";

/** 로그인으로 받은 토큰 묶음. refresh 토큰은 한 번 쓰면 바뀌므로 access 토큰과 한 항목에 같이 쓴다 — 따로 쓰다 한쪽만 저장되면 다시 로그인해야 한다. */
export interface SlackSession {
  accessToken: string;
  refreshToken?: string;
  /** access 토큰이 만료되는 시각(epoch ms). 만료되지 않는 토큰이면 없다. */
  expiresAt?: number;
}

export function parseSession(text: string): SlackSession | undefined {
  try {
    const raw = JSON.parse(text) as Partial<SlackSession> | null;
    if (typeof raw?.accessToken !== "string" || !raw.accessToken) return undefined;
    return {
      accessToken: raw.accessToken,
      ...(typeof raw.refreshToken === "string" && raw.refreshToken ? { refreshToken: raw.refreshToken } : {}),
      ...(typeof raw.expiresAt === "number" && Number.isFinite(raw.expiresAt) ? { expiresAt: raw.expiresAt } : {}),
    };
  } catch {
    return undefined;
  }
}

export async function saveSlackSession(session: SlackSession): Promise<void> {
  // 명령줄 인자로 넘기면 실행 중 ps 에 토큰이 보인다 — 표준입력 경로를 쓴다.
  await storePasswordSilently(SLACK_KEYCHAIN_SERVICE, ACCOUNT, JSON.stringify(session)).catch(() => {
    throw new Error("Keychain 에 Slack 토큰을 저장하지 못했습니다");
  });
}

export async function readSlackSession(): Promise<SlackSession | undefined> {
  try {
    const { stdout } = await run("security", ["find-generic-password", "-s", SLACK_KEYCHAIN_SERVICE, "-a", ACCOUNT, "-w"]);
    return parseSession(stdout.trim());
  } catch {
    return undefined;
  }
}

/** 복호화 없이 항목이 있는지만 본다. */
export async function hasSlackSession(): Promise<boolean> {
  return run("security", ["find-generic-password", "-s", SLACK_KEYCHAIN_SERVICE, "-a", ACCOUNT]).then(
    () => true,
    () => false,
  );
}

export async function deleteSlackSession(): Promise<void> {
  await run("security", ["delete-generic-password", "-s", SLACK_KEYCHAIN_SERVICE, "-a", ACCOUNT]).catch(() => {});
}
