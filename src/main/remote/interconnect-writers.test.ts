/**
 * 互联关了之后，被打断的那一轮什么都不写：src/main/remote 与 src/main/handoff 里每一处写盘的地方都登记在这里，连同开关在哪里看。
 * 新加一处写盘（直接调写文件的那几个函数）、或者哪个文件的写盘处数变了，这里就红：先想清楚开关在哪看，再改登记。
 * 能抓的：直接写盘的调用处多了、少了、换了文件；登记过的那几处看开关的判断被删了；
 * team-service / lines 里写、广播、叫别处去写的调用不经那一道门（门只有一个调用处，门里第一句问开关）。
 * 抓不到的：经别的模块转手的写（只数直接调用；转手的那几条由「经存取层写」那张表按调用处数）、判断写对了没有（那归各自的行为测试）、
 * 换了名字或经别名转手的调用（const put = this.store.mutate.bind(...)）、门里那一句问在了 await 之前、
 * 别的目录里的写、Python 助手在互联电脑上的写（helper.ts 里的那份源码不在这里数）。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { readSource } from "../../shared/source-text.test-util.ts";

const REPO = join(import.meta.dirname, "..", "..", "..");

const WRITE = /(?<![\w.])(?:writeJsonAtomic|writeBytesAtomic|writeTextAtomic|writeFileSync|writeFile|appendFileSync|appendFile|rmSync|rm|unlinkSync|unlink|renameSync|rename|copyFile|mkdirSync|mkdir|mutateRemoteConfig|saveRemoteConfig|appendKnownHost|chmod|symlink)\(/g;

/** 文件 → 直接写盘的调用处数、开关在哪里看 */
const WRITERS: Record<string, { writes: number; switch: string }> = {
  "src/main/handoff/store.ts": { writes: 1, switch: "存取层；handoff/service.ts 问回来时关了就不写（resolveAll / checkRecords），人停、发起、投递已收下的结局是本机的事，不看开关" },
  "src/main/remote/agents-seen.ts": { writes: 2, switch: "setup-service 探测之后写；探测经 ssh 总闸，回来时关了照写（不在本轮范围）" },
  "src/main/remote/cli-agents.ts": { writes: 1, switch: "模型列表缓存，不经 ssh 也写（不在本轮范围）" },
  "src/main/remote/config.ts": { writes: 5, switch: "remote.json 存取层（只改一条关联的 updateRemoteLink 也在这里）；调用方各自看开关" },
  "src/main/remote/fixture.ts": { writes: 3, switch: "演示数据，不连互联电脑" },
  "src/main/remote/host-key.ts": { writes: 5, switch: "known_hosts：appendKnownHost 之前 sshAllowed()；rm 是临时文件" },
  "src/main/remote/invite-keys.ts": { writes: 10, switch: "邀请的临时钥：人在设置里点（关着设置页不显示）" },
  "src/main/remote/last-sync.ts": { writes: 5, switch: "存取层；retain 每删一份、load 删坏了的那份之前问 service.ts 给的 live；save 在 doSync 关了就回之后" },
  "src/main/remote/line-check.ts": { writes: 1, switch: "建执行器时 mkdir ssh 控制目录" },
  "src/main/remote/line-pins.ts": { writes: 6, switch: "存取层；lines.ts 写之前 live()，init 经 onceOn" },
  "src/main/remote/line-store.ts": { writes: 1, switch: "存取层；lines.ts 写之前 live()；建出来不读盘" },
  "src/main/remote/local-keys.ts": { writes: 3, switch: "本机公钥：人在设置里点" },
  "src/main/remote/me-names.ts": { writes: 2, switch: "「我」的名字：ipc.ts 里经 onceOn（不在本轮范围）" },
  "src/main/remote/mirror.ts": { writes: 5, switch: "共享上传：mirror.ts 自己看开关（不在本轮范围）；只改一条关联的那几处经 updateRemoteLink / updateRemoteLinkWhere，数在下面那张表里" },
  "src/main/remote/notes.ts": { writes: 1, switch: "留言已读（不在本轮范围）" },
  "src/main/remote/outputs.ts": { writes: 2, switch: "产出预览下载（不在本轮范围）" },
  "src/main/remote/pending-additions.ts": { writes: 1, switch: "待加入（不在本轮范围）" },
  "src/main/remote/pictures.ts": { writes: 7, switch: "syncHost 的每一步写之前 live()" },
  "src/main/remote/roster-cache.ts": { writes: 1, switch: "setup-service 的名册缓存（不在本轮范围）" },
  "src/main/remote/route.ts": { writes: 1, switch: "中继线路（不在本轮范围）" },
  "src/main/remote/setup-service.ts": { writes: 1, switch: "探测之后写 remote.json（不在本轮范围）" },
  "src/main/remote/ssh-exec.ts": { writes: 2, switch: "建执行器时 mkdir ssh 控制目录" },
  "src/main/remote/team-fixture.ts": { writes: 1, switch: "演示数据" },
  "src/main/remote/team-service.ts": { writes: 2, switch: "writeConfig（另一处是 rename 这个方法名）：读完 remote.json、写之前 stopIfOff；豁免见 writeTeams 的注释" },
  "src/main/remote/team-store.ts": { writes: 1, switch: "存取层；team-service 看开关" },
  "src/main/remote/tree-files.ts": { writes: 16, switch: "文件树下载预览（不在本轮范围）" },
  "src/main/remote/view-cache.ts": { writes: 8, switch: "存取层；service.ts 的 pruneHost 在 doSync 关了就回之后；chat-service 的 observe / release 记的是已经显示出来的那份，留着" },
};

/** 经存取层写的调用处：文件 → [式样, 处数] */
const VIA_STORES: Record<string, [RegExp, number]> = {
  "src/main/handoff/service.ts": [/this\.deps\.store\.(?:update|patch)\(/g, 20],
  "src/main/remote/lines.ts": [/this\.deps\.(?:store\.(?:update|remove)|pins\.(?:write|remove))\(/g, 8],
  "src/main/remote/team-service.ts": [/this\.(?:putTeam|dropTeam|adopt|writeTeams|writeConfig|removeHost|trustHost)\(/g, 23],
  "src/main/remote/service.ts": [/lastSync\.(?:save|retain)\(|cache\.pruneHost\(/g, 2],
  "src/main/remote/mirror.ts": [/(?<![\w.])updateRemoteLink(?:Where)?\(/g, 6],
};

/** 看开关的那几处：文件 → [式样, 处数] */
const CHECKS: Record<string, [RegExp, number][]> = {
  "src/main/remote/pictures.ts": [
    [/^ {4}if \(!live\(\)\) return;$/gm, 4],
    [/^ {4}if \(generation !== this\.generation \|\| !live\(\)\) return;$/gm, 2],
  ],
  "src/main/remote/last-sync.ts": [
    [/^ {6}if \(!live\(\)\) return;\n {6}await unlink\(/gm, 1],
    [/if \(parsed === null && live\(\)\) \{/g, 1],
  ],
  "src/main/remote/source.ts": [[/pictures\?\.syncHost\(exec, host, helperPath, [^\n]+, live\);/g, 1]],
  "src/main/remote/service.ts": [
    [/^ {8}live: \(\) => this\.deps\.interconnect\.on\(\),$/gm, 1],
    [/if \(store === null \|\| this\.storedLoaded \|\| !live\(\)\) return null;/g, 1],
    [/await store\.retain\([^\n]+, live\)/g, 1],
    [/await store\.load\(host\.id, host\.name, live\)/g, 1],
    [/^ {4}if \(!live\(\)\) return null;\n {4}this\.storedLoaded = true;$/gm, 1],
  ],
  "src/main/remote/team-service.ts": [
    [/if \(!this\.interconnect\(\)\.on\(\)\) return stored;\n {4}await this\.putTeam\(next\);/g, 1],
    [/if \(!this\.interconnect\(\)\.on\(\)\) break;\n {6}await this\.trustHost\(/g, 1],
    [/if \(this\.interconnect\(\)\.on\(\)\) await this\.deps\.dropTeamInvite\?\.\(\);/g, 1],
    [/(?:putTeam\([^\n]*|^ {4}\}), true\);$|^ {6}\}, true\),\n {4}\);$/gm, 4],
  ],
  "src/main/remote/lines.ts": [
    [/^ {4}if \(!this\.live\(\)\) return null;$/gm, 1],
    [/\|\| !this\.live\(\)\) return;/g, 1],
    [/^ {6}if \(!this\.live\(\)\) return pinned\.length > 0;\n {6}await this\.deps\.pins\.write\(/gm, 1],
    [/^ {6}if \(!this\.live\(\)\) return pinned\.length > 0;\n {6}await this\.deps\.store\.update\(/gm, 1],
    [/^ {6}if \(!this\.live\(\)\) return;\n {6}await this\.deps\.pins\.write\(id, state\.hostKeys\)/gm, 1],
    [/^ {8}if \(!this\.live\(\)\) return \{ ok: false, failure: "unreachable", reason: "unknown", detail: INTERCONNECT_OFF_DETAIL \};\n {8}await this\.deps\.store\.update\(/gm, 1],
    [/^ {4}if \(!this\.live\(\)\) return \{ \.\.\.base, outcome: "unreachable", reason: "unknown", detail: INTERCONNECT_OFF_DETAIL \};\n {4}return this\.deps\.pins\.withTemporary\(/gm, 1],
    [/^ {4}this\.rebuild\(null\);$/gm, 0],
  ],
  "src/main/handoff/service.ts": [
    [/^ {6}const at = this\.now\(\);\n {6}if \(!this\.switchOn\(\)\) break;$/gm, 1],
    [/answer = \{ kind: "unknown", detail: [^\n]+\n {6}\}\n {6}if \(!this\.switchOn\(\)\) \{\n {8}out\.push\(record\);\n {8}continue;\n {6}\}/g, 1],
  ],
};

/**
 * 写、广播、叫别处去写都只经一道门：文件 → [那种调用, 门里的那种调用]，两者处数相同 = 每一处都在门里。
 * 门的式样里第一句就是问开关：门被改成不问、或者门外多了一处直接调用，这里就红
 */
const GATES: Record<string, { label: string; raw: RegExp; gated: RegExp }[]> = {
  "src/main/remote/team-service.ts": [
    { label: "团队账", raw: /this\.store\.mutate\(/g, gated: /return this\.store\.mutate\(\(file\) => \{\n {6}if \(!byHand\) this\.stopIfOff\(\);\n/g },
    { label: "remote.json", raw: /(?<![\w.])mutateRemoteConfig\(/g, gated: /await mutateRemoteConfig\(this\.deps\.configPath, \(now\) => \{\n {6}if \(!byHand\) this\.stopIfOff\(\);\n/g },
    { label: "本机不再用一台", raw: /this\.deps\.removeHost\?\.\(/g, gated: /this\.stopIfOff\(\);\n {4}return this\.deps\.removeHost\?\.\(/g },
    { label: "认主机密钥", raw: /this\.deps\.trustHost\?\.\(/g, gated: /this\.stopIfOff\(\);\n {4}return this\.deps\.trustHost\?\.\(/g },
    { label: "广播", raw: /this\.deps\.onChanged\?\.\(/g, gated: /this\.signal\(\(\) => this\.deps\.onChanged\?\.\(/g },
    { label: "叫侧栏同步", raw: /this\.deps\.requestSidebarSync\?\.\(/g, gated: /this\.signal\(\(\) => this\.deps\.requestSidebarSync\?\.\(/g },
    { label: "signal 本身", raw: /private signal\(/g, gated: /private signal\(send: \(\) => void\): void \{\n {4}if \(this\.interconnect\(\)\.on\(\)\) send\(\);/g },
  ],
  "src/main/remote/lines.ts": [
    { label: "换线通知", raw: /this\.deps\.onSwitched\(/g, gated: /this\.signal\(\(\) => this\.deps\.onSwitched\(/g },
    { label: "报正在用哪条", raw: /this\.deps\.onLineInUse\?\.\(/g, gated: /this\.signal\(\(\) => this\.deps\.onLineInUse\?\.\(/g },
    { label: "signal 本身", raw: /private signal\(/g, gated: /private signal\(send: \(\) => void\): void \{\n {4}if \(!this\.live\(\)\) return;/g },
  ],
};

function sources(dir: string): string[] {
  return readdirSync(join(REPO, dir))
    .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts") && !name.includes(".test-util") && name !== "test-rig.ts" && name !== "helper.ts")
    .map((name) => `${dir}/${name}`);
}

const count = (text: string, pattern: RegExp): number => (text.match(pattern) ?? []).length;

describe("互联关了之后不写：每一处写盘都登记了开关在哪看", () => {
  test("直接写盘的调用处：每个文件都登记了，处数对得上（多了一处就得先说清开关在哪看）", () => {
    const found: Record<string, number> = {};
    for (const file of [...sources("src/main/remote"), ...sources("src/main/handoff")]) {
      const writes = count(readSource(join(REPO, file)), WRITE);
      if (writes > 0) found[file] = writes;
    }
    const registered = Object.fromEntries(Object.entries(WRITERS).map(([file, entry]) => [file, entry.writes]));
    assert.deepEqual(found, registered);
    for (const [file, entry] of Object.entries(WRITERS)) assert.notEqual(entry.switch.trim(), "", file);
  });

  test("经存取层写的调用处：处数对得上", () => {
    for (const [file, [pattern, writes]] of Object.entries(VIA_STORES)) assert.equal(count(readSource(join(REPO, file)), pattern), writes, file);
  });

  test("team-service / lines：写、广播、叫别处去写只经那一道门，门里第一句问开关", () => {
    for (const [file, gates] of Object.entries(GATES)) {
      const text = readSource(join(REPO, file));
      for (const gate of gates) {
        assert.ok(count(text, gate.gated) > 0, `${file}：${gate.label}的门里第一句问开关`);
        assert.equal(count(text, gate.raw), count(text, gate.gated), `${file}：${gate.label}的每一处调用都在门里`);
      }
    }
  });

  test("看开关的那几处都还在", () => {
    for (const [file, checks] of Object.entries(CHECKS)) {
      const text = readSource(join(REPO, file));
      for (const [pattern, times] of checks) assert.equal(count(text, pattern), times, `${file}: ${pattern.source}`);
    }
  });
});
