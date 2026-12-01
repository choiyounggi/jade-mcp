import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/** 채널별 읽은 위치와 처리한 메시지 기록. 메시지 본문은 담지 않는다. */
export interface InboxState {
  cursors: Record<string, string>;
  processed: string[];
}

export const PROCESSED_LIMIT = 500;

export function emptyState(): InboxState {
  return { cursors: {}, processed: [] };
}

function key(channel: string, ts: string): string {
  return `${channel}:${ts}`;
}

export function isProcessed(state: InboxState, channel: string, ts: string): boolean {
  return state.processed.includes(key(channel, ts));
}

export function markProcessed(state: InboxState, channel: string, ts: string): void {
  state.processed.push(key(channel, ts));
  if (state.processed.length > PROCESSED_LIMIT) state.processed.splice(0, state.processed.length - PROCESSED_LIMIT);
}

/** 파일이 없거나 깨졌으면 처음 실행으로 본다 — 커서가 「지금」으로 다시 잡혀 지난 메시지를 실행하지 않는다. */
export async function loadState(path: string): Promise<InboxState> {
  try {
    const raw = JSON.parse(await readFile(path, "utf8")) as Partial<InboxState> | null;
    const cursors: Record<string, string> = {};
    for (const [channel, ts] of Object.entries(raw?.cursors ?? {})) {
      if (typeof ts === "string") cursors[channel] = ts;
    }
    const processed = Array.isArray(raw?.processed) ? raw.processed.filter((p) => typeof p === "string") : [];
    return { cursors, processed: processed.slice(-PROCESSED_LIMIT) };
  } catch {
    return emptyState();
  }
}

/** 임시 파일에 쓴 뒤 rename 한다 — 쓰는 도중 죽어도 반쯤 쓰인 상태 파일이 남지 않는다. */
export async function saveState(path: string, state: InboxState): Promise<void> {
  const dir = dirname(path);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(state), { mode: 0o600 });
  // writeFile 의 mode 는 새로 만들 때만 적용된다 — 남아 있던 임시 파일의 권한도 맞춘다.
  await chmod(tmp, 0o600);
  await rename(tmp, path);
}
