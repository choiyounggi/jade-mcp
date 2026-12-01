import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, copyFile, mkdir, open, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { CONFIG_PATH, keychainItemState, loadConfig, readKeychainPassword } from "../config.js";
import { runDoctor } from "../doctor.js";
import { fetchMainInfo, toTodayStatus } from "../features.js";
import { commitPunch, preparePunch } from "../punch.js";
import { fetchCalendar } from "../schedule.js";
import { canRetryPassword } from "../setup.js";
import { launcherCommand, repoLauncherPath, writeLauncher } from "../gcal/env.js";
import { createRuntime } from "../runtime.js";
import { createSlackApi, type SlackApiError } from "../slack/api.js";
import { authorize, loadSlackClient, refreshToken } from "../slack/oauth.js";
import { freshSession, toSession } from "../slack/session.js";
import { cannotEditName, stripTag, syncNameTag, tagPeriod } from "../slack/name-tag.js";
import { deleteSlackSession, hasSlackSession, readSlackSession, saveSlackSession, SLACK_KEYCHAIN_SERVICE } from "../slack/token-store.js";
import { dispatch } from "./dispatch.js";
import { INBOX_PLIST_PATH, inboxAgentState, installInboxAgent, uninstallInboxAgent } from "./launchd.js";
import { LoginGate } from "./login-gate.js";
import { closeInterrupted, pollOnce } from "./loop.js";
import { runLoop } from "./runner.js";
import { loadState, saveState } from "./state.js";

const DIR = dirname(CONFIG_PATH);
export const SLACK_CLIENT_PATH = join(DIR, "slack-client.json");
const SETTINGS_PATH = join(DIR, "inbox.json");
const STATE_PATH = join(DIR, "inbox-state.json");
const LOCK_PATH = join(DIR, "inbox.lock");
const LOG_DIR = join(homedir(), "Library", "Logs", "jade-mcp");
const NAME_TAG_INTERVAL_MS = 60 * 60_000;

const SLACK_USAGE = `사용법: jade-mcp slack <명령>
  auth [--client <JSON 경로>]   Slack 로그인 (앱 설정 JSON 을 주면 설정 폴더로 복사한다)
  uninstall                    데몬 해제, Slack 토큰 폐기·삭제`;
const INBOX_USAGE = `사용법: jade-mcp inbox <명령>
  run         Slack 셀프 DM 을 읽어 명령을 실행한다 (데몬이 띄운다)
  install     로그인 동안 계속 실행되도록 등록
  uninstall   등록 해제
  status      연결·실행 상태`;

interface InboxSettings {
  selfUserId: string;
  selfDm: string;
}

async function loadSettings(): Promise<InboxSettings | undefined> {
  try {
    const raw = JSON.parse(await readFile(SETTINGS_PATH, "utf8")) as Partial<InboxSettings>;
    return typeof raw.selfUserId === "string" && typeof raw.selfDm === "string" ? { selfUserId: raw.selfUserId, selfDm: raw.selfDm } : undefined;
  } catch {
    return undefined;
  }
}

function log(line: string): void {
  console.log(`${new Date().toISOString()} ${line}`);
}

function notify(message: string): Promise<void> {
  const text = JSON.stringify(message.replace(/\s+/g, " ").slice(0, 200));
  return new Promise((resolve) => execFile("osascript", ["-e", `display notification ${text} with title "JADE Slack 연동"`], () => resolve()));
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** 데몬은 한 Mac 에 하나만 돈다. 잠금을 쥔 프로세스가 죽었으면 남은 잠금을 치우고 다시 잡는다. */
async function tryLock(): Promise<boolean> {
  await mkdir(DIR, { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const file = await open(LOCK_PATH, "wx");
      await file.writeFile(String(process.pid));
      await file.close();
      return true;
    } catch {
      const owner = Number(await readFile(LOCK_PATH, "utf8").catch(() => ""));
      if (Number.isInteger(owner) && owner > 0 && isAlive(owner)) return false;
      await rm(LOCK_PATH, { force: true });
    }
  }
  return false;
}

async function auth(flags: string[]): Promise<void> {
  const i = flags.indexOf("--client");
  if (i >= 0) {
    const source = flags[i + 1];
    if (!source) throw new Error("--client 뒤에 Slack 앱 설정 JSON 경로가 필요합니다");
    await loadSlackClient(source);
    await mkdir(DIR, { recursive: true });
    await copyFile(source, SLACK_CLIENT_PATH);
    await chmod(SLACK_CLIENT_PATH, 0o600);
  }
  const grant = await authorize(await loadSlackClient(SLACK_CLIENT_PATH));
  await saveSlackSession(toSession(grant, Date.now()));
  console.log(`Slack 로그인 완료 — 토큰을 Keychain(${SLACK_KEYCHAIN_SERVICE})에 저장했습니다.`);
  if (grant.expiresInSec !== undefined) {
    console.log(
      grant.refreshToken
        ? `토큰은 ${Math.round(grant.expiresInSec / 3600)}시간마다 만료되고 데몬이 자동으로 갱신합니다.`
        : `⚠ ${grant.expiresInSec}초 뒤 만료되는 토큰인데 갱신용 토큰이 오지 않았습니다. 만료되면 다시 로그인해야 합니다.`,
    );
  }
  // 셀프 DM 채널 ID 는 본인에게 메시지를 보낸 응답에서 얻는다. 한 번 정하면 실행 중에는 다시 찾지 않는다.
  const api = createSlackApi(grant.accessToken);
  const { userId } = await api.authTest();
  const sent = await api.postMessage(userId, "JADE 근태 연결 확인 — 이 대화에 `오늘` 이라고 쓰면 오늘 근태를 답합니다.");
  if (!sent.channel.startsWith("D")) throw new Error(`셀프 DM 채널을 확인하지 못했습니다 (받은 채널 ID 가 ${sent.channel.slice(0, 1)} 로 시작합니다)`);
  await writeFile(SETTINGS_PATH, JSON.stringify({ selfUserId: userId, selfDm: sent.channel } satisfies InboxSettings), { mode: 0o600 });
  console.log(`셀프 DM 확인 완료 (${sent.channel}). jade-mcp inbox install 로 데몬을 등록합니다.`);
}

async function run(): Promise<void> {
  const settings = await loadSettings();
  const stored = await readSlackSession();
  if (!settings || !stored) {
    log("Slack 연결이 없습니다 — jade-mcp slack auth 를 먼저 실행해 주세요");
    return;
  }
  if (!(await tryLock())) {
    log("다른 inbox 데몬이 실행 중입니다");
    return;
  }
  const runtime = createRuntime({
    loadConfig: () => loadConfig(),
    readPassword: (config) => readKeychainPassword(config.keychainService, config.userId),
    passwordState: (config) => keychainItemState(config.keychainService, config.userId),
    runDoctor: () => runDoctor(),
    // 데몬은 브라우저 설정 페이지를 열지 않는다 — 계정이 없으면 dispatch 가 안내 답글로 바꾼다.
    startOnboarding: async () => {
      throw new Error("inbox 데몬은 계정 설정 페이지를 열지 않습니다");
    },
  });
  const gate = new LoginGate(canRetryPassword);
  // 비밀번호 자체가 아니라 지문만 비교한다 — 사용자가 비밀번호를 다시 저장하면 지문이 달라져 차단이 풀린다.
  const fingerprint = async () => {
    try {
      const config = await loadConfig();
      return createHash("sha256").update(await readKeychainPassword(config.keychainService, config.userId)).digest("hex");
    } catch {
      return "";
    }
  };
  const jade = async <T>(fn: (client: Awaited<ReturnType<typeof runtime.getClient>>) => Promise<T>) =>
    gate.run(await fingerprint(), async () => fn(await runtime.getClient()));
  let session = stored;
  const client = await loadSlackClient(SLACK_CLIENT_PATH);
  const state = await loadState(STATE_PATH);
  // 이름 앞머리는 부가 기능이다 — 실패해도 명령 처리는 계속한다. 한 시간마다, 그리고 날짜가 바뀌거나 저녁이 되면 바로 맞춘다.
  let tagDueAt = 0;
  let tagDay = "";
  const reflectNameTag = async () => {
    const today = tagPeriod(new Date());
    if (tagDay === "꺼짐" || (Date.now() < tagDueAt && today === tagDay)) return;
    tagDueAt = Date.now() + NAME_TAG_INTERVAL_MS;
    tagDay = today;
    try {
      const changed = await syncNameTag({
        api: createSlackApi(session.accessToken),
        now: () => new Date(),
        fetchCalendar: (month) => jade((c) => fetchCalendar(c, month)),
        fetchToday: () => jade(async (c) => toTodayStatus(await fetchMainInfo(c))),
      });
      if (changed !== undefined) log(`이름 앞머리 ${changed || "해제"}`);
    } catch (e) {
      if (cannotEditName(e)) {
        tagDueAt = Number.POSITIVE_INFINITY;
        tagDay = "꺼짐";
        log(`이름 앞머리 꺼짐 (${(e as SlackApiError).code}) — 프로필 권한이 없는 토큰이면 jade-mcp slack auth 로 다시 로그인합니다`);
      } else log(`이름 앞머리 실패 ${e instanceof Error ? e.name : "unknown"}`);
    }
  };
  try {
    log(`시작 ${settings.selfDm}`);
    // 정리에 실패해도 데몬은 뜬다 — 토큰 문제라면 첫 폴링이 같은 오류로 멈춘다.
    await closeInterrupted({ api: createSlackApi(session.accessToken), selfUserId: settings.selfUserId, selfDm: settings.selfDm, now: () => new Date(), log }).catch(() => {});
    const stopped = await runLoop({
      log,
      poll: async () => {
        session = await freshSession(session, { now: Date.now, refresh: (r) => refreshToken(client, r), save: saveSlackSession });
        await pollOnce({
          api: createSlackApi(session.accessToken),
          state,
          selfUserId: settings.selfUserId,
          selfDm: settings.selfDm,
          now: () => new Date(),
          run: async (cmd) => {
            const reply = await dispatch(cmd, {
              fetchToday: () => jade(async (c) => toTodayStatus(await fetchMainInfo(c))),
              preparePunch: (kind) => jade((c) => preparePunch(c, kind)),
              commitPunch: (plan) => jade((c) => commitPunch(c, plan)),
            });
            // 퇴근을 기록했으면 이번 폴링 끝에 이름 앞머리를 바로 다시 맞춘다(뗀다).
            if (cmd.kind === "clock_out" && reply.ok) tagDueAt = 0;
            return reply;
          },
          save: (s) => saveState(STATE_PATH, s),
          log,
        });
        await reflectNameTag();
      },
    });
    if (stopped) {
      // 종료 코드 0 으로 끝나야 launchd 가 다시 띄우지 않는다.
      log(`중지 ${stopped.code}`);
      if (stopped.dropToken) await deleteSlackSession();
      await notify("Slack 연결이 끊겼습니다. jade-mcp slack auth 로 다시 연결해 주세요.");
    }
  } finally {
    const owner = await readFile(LOCK_PATH, "utf8").catch(() => "");
    if (owner === String(process.pid)) await rm(LOCK_PATH, { force: true });
  }
}

async function status(): Promise<void> {
  const client = await loadSlackClient(SLACK_CLIENT_PATH).then(
    () => "있음",
    (e: Error) => `없음 (${e.message})`,
  );
  const settings = await loadSettings();
  const agent = await inboxAgentState();
  console.log(
    [
      `Slack 앱 설정: ${client}`,
      `Slack 토큰(Keychain): ${(await hasSlackSession()) ? "있음" : "없음 — jade-mcp slack auth"}`,
      `셀프 DM: ${settings ? settings.selfDm : "미확인 — jade-mcp slack auth"}`,
      `데몬: ${agent ? `등록됨 (${INBOX_PLIST_PATH})` : "등록 안 됨 — jade-mcp inbox install"}`,
      ...(agent ?? []).map((l) => `  ${l}`),
      `로그: ${join(LOG_DIR, "inbox.out.log")}`,
    ].join("\n"),
  );
}

async function revoke(): Promise<void> {
  const token = (await readSlackSession())?.accessToken;
  if (!token) return;
  // 이름에 붙여 둔 앞머리가 남아 있으면 뗀다. 실패해도 해제는 계속한다.
  const api = createSlackApi(token);
  await api
    .getNames()
    .then((names) => (stripTag(names.displayName) !== names.displayName ? api.setDisplayName(stripTag(names.displayName)) : undefined))
    .catch(() => {});
  // 폐기에 실패해도 Keychain 에서는 지운다.
  await fetch("https://slack.com/api/auth.revoke", { method: "POST", headers: { authorization: `Bearer ${token}` } }).catch(() => {});
}

async function guarded(usage: string, fn: () => Promise<boolean>): Promise<void> {
  try {
    if (!(await fn())) {
      console.error(usage);
      process.exitCode = 2;
    }
  } catch (e) {
    console.error(`실패: ${(e as Error).message}`);
    process.exitCode = 1;
  }
}

export function runSlackCommand(argv: string[]): Promise<void> {
  const [command, ...flags] = argv;
  return guarded(SLACK_USAGE, async () => {
    if (command === "auth") await auth(flags);
    else if (command === "uninstall") {
      await uninstallInboxAgent();
      await revoke();
      await deleteSlackSession();
      for (const path of [SETTINGS_PATH, STATE_PATH, LOCK_PATH]) await rm(path, { force: true });
      console.log("Slack 연동 해제 완료 — 데몬을 내리고 토큰을 폐기·삭제했습니다.");
    } else return false;
    return true;
  });
}

export function runInboxCommand(argv: string[]): Promise<void> {
  const [command] = argv;
  return guarded(INBOX_USAGE, async () => {
    if (command === "run") await run();
    else if (command === "install") {
      if (!repoLauncherPath()) await writeLauncher();
      // npx 캐시 경로는 정리되면 사라져 작업 디렉터리로 쓰면 launchd 가 실행 자체를 못 한다.
      await installInboxAgent({ programArguments: launcherCommand(["inbox", "run"]), workingDirectory: DIR, logDir: LOG_DIR });
      console.log(`inbox 데몬 등록 완료 (${INBOX_PLIST_PATH})`);
    } else if (command === "uninstall") {
      await uninstallInboxAgent();
      console.log("inbox 데몬 해제 완료 — Slack 토큰은 남겨 둡니다 (지우려면 jade-mcp slack uninstall).");
    } else if (command === "status") await status();
    else return false;
    return true;
  });
}
