/**
 * 源码守卫（只读 HELPER_SOURCE，不跑助手）：
 * - 写 JSON 文件的只有登记过的几处：改写名单 / 记录的经 rewrite_entries / rewrite_object（认不出的原样写回），
 *   别的是整份新写一个只有这个助手或客户端是作者的记录。新加一处直接写，这里就红，逼着它走共用的那一处或说清理由。
 * - team_locked 里会走到的团队 / 邀请函数不直接写文件：写都经记账的底层函数，失败时才撤得干净。
 * - probe 不读尾部窗口；受保护目录的检查不截前多少条；读写文件的几条命令都过 agent_protected。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { HELPER_SOURCE } from "./helper.ts";

/** 顶层 def / class 名 → 它的源码（嵌套的 def 算在外层里） */
function bodies(): Map<string, string> {
  const out = new Map<string, string>();
  let name = "";
  let lines: string[] = [];
  for (const line of HELPER_SOURCE.split(/\r?\n/)) {
    const top = /^(?:def|class) (\w+)/.exec(line);
    if (top !== null) {
      if (name !== "") out.set(name, lines.join("\n"));
      name = top[1] ?? "";
      lines = [];
      continue;
    }
    if (/^\S/.test(line)) {
      if (name !== "") out.set(name, lines.join("\n"));
      name = "";
      lines = [];
      continue;
    }
    lines.push(line);
  }
  if (name !== "") out.set(name, lines.join("\n"));
  return out;
}

function callers(token: string): string[] {
  const found: string[] = [];
  for (const [name, body] of bodies()) {
    const count = body.split(token).length - 1;
    for (let n = 0; n < count; n += 1) found.push(name);
  }
  return found.sort();
}

describe("助手源码：写 JSON 文件的地方只有登记过的这些", () => {
  test("json.dump(：共用的写法两处，外加两份整份新建、O_EXCL / 只此一回的回合文件", () => {
    assert.deepEqual(callers("json.dump("), ["cmd_start", "note_wrapper", "write_json_file", "write_private_json"].sort());
  });

  test("json.dumps( 再写出去的：只有追加一行（台账、评论、回合日志）、锁文件、管道与标准输出，以及经 write_bytes_atomic 整份重写评论日志的 compact_notes；没有一处自己换文件", () => {
    const writes = ["os.replace(", "os.rename(", ".write(", "os.write(", "write_all(", "write_bytes_atomic(", "write_to_pipe("];
    const found: string[] = [];
    for (const [name, body] of bodies()) if (body.includes("json.dumps(") && writes.some((token) => body.includes(token))) found.push(name);
    assert.deepEqual(
      found.sort(),
      ["append_ledger", "append_locked", "cmd_agent_start", "cmd_claude_models", "cmd_run_agent", "cmd_start", "compact_notes", "follow_emit"].sort(),
    );
    const replacing = [...bodies()].filter(([, body]) => body.includes("json.dumps(") && /os\.(replace|rename)\(/.test(body)).map(([name]) => name);
    assert.deepEqual(replacing, [], "a whole rewrite goes through write_bytes_atomic (temp file + fsync + os.replace, temp removed when the replace fails)");
    assert.match(bodies().get("compact_notes") ?? "", /write_bytes_atomic\(/);
  });

  test("write_json_file：只有 rewrite_entries、write_shared_json 与撤回", () => {
    assert.deepEqual(callers("write_json_file("), ["Undo", "rewrite_entries", "write_shared_json"].sort());
  });

  test("write_shared_json：只有 rewrite_object 与团队记录（团队记录读的时候就只认这一版的完整样子，认不出整条命令失败）", () => {
    assert.deepEqual(callers("write_shared_json("), ["rewrite_object", "team_locked"].sort());
  });

  test("write_private_json：只给整份由请求或这一次产生的记录（副本 meta / 产出 index 来自客户端、新建的关联与回合文件、删除清单），以及按原样整份改两个键的 link.json 与 session.json", () => {
    assert.deepEqual(
      callers("write_private_json("),
      [
        "cmd_agent_start",
        "cmd_agent_start",
        "cmd_agent_start",
        "cmd_mirror_files_set",
        "cmd_mirror_link",
        "cmd_mirror_push",
        "cmd_run",
        "cmd_run_agent",
        "cmd_run_agent",
        "cmd_session_delete",
        "mirror_apply",
        "mirror_apply",
        "mirror_apply",
      ].sort(),
    );
  });

  test("改写名单的几个文件都经共用的那一处：subs.json、parked-comments.json、lines.json、people.json（团队）与 mutate_entries", () => {
    const all = bodies();
    for (const name of ["rewrite_subs", "rewrite_parked", "mutate_entries", "team_locked", "cmd_line_add", "cmd_line_remove"]) {
      assert.match(all.get(name) ?? "", /rewrite_entries\(/, name);
    }
    for (const name of ["rewrite_sign_ins", "cmd_line_add", "cmd_line_remove", "cmd_route_set"]) {
      assert.match(all.get(name) ?? "", /rewrite_object\(/, name);
    }
  });

  test("在却读不出的严格读都经 read_json_strict（只有 lstat 说没有才算不在）", () => {
    const all = bodies();
    for (const name of ["read_entries_at", "read_link_strict", "read_team", "rewrite_sign_ins", "read_object_strict"]) {
      assert.match(all.get(name) ?? "", /read_json_strict\(|read_entries_at\(/, name);
    }
    for (const name of ["load_subs", "read_parked", "read_entries_file"]) assert.match(all.get(name) ?? "", /read_entries_at\(/, name);
    assert.doesNotMatch(all.get("read_parked") ?? "", /read_json_object\(/, "read_parked has no lenient branch");
    assert.doesNotMatch(HELPER_SOURCE, /read_json_object\([^\n]*"link\.json"/, "link.json is read through read_link_strict (or read_small_json for list / follow)");
    assert.match(all.get("fold_notes") ?? "", /except FileNotFoundError:\n\s+#[^\n]*\n\s+if whole and not absent\(/);
  });

  test("「不在」只认 absent 一处；列目录的不在 / 列不出经 names_in", () => {
    const all = bodies();
    for (const name of ["read_json_strict", "open_record", "names_in"]) assert.match(all.get(name) ?? "", /absent\(/, name);
    for (const name of ["read_json_strict", "open_record"]) assert.doesNotMatch(all.get(name) ?? "", /lexists/, name);
    for (const name of ["agent_names", "all_session_ids", "cmd_mirror_state", "claude_session_paths"]) assert.match(all.get(name) ?? "", /names_in\(/, name);
    for (const name of ["agent_list", "agent_unreadable", "sub_index"]) assert.match(all.get(name) ?? "", /agent_names\(/, name);
  });
});

/**
 * 助手里新建文件的每一处（带 O_CREAT 的 os.open、open_private）：登记在这里，各说清为什么不经 open_record。
 * 固定名、或别人猜得到的名字上新建或截掉一份要经 open_record（这条路径上是软链就拒并点名）；新加一处直接建，这里就红
 */
const BARE_CREATES: Readonly<Record<string, string>> = {
  open_record: "规矩本身：不在才 O_EXCL 建",
  open_private: "底层写法，各调用方登记在下面",
  write_bytes_atomic: "临时名带本进程 pid，换上前只有这一个进程写",
  write_json_file: "同上，临时名带 pid",
  write_private_json: "同上，临时名带 pid",
  note_wrapper: "同上，临时名带 pid",
  locked_file: "锁文件：只拿来加锁，不写内容",
  LinkLock: "锁文件",
  NotesLock: "锁文件",
  sign_in_lock: "锁文件",
  route_lock: "锁文件",
  relay_lock: "锁文件",
  runner_lock: "锁文件",
  subs_lock: "锁文件",
  lock_subs_for_delete: "锁文件",
  cmd_session_delete: "锁文件",
  cmd_start: "回合锁；payload 是 O_EXCL；回合日志名带新的回合 id",
  cmd_agent_start: "回合锁；会话日志先核对不在 / 在却读不出才写；回合日志名带新的回合 id",
  cmd_run: "名字带新的回合 id",
  cmd_run_agent: "名字带新的回合 id",
  cmd_stop: "名字带回合 id，只建一个空的记号",
  append_ledger: "台账只追加",
  cmd_mirror_remove: "删过的记号：O_EXCL",
  cmd_mirror_file_put: "O_NOFOLLOW",
  cmd_agent_write: "临时名随机，O_EXCL",
  append_authorized: "不在时 O_EXCL 建",
};

describe("助手源码：新建文件的地方只有登记过的这些", () => {
  test("带 O_CREAT 的 os.open 与 open_private( 只出现在登记过的函数里", () => {
    const found = new Set<string>();
    for (const [name, body] of bodies()) {
      const code = body.split("\n").filter((line) => !/^\s*#/.test(line)).join("\n");
      if (/O_CREAT|open_private\(/.test(code)) found.add(name);
    }
    assert.deepEqual([...found].sort(), Object.keys(BARE_CREATES).sort(), "a new create goes through open_record, or is registered here with its reason");
  });

  test("固定名上解包、上传的几处经 open_record：runner/<名字>.tmp、.gz.part，引用的 .part，镜像日志与暂存，评论日志", () => {
    const all = bodies();
    for (const name of ["cmd_runner_commit", "cmd_runner_put", "cmd_ref_put", "mirror_apply", "append_locked"]) {
      assert.match(all.get(name) ?? "", /open_record\(/, name);
    }
    assert.match(all.get("open_record") ?? "", /O_NOFOLLOW/);
  });
});

describe("助手源码：team_locked 里会走到的函数不自己写文件", () => {
  test("team_* / invite_* 与 cmd_team_* 里没有 os.replace、os.unlink、write_bytes_atomic、write_private_json、json.dump", () => {
    for (const [name, body] of bodies()) {
      if (!/^(team_|invite_|cmd_team_)/.test(name)) continue;
      for (const token of ["os.replace(", "os.unlink(", "os.remove(", "write_bytes_atomic(", "write_private_json(", "json.dump(", "shutil."]) {
        assert.ok(!body.includes(token), `${name} writes with ${token} directly; go through rewrite_entries / write_shared_json / rewrite_authorized / append_authorized`);
      }
    }
  });

  test("记账挂在这几个底层写法上", () => {
    const all = bodies();
    for (const name of ["rewrite_entries", "rewrite_authorized", "append_authorized", "drop_picture_file"]) {
      assert.match(all.get(name) ?? "", /UNDO/, name);
    }
    // team.json 不记账：它是 team_locked 里最后一笔写
    assert.match(all.get("team_locked") ?? "", /write_shared_json\(team_path\(home\), record\)\n\s+except BaseException/);
    assert.doesNotMatch(HELPER_SOURCE, /team_files_snapshot|team_files_restore/);
  });
});

describe("助手源码：probe 与受保护目录", () => {
  test("probe 一路（probe_sessions、claude_places、claude_presence、head_cwd）不调 read_windows，不逐条 stat", () => {
    const all = bodies();
    for (const name of ["probe_sessions", "claude_places", "claude_presence", "head_cwd"]) {
      assert.ok(all.has(name), name);
      assert.doesNotMatch(all.get(name) ?? "", /read_windows\(|os\.stat\(/, name);
    }
  });

  test("agent_protected_places 用 scandir 往下看、不截前多少条、不设条目上限；读、写、tree-read、cwd 都过 agent_protected", () => {
    const all = bodies();
    const places = all.get("agent_protected_places") ?? "";
    assert.match(places, /os\.scandir\(/);
    assert.doesNotMatch(places, /\[:\w+\]|listdir\(path\)/);
    assert.doesNotMatch(HELPER_SOURCE, /AGENT_PROTECTED_BUDGET/);
    assert.doesNotMatch(places, /budget/);
    for (const name of ["cmd_agent_read", "cmd_agent_write", "cmd_tree_read", "agent_cwd"]) assert.match(all.get(name) ?? "", /agent_protected\(/, name);
  });
});
