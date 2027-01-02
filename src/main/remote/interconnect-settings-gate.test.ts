/**
 * remote.json 在却读不出来时，主进程里每一个能连到互联电脑、或写本机互联记录的入口都在第一个请求之前停下：
 * 不起一个 ssh（记录的是进程这一层：每一种执行器、follow 长连接、本机跑的 ssh / ssh-keyscan 最后都是 spawn），
 * 磁盘上一个字节都不变（下表写明的几样除外），回的是「读不出来」那一种答复。
 * ENTRIES 就是报告里的入口表：新注册一个 IPC 而不进表，第一条测试就红。
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fsp, { access, chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, rename, rm, symlink, writeFile } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

const ROOT = await mkdtemp(join(tmpdir(), "orbita-settings-gate-"));
process.env["HOME"] = join(ROOT, "home");
await mkdir(process.env["HOME"], { recursive: true });

const handlers = new Map<string, (...args: unknown[]) => unknown>();
mock.module("electron", {
  namedExports: {
    ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => unknown) => void handlers.set(channel, handler), on: () => undefined },
    BrowserWindow: { getAllWindows: () => [] },
    app: { getVersion: () => "0.0.0", isPackaged: false, getAppPath: () => ROOT, getPath: () => ROOT },
    shell: { openPath: async () => "", showItemInFolder: () => undefined },
    dialog: { showSaveDialog: async () => ({ canceled: true }) },
    utilityProcess: {},
  },
});

const spawned: string[] = [];
const realSpawn = childProcess.spawn;
mock.method(childProcess, "spawn", ((file: string, args: readonly string[] | undefined, options: unknown) => {
  spawned.push(`${file} ${(args ?? []).join(" ")}`);
  return (realSpawn as (...a: unknown[]) => unknown)(join(ROOT, "no-such-program"), [], options ?? {});
}) as typeof childProcess.spawn);
syncBuiltinESMExports();

const { registerRemoteIpc } = await import("./ipc.ts");
const { registerCliAgentsIpc } = await import("./cli-agents-ipc.ts");
const { registerRemoteTreeIpc } = await import("./tree-ipc.ts");
const { registerRemoteReviewIpc } = await import("./review-ipc.ts");
const { RemoteService } = await import("./service.ts");
const { RemoteChatService } = await import("./chat-service.ts");
const { CloudSetupService } = await import("./setup-service.ts");
const { TeamService } = await import("./team-service.ts");
const { MirrorService } = await import("./mirror.ts");
const { RemoteNotesService } = await import("./notes.ts");
const { RemoteOutputsService } = await import("./outputs.ts");
const { RemoteTreeService } = await import("./tree.ts");
const { RemoteReviewService } = await import("./review.ts");
const { CliAgentsService } = await import("./cli-agents.ts");
const { LinkedComputersService, computerFacts } = await import("./linked-computers.ts");
const { PersonPictureStore } = await import("./pictures.ts");
const { ViewCache } = await import("./view-cache.ts");
const { LastSyncStore } = await import("./last-sync.ts");
const { PreviewCache } = await import("./tree-files.ts");
const { SessionStore } = await import("../session/store.ts");
const { createSystemSshExecutor } = await import("./ssh-exec.ts");
const { loadRemoteConfig, readRemoteConfigState, serializeRemoteConfig } = await import("./config.ts");
const { localTeamRecord, serializeTeamStore, stamp } = await import("./team-store.ts");
const { LINK_WORDS_EN } = await import("../../shared/remote-link-words.ts");

const ME = "ab".repeat(16);
const WRITER = "pc-0123456789ab";
const TEAM = "tm-0123456789abcdef";
const TEAM_PC = "pc-000000000000";
const WS = "0a0a0a0a-0000-4000-8000-000000000001";
const CLOUD_WS = "ws-0123456789ab";
const LINK = "lk-0123456789abcdef";
const SID = "11111111-1111-4111-8111-111111111111";
const HOST = { id: "cloud-a", name: "gpubox", ssh: "dev@gpubox", claudeConfigDir: null, claudePath: null, me: { id: ME, name: "Alex" } };

const configDir = join(ROOT, "config");
await mkdir(configDir, { recursive: true });
const configPath = join(configDir, "remote.json");
const SETTINGS = serializeRemoteConfig({
  hosts: [HOST],
  links: [{ linkId: LINK, localWorkspaceId: WS, computerId: HOST.id, cloudWorkspaceId: CLOUD_WS, cloudWorkspaceName: "game", ownerId: ME, linkedAt: 1, pendingUnlink: false }],
});
await writeFile(configPath, SETTINGS);
const record = localTeamRecord({ name: "lab", me: { id: ME, name: "Alex" }, keys: [], writer: WRITER, now: 1, id: TEAM });
record["computers"] = [{ id: TEAM_PC, name: stamp("gpubox", WRITER, 5, 1), addresses: stamp([HOST.ssh], WRITER, 6, 1), fingerprints: stamp([], WRITER, 7, 1) }];
await writeFile(
  join(configDir, "remote-teams.json"),
  serializeTeamStore({ teams: [{ record, me: ME, hosts: { [TEAM_PC]: HOST.id }, seenAt: 1, writer: WRITER, invites: [{ id: "a".repeat(32), expiresAt: Date.now() + 1e7, at: { [TEAM_PC]: "b".repeat(32) } }] }] }),
);

const sessions = new SessionStore(join(ROOT, "sessions"));
const lastSync = new LastSyncStore({ dir: join(configDir, "remote-last-sync") });
const viewCache = new ViewCache({ dir: join(configDir, "remote-view-cache") });
const pictures = new PersonPictureStore({ dir: configDir });
const service = new RemoteService({ configPath, lastSync, viewCache, pictures });
const setup = new CloudSetupService({ configPath, rosterPath: join(configDir, "remote-roster.json"), agentsSeenPath: join(configDir, "remote-agents-seen.json"), requestSidebarSync: () => void service.syncSoon() });
const chat = new RemoteChatService({
  loadConfig: () => loadRemoteConfig(configPath),
  readConfig: () => readRemoteConfigState(configPath),
  getSnapshot: () => service.currentSnapshot,
  requestSidebarSync: () => void service.syncSoon(),
  resolveLoginDir: (host) => setup.resolveLoginDir(host),
  cache: viewCache,
});
const mirror = new MirrorService({ configPath, sessions, writer: sessions, hasLocalWorkspace: async (id) => id === WS, clientVersion: "0.0.0" });
const notes = new RemoteNotesService({ loadConfig: () => loadRemoteConfig(configPath), getSnapshot: () => service.currentSnapshot, sync: () => service.sync() });
const outputs = new RemoteOutputsService({ loadConfig: () => loadRemoteConfig(configPath), getSnapshot: () => service.currentSnapshot });
const team = new TeamService({
  configPath,
  exec: createSystemSshExecutor(),
  storePath: join(configDir, "remote-teams.json"),
  localKeys: async () => [],
  rosters: () => setup.rosterPeople(),
  removeHost: async (id) => void (await setup.remove(id)),
});
let myName: string | null = "Alex";
const wired = registerRemoteIpc(null, service, chat, configPath, setup, mirror, viewCache, notes, pictures, () => null, outputs, () => undefined, null, { read: async () => myName, write: async (name) => void (myName = name) }, team);
const cliAgents = new CliAgentsService({
  exec: createSystemSshExecutor(),
  loadConfig: async () => (await loadRemoteConfig(configPath)) ?? { hosts: [], links: [] },
  cachedProbe: (id: string) => setup.cachedProbe(id),
  probe: (id: string) => setup.probe({ id, automatic: true }),
  snapshot: () => service.currentSnapshot,
  push: { versions: () => undefined, update: () => undefined, models: () => undefined },
  modelsPath: join(configDir, "remote-agent-models.json"),
});
registerCliAgentsIpc(cliAgents);
registerRemoteReviewIpc(new RemoteReviewService({ loadConfig: () => loadRemoteConfig(configPath), getSnapshot: () => service.currentSnapshot }));
registerRemoteTreeIpc({
  tree: new RemoteTreeService({ loadConfig: () => loadRemoteConfig(configPath), getSnapshot: () => service.currentSnapshot }),
  outputs,
  cache: new PreviewCache({ dir: join(configDir, "remote-file-cache") }),
  fixture: false,
});
const linkedComputers = new LinkedComputersService({
  facts: async (fresh) => {
    const [computers, teams] = await Promise.all([wired.linked.computers(), wired.linked.teams()]);
    const probes = await Promise.all(computers.map((computer) => wired.linked.probe(computer.id, fresh).catch(() => null)));
    return computers.map((computer, index) => computerFacts({ computer, probe: probes[index] ?? null, teams, snapshot: wired.linked.snapshot(), ownModel: false }));
  },
  exec: createSystemSshExecutor(),
  words: async () => LINK_WORDS_EN,
});

/** 读不出来的那一句（主进程各处的原话都说 remote.json 读不出 / 打不开） */
const UNREADABLE = /remote\.json (is there but )?can't be (read|opened)/;

type Settled = { ok: true; value: unknown } | { ok: false; error: string };

/**
 * 回的是哪一种「读不出来」：
 * damaged = failure 是 config-damaged；flagged = 带 configUnreadable；said = 答复里就是那一句（没有 config-damaged 可用的旧答复型）；
 * probe-refused = 连不上的那一种探测带 configUnreadable（加电脑那一步只认这个标记说那一句）；rejects = 以那一句拒绝（调用方本来就把拒绝当失败）；quiet = 这个入口本来就不回数据（取消、退订、只读本机内存）；
 * stay = 选线路：不量、留在邀请里的第一条；not-found = 按 id 找那台，读出来的部分里没有它（见报告「另外的问题」）
 */
type Answer = "damaged" | "flagged" | "said" | "probe-refused" | "rejects" | "quiet" | "stay" | "not-found";

function answered(kind: Answer, got: Settled): boolean {
  if (kind === "rejects") return !got.ok && UNREADABLE.test(got.error);
  if (!got.ok) return false;
  const value = got.value;
  const text = JSON.stringify(value) ?? "";
  const field = (name: string): unknown => (typeof value === "object" && value !== null ? Reflect.get(value, name) : undefined);
  if (kind === "damaged") return field("failure") === "config-damaged";
  if (kind === "flagged") return field("configUnreadable") === true;
  if (kind === "probe-refused") return field("reachable") === false && field("configUnreadable") === true && UNREADABLE.test(text);
  if (kind === "said") return UNREADABLE.test(text);
  if (kind === "stay") return field("line") === 0 && Array.isArray(field("tries")) && (field("tries") as unknown[]).length === 0;
  if (kind === "not-found") return field("failure") === "not-found" || field("failure") === "missing";
  return value === undefined || value === null || value === false || text === "[]" || text === "{}" || !UNREADABLE.test(text);
}

type Status = "gated" | "fixed" | "left";

interface Entry {
  /** IPC 通道名（同一个通道换一种入参时后面加 #）；别的入口（定时、启动、智能体工具）用「类别: 名字」 */
  name: string;
  status: Status;
  answer: Answer;
  /** status = left，或照写 writes / 照跑 spawns 时写：为什么 */
  why?: string;
  /** 读不出来时照写的文件（相对 config 目录）与照跑的本机程序：都是 left 的理由里说的那几样 */
  writes?: readonly string[];
  spawns?: RegExp;
  /** 不是 IPC 的入口：怎么叫它 */
  run?: () => Promise<unknown>;
  args?: unknown;
}

const REF = { host: "gpubox", dir: "/srv/game" };
const SREF = { ...REF, sessionId: SID };
const DRAFT = { name: "labbox", ssh: "dev@labbox", claudeConfigDir: null };
const FP = "SHA256:" + "A".repeat(43);
const RELAY = { host: "relay.example", port: 22, account: "relay" };
const PLACE = { host: "gpubox", dir: "/srv/game", root: "/srv/game", path: "/srv/game/a" };
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const NOTE = "0123456789abcdef";
const TWO_LINES = { lines: [{ kind: "direct", ssh: "dev@labbox" }, { kind: "relay", ssh: "dev@relay.example:2201" }], fingerprints: [FP] };
const OWN_DATA = "own data on this computer, not derived from remote.json";

const ENTRIES: readonly Entry[] = [
  { name: "me-profile:get", status: "left", answer: "rejects", why: "read only; rejects with the unreadable sentence, nothing sent" },
  { name: "me-profile:set-name", status: "fixed", answer: "damaged", args: { name: "Alexander" } },
  { name: "remote-agents:agent-models", status: "gated", answer: "rejects", args: { computerId: HOST.id, agent: "claude-code" } },
  { name: "remote-agents:agent-update", status: "gated", answer: "rejects", args: { computerId: HOST.id, agent: "claude-code" } },
  { name: "remote-agents:agent-update-seen", status: "gated", answer: "quiet", args: { computerId: HOST.id, agent: "claude-code" } },
  { name: "remote-agents:agent-update-states", status: "gated", answer: "quiet" },
  { name: "remote-agents:agent-versions", status: "gated", answer: "rejects", args: { computerId: HOST.id } },
  { name: "remote-agents:sign-in-start", status: "gated", answer: "rejects", args: { computerId: HOST.id, agent: "claude-code" } },
  { name: "remote-picture:clear", status: "left", answer: "quiet", writes: ["remote-picture-state.json", "remote-picture.bin"], why: `my own picture: ${OWN_DATA}; the upload waits for a sync, which sends nothing` },
  { name: "remote-picture:get", status: "gated", answer: "quiet" },
  { name: "remote-picture:set", status: "left", answer: "quiet", args: PNG, writes: ["remote-picture-state.json", "remote-picture.bin"], why: `my own picture: ${OWN_DATA}; the upload waits for a sync, which sends nothing` },
  { name: "remote-setup:add", status: "gated", answer: "flagged", args: DRAFT },
  { name: "remote-setup:add-named", status: "gated", answer: "damaged", args: { draft: DRAFT, identity: { name: "Alex" } } },
  { name: "remote-setup:add-workspace", status: "gated", answer: "not-found", args: { computerId: HOST.id, dir: "/srv/new", name: "new" } },
  { name: "remote-setup:adopt", status: "gated", answer: "damaged", args: { computerId: HOST.id, personId: ME } },
  { name: "remote-setup:attach-dir", status: "gated", answer: "not-found", args: { host: "gpubox", workspaceId: CLOUD_WS, dir: "/srv/b" } },
  { name: "remote-setup:auth-methods", status: "gated", answer: "quiet", args: HOST.id },
  { name: "remote-setup:auth-methods-at", status: "fixed", answer: "said", args: { ssh: "dev@labbox" } },
  { name: "remote-setup:authorize-key", status: "gated", answer: "not-found", args: { computerId: HOST.id, key: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" } },
  { name: "remote-setup:detach-dir", status: "gated", answer: "not-found", args: { host: "gpubox", workspaceId: CLOUD_WS, dir: "/srv/b" } },
  { name: "remote-setup:generate-key", status: "left", answer: "quiet", spawns: /^ssh-keygen /, writes: ["../home/.ssh"], why: "makes my own ssh key locally (ssh-keygen); contacts no computer and writes no interconnect record" },
  { name: "remote-setup:get", status: "gated", answer: "flagged" },
  { name: "remote-setup:host-fingerprints", status: "gated", answer: "quiet", args: HOST.id },
  { name: "remote-setup:host-key-recorded", status: "left", answer: "quiet", args: { ssh: "dev@labbox", expected: [FP] }, spawns: /^ssh -G /, why: "asks the local ssh (ssh -G, ssh-keygen -F) what this computer already trusts; no contact, no write; only reached after a probe, which is refused" },
  { name: "remote-setup:host-key-scan", status: "fixed", answer: "said", args: { ssh: "dev@labbox" } },
  { name: "remote-setup:host-key-trust", status: "gated", answer: "quiet", args: { token: "c".repeat(32) } },
  { name: "remote-setup:invite-create", status: "gated", answer: "not-found", args: { computerId: HOST.id } },
  { name: "remote-setup:invite-hold", status: "left", answer: "quiet", args: { ssh: "dev@labbox", code: "ABCD-EFGH" }, why: "keeps the key from the code the person typed (0600, beside remote.json); contacts nothing; the redeem that uses it is refused" },
  { name: "remote-setup:invite-redeem", status: "fixed", answer: "said", args: { ssh: "dev@labbox" } },
  { name: "remote-setup:invite-withdraw", status: "gated", answer: "not-found", args: { computerId: HOST.id, inviteId: "d".repeat(32) } },
  { name: "remote-setup:link-workspace", status: "gated", answer: "quiet", args: { localWorkspaceId: "0b0b0b0b-0000-4000-8000-000000000002", computerId: HOST.id, cloudWorkspaceId: CLOUD_WS } },
  { name: "remote-setup:links", status: "gated", answer: "quiet" },
  { name: "remote-setup:list-dirs", status: "gated", answer: "not-found", args: { computerId: HOST.id, path: null } },
  { name: "remote-setup:local-keys", status: "gated", answer: "quiet" },
  { name: "remote-setup:pending-forget", status: "left", answer: "quiet", args: { ssh: "dev@labbox" }, writes: ["remote-pending.json"], why: `what the person typed in the add-computer steps: ${OWN_DATA}` },
  { name: "remote-setup:pending-list", status: "gated", answer: "quiet" },
  { name: "remote-setup:pending-save", status: "left", answer: "quiet", args: { ssh: "dev@labbox", name: "labbox", fingerprints: [], verified: null }, writes: ["remote-pending.json"], why: `what the person typed in the add-computer steps: ${OWN_DATA}` },
  { name: "remote-setup:probe", status: "fixed", answer: "probe-refused", args: { draft: DRAFT, automatic: true } },
  { name: "remote-setup:probe#by-id", status: "fixed", answer: "probe-refused", args: { id: HOST.id, automatic: false } },
  { name: "remote-setup:relay-draft-save", status: "left", answer: "quiet", args: { computerId: HOST.id, draft: { host: "relay.example", port: "22", account: "relay" } }, writes: ["remote-relay-drafts.json"], why: `what the person typed in the relay form: ${OWN_DATA}` },
  { name: "remote-setup:relay-drafts", status: "gated", answer: "quiet" },
  { name: "remote-setup:relay-key", status: "gated", answer: "not-found", args: HOST.id },
  { name: "remote-setup:relay-test", status: "gated", answer: "quiet", args: { computerId: HOST.id, relay: RELAY } },
  { name: "remote-setup:relay-tunnel-install", status: "gated", answer: "not-found", args: { computerId: HOST.id, relay: RELAY, relaySshPort: 22 } },
  { name: "remote-setup:relay-tunnel-remove", status: "gated", answer: "not-found", args: { computerId: HOST.id } },
  { name: "remote-setup:relay-tunnel-status", status: "gated", answer: "not-found", args: HOST.id },
  { name: "remote-setup:remove", status: "gated", answer: "flagged", args: HOST.id },
  { name: "remote-setup:remove-person", status: "gated", answer: "not-found", args: { computerId: HOST.id, personId: "cd".repeat(16) } },
  { name: "remote-setup:remove-workspace", status: "gated", answer: "not-found", args: { host: "gpubox", dir: "/srv/game" } },
  { name: "remote-setup:route-set", status: "gated", answer: "damaged", args: { computerId: HOST.id, route: { kind: "direct", address: "10.0.0.2" } } },
  { name: "remote-setup:set-mark", status: "gated", answer: "not-found", args: { computerId: HOST.id, personId: ME, mark: "manager", value: true } },
  { name: "remote-setup:set-name", status: "gated", answer: "damaged", args: { computerId: HOST.id, name: "Alex" } },
  { name: "remote-setup:sync-now", status: "gated", answer: "quiet", args: { localWorkspaceId: WS } },
  { name: "remote-setup:unlink-workspace", status: "left", answer: "quiet", args: { localWorkspaceId: WS }, writes: ["remote-unlinks.json"], why: "records the person's stop-sharing intent (remote-unlinks.json), carried out once remote.json reads again; sends nothing" },
  { name: "remote-setup:update", status: "gated", answer: "flagged", args: { id: HOST.id, name: "renamed", ssh: HOST.ssh, claudeConfigDir: null } },
  { name: "remote-team:account-check", status: "fixed", answer: "damaged", args: { teamId: TEAM, draft: DRAFT } },
  { name: "remote-team:add-computer", status: "gated", answer: "damaged", args: { teamId: TEAM, draft: DRAFT } },
  { name: "remote-team:create", status: "fixed", answer: "damaged", args: { name: "another", myName: "Alex" } },
  { name: "remote-team:invite-create", status: "fixed", answer: "damaged", args: { teamId: TEAM } },
  { name: "remote-team:invite-withdraw", status: "fixed", answer: "damaged", args: { teamId: TEAM, inviteId: "a".repeat(32) } },
  { name: "remote-team:join", status: "gated", answer: "damaged", args: { draft: DRAFT, name: "Alex" } },
  { name: "remote-team:list", status: "gated", answer: "quiet" },
  { name: "remote-team:remove-computer", status: "fixed", answer: "damaged", args: { teamId: TEAM, computerId: TEAM_PC } },
  { name: "remote-team:remove-member", status: "fixed", answer: "damaged", args: { teamId: TEAM, personId: "cd".repeat(16) } },
  { name: "remote-team:rename", status: "fixed", answer: "damaged", args: { teamId: TEAM, name: "renamed" } },
  { name: "remote-team:set-role", status: "fixed", answer: "damaged", args: { teamId: TEAM, personId: ME, role: "member" } },
  { name: "remote-team:sync", status: "fixed", answer: "damaged" },
  { name: "remote:comment-post", status: "gated", answer: "rejects", args: { ...REF, workspaceId: CLOUD_WS, about: SID, text: "hi", thread: NOTE } },
  { name: "remote:delete-session", status: "gated", answer: "rejects", args: SREF },
  { name: "remote:file-preview", status: "gated", answer: "said", args: { file: { kind: "tree", ...PLACE }, known: null }, writes: ["remote-file-cache", "remote-file-cache/stage", "remote-file-cache/view"], why: "nothing sent; on first use it makes its own empty preview folders, which hold no interconnect state" },
  { name: "remote:line-check", status: "gated", answer: "quiet", args: { computerId: HOST.id } },
  { name: "remote:line-check#draft", status: "fixed", answer: "said", args: { ssh: "dev@labbox" } },
  { name: "remote:line-check-cancel", status: "gated", answer: "quiet", args: { computerId: HOST.id } },
  { name: "remote:line-check-last", status: "gated", answer: "quiet", args: { computerId: HOST.id } },
  { name: "remote:line-compare", status: "gated", answer: "quiet", args: { computerId: HOST.id } },
  { name: "remote:lines-add", status: "gated", answer: "not-found", args: { computerId: HOST.id, line: { kind: "direct", address: "10.0.0.3" } } },
  { name: "remote:lines-back", status: "gated", answer: "not-found", args: { computerId: HOST.id } },
  { name: "remote:lines-choose", status: "gated", answer: "not-found", args: { computerId: HOST.id, address: "10.0.0.3" } },
  { name: "remote:lines-invitation", status: "fixed", answer: "said", args: TWO_LINES },
  { name: "remote:lines-join", status: "fixed", answer: "stay", args: TWO_LINES },
  { name: "remote:lines-list", status: "gated", answer: "quiet", args: { computerId: HOST.id } },
  { name: "remote:lines-remove", status: "gated", answer: "not-found", args: { computerId: HOST.id, address: "10.0.0.3" } },
  { name: "remote:list", status: "gated", answer: "flagged" },
  { name: "remote:note-post", status: "gated", answer: "rejects", args: { ...REF, workspaceId: CLOUD_WS, to: "everyone", about: null, text: "hi" } },
  { name: "remote:note-update", status: "gated", answer: "rejects", args: { ...REF, workspaceId: CLOUD_WS, noteId: NOTE, action: "done" } },
  { name: "remote:notes-seen", status: "gated", answer: "quiet", args: { ...REF, workspaceId: CLOUD_WS, noteIds: [NOTE] } },
  { name: "remote:output-cancel", status: "gated", answer: "quiet", args: { downloadId: SID } },
  { name: "remote:output-download", status: "gated", answer: "rejects", args: { ...SREF, outputId: NOTE, downloadId: SID } },
  { name: "remote:output-open", status: "gated", answer: "quiet", args: { downloadId: SID } },
  { name: "remote:output-reveal", status: "gated", answer: "quiet", args: { downloadId: SID } },
  { name: "remote:outputs", status: "gated", answer: "rejects", args: SREF },
  { name: "remote:read", status: "gated", answer: "rejects", args: SREF },
  { name: "remote:rename-session", status: "gated", answer: "rejects", args: { ...SREF, title: "t" } },
  { name: "remote:retry", status: "gated", answer: "flagged", args: REF },
  { name: "remote:review-diff", status: "gated", answer: "rejects", args: { ...REF, folder: "/srv/game", path: "a.txt" } },
  { name: "remote:review-list", status: "gated", answer: "rejects", args: REF },
  { name: "remote:runner-prepare", status: "fixed", answer: "said", args: { ssh: "dev@labbox", name: "labbox" } },
  { name: "remote:send", status: "gated", answer: "rejects", args: { ...SREF, isNew: true, text: "hello" } },
  { name: "remote:stop", status: "gated", answer: "rejects", args: { ...SREF, turnId: "0123456789ab" } },
  { name: "remote:subscribe", status: "gated", answer: "quiet" },
  { name: "remote:thread-mark", status: "gated", answer: "rejects", args: { ...REF, workspaceId: CLOUD_WS, thread: NOTE, state: "done" } },
  { name: "remote:tree-download", status: "gated", answer: "said", args: { place: PLACE, downloadId: SID } },
  { name: "remote:tree-download-cancel", status: "gated", answer: "quiet", args: { downloadId: SID } },
  { name: "remote:tree-download-reveal", status: "gated", answer: "quiet", args: { downloadId: SID } },
  { name: "remote:tree-list", status: "gated", answer: "rejects", args: { ...PLACE, offset: 0, limit: 10 } },
  { name: "remote:unsubscribe", status: "gated", answer: "quiet" },
  { name: "remote:unwatch", status: "gated", answer: "quiet" },
  { name: "remote:watch", status: "fixed", answer: "quiet", args: SREF },
  { name: "tick: team schedule round", status: "fixed", answer: "damaged", run: () => team.sync() },
  { name: "startup: team schedule", status: "fixed", answer: "quiet", run: async () => void (await team.startSchedule(0, 3_600_000)()) },
  { name: "tick: sidebar sync", status: "gated", answer: "flagged", run: () => service.sync() },
  { name: "startup: mirror", status: "gated", answer: "quiet", run: async () => void (await mirror.start()) },
  { name: "session hook: mirror record appended", status: "gated", answer: "quiet", run: async () => mirror.onRecordAppended(SID) },
  { name: "session hook: mirror open on send", status: "gated", answer: "quiet", run: () => mirror.openOnSend(SID, [SID]) },
  { name: "startup: me name refresh", status: "gated", answer: "rejects", run: () => wired.me.refresh() },
  { name: "tick: me name follow-up on reach", status: "gated", answer: "quiet", run: () => wired.me.reached(HOST.id) },
  { name: "startup: lines init", status: "gated", answer: "quiet", run: async () => wired.lines?.init() },
  { name: "tick: lines refresh routes", status: "gated", answer: "quiet", run: async () => wired.lines?.refreshRoutes() },
  { name: "tick: lines failover", status: "gated", answer: "quiet", run: async () => wired.lines?.failover(HOST.id, { reason: "timeout", detail: "timeout" }) },
  { name: "tool: linked_computers list", status: "gated", answer: "quiet", run: () => linkedComputers.handle({ action: "list" }) },
  { name: "tool: linked_computers run", status: "gated", answer: "quiet", run: () => linkedComputers.handle({ action: "run", computer: "gpubox", command: "true", timeoutS: 5 }) },
  { name: "tool: linked_computers read", status: "gated", answer: "quiet", run: () => linkedComputers.handle({ action: "read", computer: "gpubox", path: "/srv/game/a" }) },
  { name: "tool: linked_computers write", status: "gated", answer: "quiet", run: () => linkedComputers.handle({ action: "write", computer: "gpubox", path: "/srv/game/a", content: "x" }) },
  { name: "tool: read_others available", status: "gated", answer: "rejects", run: () => wired.reader.available() },
  { name: "tool: read_others listing", status: "gated", answer: "rejects", run: () => wired.reader.listing() },
  { name: "tool: read_others read", status: "gated", answer: "rejects", run: () => wired.reader.read(SREF) },
  { name: "handoff: linked Claude Code", status: "gated", answer: "quiet", run: () => wired.handoffCloud.claudeCode("gpubox") },
  { name: "handoff: send", status: "gated", answer: "rejects", run: () => wired.handoffCloud.send(SREF, { isNew: true, text: "hello" }) },
  { name: "handoff: stop", status: "gated", answer: "rejects", run: () => wired.handoffCloud.stop(SREF, "0123456789ab") },
  { name: "handoff: outcome (watcher tick)", status: "gated", answer: "rejects", run: () => wired.handoffCloud.outcome(SREF, "0123456789ab") },
  { name: "handoff: started turns (watcher tick)", status: "gated", answer: "rejects", run: () => wired.handoffCloud.startedTurns(SREF, "r-0123456789ab") },
  { name: "comments: carry to the linked computer", status: "gated", answer: "rejects", run: () => wired.carryRemote.upload(WS, []) },
  { name: "comments: carry back", status: "gated", answer: "rejects", run: () => wired.carryRemote.commentsOf(WS, new Set([SID])) },
];

/** 轮到下一个宏任务为止让已经排上的都跑完（不是计时）：几十轮之内没起来的，就不是这一次叫出来的 */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 50; turn += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** config 目录与 HOME 下每一样：普通文件记内容，软链记指向，目录往下走 */
async function tree(dir: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    const full = join(dir, name);
    const info = await lstat(full).catch(() => null);
    if (info === null) continue;
    const key = relative(configDir, full);
    if (info.isSymbolicLink()) out.set(key, `link:${await readlink(full)}`);
    else if (info.isDirectory()) {
      out.set(key, "dir");
      for (const [inner, value] of await tree(full)) out.set(inner, value);
    } else out.set(key, (await readFile(full).catch(() => Buffer.from("?"))).toString("base64"));
  }
  return out;
}

async function everything(): Promise<Map<string, string>> {
  return new Map([...(await tree(configDir)), ...(await tree(process.env["HOME"] ?? ROOT))]);
}

function changedBetween(before: Map<string, string>, after: Map<string, string>): string[] {
  return [...new Set([...before.keys(), ...after.keys()])].filter((key) => before.get(key) !== after.get(key)).sort();
}

/** 路径比较用的同一种写法：tree() 的键来自 relative()（Windows 上是反斜杠），表里的 writes 写的是正斜杠 */
function pathKey(path: string): string {
  return path.split(/[\\/]/).join("/");
}

/** 变了的里面，不是这一项写明照写的那几样 */
function unexpectedWrites(entry: Pick<Entry, "writes">, changed: readonly string[]): string[] {
  const allowed = new Set((entry.writes ?? []).map(pathKey));
  return changed.filter((key) => !allowed.has(pathKey(key)));
}

const sender = { isDestroyed: () => false, send: () => undefined, once: () => undefined, on: () => undefined, removeListener: () => undefined, off: () => undefined, id: 1 };

async function call(entry: Entry): Promise<Settled> {
  try {
    const handler = handlers.get(channelOf(entry));
    const value = entry.run !== undefined ? await entry.run() : await handler?.({ sender }, entry.args);
    return { ok: true, value };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

interface Fault {
  name: string;
  apply: () => Promise<void>;
  heal: () => Promise<void>;
  /** 这台机器上做不出来这一格（比如以 root 跑，000 也读得了）：回为什么 */
  unavailable?: () => Promise<string | null>;
}

const aside = `${configPath}.aside`;
const gone = join(configDir, "gone.json");
const goneFolder = join(configDir, "gone-folder");

/**
 * 悬空的那一条怎么造：能造软链就用软链；Windows 上没有造软链的权限（EPERM）时用指向不在的目录的 junction——
 * 读它同样是 ENOENT、lstat 同样看得见它，nothingAt 走的是同一条路；两样都造不出来就回为什么
 */
async function linkKind(): Promise<{ kind: "symlink" | "junction" } | { refused: string }> {
  const probe = join(ROOT, "link-probe");
  try {
    await symlink(join(ROOT, "nothing-here"), probe);
    await rm(probe);
    return { kind: "symlink" };
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EPERM")) throw error;
  }
  try {
    await symlink(join(ROOT, "no-folder-here"), probe, "junction");
    await rm(probe);
    return { kind: "junction" };
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EPERM") return { refused: "this system lets the test make neither a symlink nor a junction (EPERM)" };
    throw error;
  }
}
const LINK_KIND = await linkKind();

/** remote.json 的位置上放一条悬空的（软链或 junction）；回它的指向，之后拿来比「原样留着」 */
async function danglingAtConfig(): Promise<string> {
  if ("refused" in LINK_KIND) throw new Error(LINK_KIND.refused);
  if (LINK_KIND.kind === "symlink") await symlink(gone, configPath);
  else await symlink(goneFolder, configPath, "junction");
  return readlink(configPath);
}
const LINK_NAME = "refused" in LINK_KIND ? "link" : LINK_KIND.kind;

function injected(code: "EBUSY" | "EPERM" | "EACCES"): Fault {
  let restore: (() => void) | null = null;
  return {
    name: `injected ${code}`,
    apply: async () => {
      const real = fsp.readFile;
      const spy = mock.method(fsp, "readFile", (async (path: unknown, ...rest: unknown[]) => {
        if (path === configPath) throw Object.assign(new Error(`${code}: cannot open ${configPath}`), { code, syscall: "open", path: configPath });
        return (real as (...a: unknown[]) => Promise<unknown>)(path, ...rest);
      }) as typeof fsp.readFile);
      syncBuiltinESMExports();
      restore = () => {
        spy.mock.restore();
        syncBuiltinESMExports();
      };
    },
    heal: async () => {
      restore?.();
      restore = null;
    },
  };
}

const FAULTS: readonly Fault[] = [
  injected("EBUSY"),
  injected("EPERM"),
  injected("EACCES"),
  {
    name: "real mode 000",
    apply: () => chmod(configPath, 0),
    heal: () => chmod(configPath, 0o600),
    unavailable: async () => {
      await chmod(configPath, 0);
      const readable = await access(configPath, fsConstants.R_OK).then(
        () => true,
        () => false,
      );
      await chmod(configPath, 0o600);
      if (!readable) return null;
      return process.platform === "win32" ? "on Windows chmod does not take read access away" : "this process can read a mode-000 file (running as root)";
    },
  },
  {
    name: "real directory",
    apply: async () => {
      await rename(configPath, aside);
      await mkdir(configPath);
    },
    heal: async () => {
      await rm(configPath, { recursive: true });
      await rename(aside, configPath);
    },
  },
  {
    name: `real dangling ${LINK_NAME}`,
    apply: async () => {
      await rename(configPath, aside);
      danglingTarget = await danglingAtConfig();
    },
    heal: async () => {
      await rm(configPath);
      await rename(aside, configPath);
    },
    unavailable: async () => ("refused" in LINK_KIND ? LINK_KIND.refused : null),
  },
];

let danglingTarget: string | null = null;

const mainProcessChannels = (): string[] => [...handlers.keys()].sort();

function channelOf(entry: Entry): string {
  return entry.name.split("#")[0] ?? entry.name;
}

test("every entry registered by the interconnect IPC is in the table, and the table names each entry once", () => {
  const names = ENTRIES.map((entry) => entry.name);
  assert.equal(new Set(names).size, names.length, "an entry is listed twice");
  const ipcRows = [...new Set(ENTRIES.filter((entry) => entry.run === undefined).map(channelOf))].sort();
  assert.deepEqual(ipcRows, mainProcessChannels(), "a new IPC handler must be added to ENTRIES (and to the report's table)");
  for (const entry of ENTRIES) {
    const excused = entry.status === "left" || entry.writes !== undefined || entry.spawns !== undefined;
    if (excused) assert.ok(entry.why !== undefined && entry.why.length > 0, `${entry.name}: says why`);
  }
});

for (const fault of FAULTS) {
  test(`remote.json unreadable (${fault.name}): no entry sends a request or changes a byte, each answers "cannot be read"`, async (t) => {
    const reason = (await fault.unavailable?.()) ?? null;
    if (reason !== null) {
      t.skip(reason);
      return;
    }
    const warn = mock.method(console, "warn", () => undefined);
    const log = mock.method(console, "log", () => undefined);
    await settle();
    await fault.apply();
    try {
      const problems: string[] = [];
      for (const entry of ENTRIES) {
        for (let round = 0; round < 2; round += 1) {
          const before = await everything();
          const at = spawned.length;
          const got = await call(entry);
          await settle();
          const sent = spawned.slice(at).filter((line) => entry.spawns === undefined || !entry.spawns.test(line));
          const wrote = unexpectedWrites(entry, changedBetween(before, await everything()));
          if (sent.length > 0) problems.push(`${entry.name}: sent ${sent.join(" | ")}`);
          if (wrote.length > 0) problems.push(`${entry.name}: changed ${wrote.join(", ")}`);
          if (!answered(entry.answer, got)) problems.push(`${entry.name}: answered ${JSON.stringify(got).slice(0, 200)} (expected ${entry.answer})`);
        }
      }
      assert.deepEqual(problems, []);
      if (fault.name === `real dangling ${LINK_NAME}`) {
        assert.ok((await lstat(configPath)).isSymbolicLink(), "the link is still the link");
        assert.equal(await readlink(configPath), danglingTarget);
      }
    } finally {
      await fault.heal();
      warn.mock.restore();
      log.mock.restore();
    }
    const at = spawned.length;
    assert.equal((await setup.get()).computers.length, 1, "after healing the settings read again");
    await setup.probe({ draft: DRAFT, automatic: true });
    assert.ok(spawned.length > at, "after healing a draft probe goes out again");
  });
}

test(`a dangling ${LINK_NAME} at remote.json recovers by itself once it is removed: there are no settings then`, { skip: "refused" in LINK_KIND ? LINK_KIND.refused : false }, async () => {
  await rename(configPath, aside);
  await danglingAtConfig();
  try {
    assert.equal((await setup.get()).configUnreadable, true);
    await rm(configPath);
    const none = await setup.get();
    assert.equal(none.configUnreadable, undefined);
    assert.deepEqual(none.computers, []);
  } finally {
    await rm(configPath, { force: true });
    await rename(aside, configPath);
  }
});

test(
  "a dangling symlink at remote.json recovers by itself once its target appears: the settings read through it and the link stays",
  { skip: "refused" in LINK_KIND ? LINK_KIND.refused : LINK_KIND.kind === "junction" ? "no symlink privilege here; a junction points at a folder, so no settings file can appear behind it" : false },
  async () => {
    await rename(configPath, aside);
    await danglingAtConfig();
    try {
      assert.equal((await setup.get()).configUnreadable, true);
      await writeFile(gone, SETTINGS);
      const through = await setup.get();
      assert.equal(through.configUnreadable, undefined);
      assert.deepEqual(
        through.computers.map((computer) => computer.id),
        [HOST.id],
      );
      assert.ok((await lstat(configPath)).isSymbolicLink());
    } finally {
      await rm(configPath, { force: true });
      await rm(gone, { force: true });
      await rename(aside, configPath);
    }
  },
);

test("a changed path and a declared write compare in the same form, whichever separator the platform uses", () => {
  const preview = ENTRIES.find((entry) => entry.name === "remote:file-preview");
  const key = ENTRIES.find((entry) => entry.name === "remote-setup:generate-key");
  assert.ok(preview !== undefined && key !== undefined);
  assert.deepEqual(unexpectedWrites(preview, ["remote-file-cache", "remote-file-cache\\stage", "remote-file-cache/view", "remote.json"]), ["remote.json"]);
  assert.deepEqual(unexpectedWrites(key, ["..\\home\\.ssh", "../home/.ssh", "..\\home\\.ssh\\id_ed25519"]), ["..\\home\\.ssh\\id_ed25519"]);
  assert.deepEqual(unexpectedWrites({}, ["remote-file-cache\\stage"]), ["remote-file-cache\\stage"]);
});

test("one entry of remote.json does not parse: the team round and the team actions send nothing and write nothing; the readable computer still lists", async () => {
  const partly = JSON.stringify({ ...JSON.parse(SETTINGS), hosts: [...JSON.parse(SETTINGS).hosts, { id: 7 }] });
  await writeFile(configPath, partly);
  const warn = mock.method(console, "warn", () => undefined);
  try {
    const before = await everything();
    const at = spawned.length;
    for (const run of [() => team.sync(), () => team.sync(TEAM), () => team.rename(TEAM, "renamed"), () => team.inviteCreate(TEAM), () => team.accountCheck(TEAM, DRAFT)]) {
      const got = await run();
      assert.equal(got.ok ? null : got.failure, "config-damaged", JSON.stringify(got));
    }
    await settle();
    assert.deepEqual(spawned.slice(at), []);
    assert.deepEqual(changedBetween(before, await everything()), []);
    assert.deepEqual(
      (await setup.get()).computers.map((computer) => computer.id),
      [HOST.id],
    );
  } finally {
    warn.mock.restore();
    await writeFile(configPath, SETTINGS);
  }
});

test("clean-up", async () => {
  service.stop();
  chat.stopAll();
  await mirror.stop();
  await settle();
  await rm(ROOT, { recursive: true, force: true });
});
