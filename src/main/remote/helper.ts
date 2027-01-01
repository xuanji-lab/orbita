/**
 * 服务器端助手脚本（python3，只用标准库），内嵌成字符串常量：开发 / 打包 / `node --test` 跑的是同一份字节，
 * 不用动打包配置。代价是这份 python 不能含反引号与 `${`（JS 模板字符串的边界）。
 *
 * 所有入参当不可信：会话 id 必须是 UUID、目录必须是绝对路径；绝不拼 shell 字符串、绝不 eval。~/.ssh 下只碰
 * authorized_keys 与中转站的转发钥匙 orbita_relay（没有才生成，从不覆盖）：加公钥只追加；邀请码的临时钥那一行只能跑登记命令，用掉、撤回、过期就删；
 * 移除一个人只删只记在他名下的钥的行。改写时其余行逐字节不动、先留备份。不读私钥；
 * 不碰 ~/.claude 里除 sessions 外的任何文件。各台主机的家目录可以不同：远端路径都在这里展开 ~，客户端从不传家目录。
 * 例外是 agent-run / agent-read / agent-write：本机智能体以这个账号的身份动手，命令原样交给 /bin/sh -c（不经拼接、不查内容，
 * 有这个账号的全部权限；照直点了不碰的地方的几种明显失误由客户端拦），agent-read / agent-write 拒掉助手自己的数据、Claude Code 的会话记录与 ~/.ssh。
 */

/** 改它 = 改哈希 = 服务器上多一个新文件，旧的留着不碍事 */
export const HELPER_SOURCE: string = String.raw`#!/usr/bin/env python3
# Orbita shared-workspace helper. Stdlib only. Invoked as:
#   python3 helper-<sha>.py --stdin
# stdin: one line of JSON {cmd, args}, then (mirror-push only) the data body.
# The request never comes on the command line: argv is visible to every account on the server (ps).
# Always prints exactly one JSON line: {"ok": true, "data": ...} or
# {"ok": false, "error": {"code": ..., "message": ...}} (exit 1).

import base64
import binascii
import errno
import fcntl  # POSIX only：助手只跑在服务器（Linux / macOS）上，Windows 客户端不跑它
import hashlib
import ipaddress
import json
import os
import platform
import pwd
import re
import select
import shutil
import signal
import stat
import subprocess
import sys
import time
import unicodedata
import uuid

HEAD_BYTES = 65536
TAIL_BYTES = 262144
LEDGER_TAIL_BYTES = 4194304
RUNNING_WINDOW_SEC = 120
MAX_SESSIONS_PER_WORKSPACE = 500
MAX_UNREADABLE_LISTED = 2000
MAX_PROBED = 200
MAX_TITLE = 300
MAX_NAME = 80
MAX_PERSON_NAME = 40
MAX_PROMPT = 65536
MAX_TAIL_READ = 262144
MAX_TRANSCRIPT_READ = 2097152
MAX_TRANSCRIPT_LINE = 12582912
MAX_TURNS_RETURNED = 200
MAX_DIRS_LISTED = 200
MAX_ATTACHED = 32
# stdin 第一行（请求 JSON）的上限：提示词上限 65536 字符，utf-8 加 JSON 转义也远小于此
MAX_REQUEST_LINE = 1048576
TURN_ID_RE = re.compile(r"^[0-9a-f]{12}$")
MODEL_RE = re.compile(r"^[a-z0-9][a-z0-9.\-\[\]]{0,63}$")
EFFORTS = ("low", "medium", "high", "xhigh", "max")
UUID_RE = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")
PERSON_ID_RE = re.compile(r"^[0-9a-f]{32}$")


class HelperError(Exception):
    def __init__(self, code, message, extra=None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.extra = extra


UNDO = None


def emit_ok(data):
    print(json.dumps({"ok": True, "data": data}))


def emit_fail(code, message, extra=None):
    error = dict(extra or {})
    error.update({"code": code, "message": str(message)[:300]})
    print(json.dumps({"ok": False, "error": error}))
    sys.exit(1)


def is_uuid(value):
    if not isinstance(value, str) or UUID_RE.match(value) is None:
        return False
    try:
        uuid.UUID(value)
    except ValueError:
        return False
    return True


def clean_str(value, limit):
    if not isinstance(value, str):
        return ""
    return value.strip()[:limit]


def shared_dir(home):
    return os.path.join(home, ".orbita-shared")


def ensure_dir0700(path):
    # makedirs 的 mode 只管叶子，中间层吃 umask——建完从叶子到 ~/.orbita-shared 逐层收紧
    os.makedirs(path, mode=0o700, exist_ok=True)
    base = shared_dir(os.path.expanduser("~"))
    current = path
    while True:
        try:
            os.chmod(current, 0o700)
        except OSError:
            pass
        if current == base or not current.startswith(base + "/"):
            break
        current = os.path.dirname(current)


def open_private(path, append):
    # 提示词与对话内容一律 0600：open() 默认 666 &~ umask 会落成 664，显式 os.open 把窗口关死在创建那一刻
    flags = os.O_WRONLY | os.O_CREAT | (os.O_APPEND if append else os.O_TRUNC)
    return os.open(path, flags, 0o600)


def absent(path):
    # 「不在」只认这一处：lstat 说这一项没有，且往上第一个在的是目录。指到不存在处的软链（这一项或它上面的哪一层）、
    # 该是目录的地方是别的、lstat 本身失败：都算在却读不出
    try:
        os.lstat(path)
        return False
    except FileNotFoundError:
        pass
    except OSError:
        return False
    parent = os.path.dirname(path)
    if parent == path or os.path.isdir(parent):
        return True
    return absent(parent)


def names_in(path, shown, code="unreadable-file"):
    # 列一个目录：不在（absent）= []；在却列不出（悬空软链、不是目录、没权限）= 失败并点名 shown，不当成空的
    try:
        return os.listdir(path)
    except OSError:
        if absent(path):
            return []
        raise HelperError(code, unreadable_file(shown).message)


def open_record(path, flags, shown, code="unreadable-file"):
    # 这个助手写的文件（不带 O_CREAT 的 flags）：在就照常打开；不在才新建，只建在这条路径上（O_EXCL | O_NOFOLLOW）。
    # 这条路径上是软链（指到不存在处、或指到一份在的文件）：拒并点名，不经它在别处另起、截掉或追加
    flags |= os.O_NOFOLLOW
    try:
        return os.open(path, flags, 0o600)
    except FileNotFoundError:
        if not absent(path):
            raise HelperError(code, unreadable_file(shown).message)
    except OSError:
        if os.path.islink(path):
            raise HelperError(code, unreadable_file(shown).message)
        raise
    try:
        return os.open(path, flags | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        return os.open(path, flags, 0o600)


def harden_permissions(home):
    # 0700 目录、0600 文件，每次调用都收紧一次（老版本建宽了的就地收回来）；不跟软链。
    # mirrors/ 不往下走：那里全由本脚本以 0600 / 0700 直接创建，而它的文件数随共享的会话线性增长，每次都 walk 是白花的
    base = shared_dir(home)
    if not os.path.isdir(base):
        return
    for root, dirs, files in os.walk(base):
        for name in dirs + files:
            path = os.path.join(root, name)
            if os.path.islink(path):
                continue
            # 执行器得能执行（runner/ 下按名字认出来的那些）
            executable = os.path.basename(root) == "runner" and RUNNER_NAME_RE.match(name) is not None
            try:
                os.chmod(path, 0o700 if os.path.isdir(path) or executable else 0o600)
            except OSError:
                pass
        if root == base and "mirrors" in dirs:
            dirs.remove("mirrors")
    try:
        os.chmod(base, 0o700)
    except OSError:
        pass


# ~/.orbita-shared/people.json = {"people": [{"id", "name", "createdAt", "updatedAt"}]}，id 由客户端随机生成（32 位十六进制）。
# 账本 / 回合锁 / pid 文件里只记 {"id"}，名字读的时候按名册现查：改名之后过去的会话全部换成新名字；不在名册里的 id 不署名。


# 改写文字方向的控制符（LRE/RLE/PDF/LRO/RLO、LRI/RLI/FSI/PDI）：会把名字周围的界面文字倒过来显示，整名拒收
BIDI_CONTROLS = frozenset(chr(code) for code in list(range(0x202A, 0x202F)) + list(range(0x2066, 0x206A)))
NAME_REFUSED_EXTRA = frozenset((chr(0x2028), chr(0x2029)))


def name_refused(name):
    # 新起的名字（人、团队、电脑、工作区）不收：控制字符、落单的代理项、行 / 段分隔符、改写方向的控制符
    # （客户端 name-chars.ts 同一张表）。读回早先存下的名字不过它：那些照常认，客户端拼进给模型的字之前收成一行
    return any(unicodedata.category(ch) in ("Cc", "Cs") or ch in BIDI_CONTROLS or ch in NAME_REFUSED_EXTRA for ch in name)


def name_key(name):
    # 只用于查重（与客户端 personNameKey 同一条）：NFKC + 去掉格式字符（Cf：零宽、BOM、方向记号……看不见）+ 去掉所有空白
    # + casefold。存的名字保留本人写的空格；形近的跨文种字母不管
    visible = "".join(ch for ch in unicodedata.normalize("NFKC", name) if unicodedata.category(ch) != "Cf")
    return "".join(visible.split()).casefold()


def clean_person_name(value):
    # 存的样子：NFC + 去首尾空白，格式字符原样保留（零宽连接符是 emoji 序列的正当组成，删了会改变显示）。
    # 1–40 个字符、不含控制字符 / 落单的代理项（写不成 UTF-8）/ 改写方向的控制符，去掉格式字符与空白后得有看得见的字（同 personNameProblem）
    if not isinstance(value, str):
        return None
    name = unicodedata.normalize("NFC", value).strip()
    if not name or len(name) > MAX_PERSON_NAME:
        return None
    if any(unicodedata.category(ch) in ("Cc", "Cs") or ch in BIDI_CONTROLS for ch in name):
        return None
    if name_key(name) == "":
        return None
    return name


def read_people(home):
    path = os.path.join(shared_dir(home), "people.json")
    try:
        with open(path, "r", encoding="utf-8") as handle:
            raw = json.load(handle)
    except (OSError, ValueError):
        return {}
    return people_of(raw)


def people_of(raw):
    entries = raw.get("people") if isinstance(raw, dict) else None
    people = {}
    for entry in entries if isinstance(entries, list) else []:
        if not isinstance(entry, dict):
            continue
        pid = entry.get("id")
        name = clean_person_name(entry.get("name"))
        if isinstance(pid, str) and PERSON_ID_RE.match(pid) is not None and name is not None and pid not in people:
            people[pid] = name
    return people


def people_list(people):
    return sorted(({"id": pid, "name": name} for pid, name in people.items()), key=lambda item: (name_key(item["name"]), item["id"]))


def me_of(people, identity_id):
    if isinstance(identity_id, str) and identity_id in people:
        return {"id": identity_id, "name": people[identity_id]}
    return None


def require_identity(home, args):
    # 写路径（起回合、登记工作区）必须有名字：名册里没有这个 id 就拒，不拿任何东西兜底。
    # 名册在却读不出：说读不出、点名 people.json（unreadable-file），不说「还没起名」
    identity_id = args.get("identityId")
    raw = read_entries_at(os.path.join(shared_dir(home), "people.json"), "people", "people.json")
    if me_of(people_of(raw), identity_id) is None:
        raise HelperError("no-identity", "no name chosen on this linked computer yet")
    return {"id": identity_id}


# 名册条目可以带 "manager": true、"invite": true：只是显示上的区分，不是权限，助手不因为标记拦任何事。每台至少一位管理员：
# - 第一个起名的人是管理员；
# - 没记过管理员的名册：选 createdAt 最小的（一样早或没记的按名册先后），读的时候发现没有就写回去，只定一次——
#   之后各台客户端读到的都是写下的那一个，不会各算各的；
# - 取消最后一位管理员拒（last-manager）。
# 老版本助手的 name-set 原样保留条目里不认识的键，所以老客户端改名不会抹掉标记与 "keys"。
# "keys": ["<类型> <本体>", ...]：这个人连上时报来的、authorized_keys 里确实有的公钥（不存注释），至多 MAX_PERSON_KEYS 把；
# 不回给客户端，只回 hasKey。移除一个人时据此删 authorized_keys 里的行。


MAX_PERSON_KEYS = 8


def person_entry_ok(entry):
    # 名册里这个助手认得的一条：团队那边按它投影；别的条目（更新的助手写的、坏了的）改写时原样留着
    return (isinstance(entry, dict) and isinstance(entry.get("id"), str) and PERSON_ID_RE.match(entry["id"]) is not None
            and clean_person_name(entry.get("name")) is not None)


def roster_valid(entries):
    seen = set()
    valid = []
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        pid = entry.get("id")
        if not isinstance(pid, str) or PERSON_ID_RE.match(pid) is None or pid in seen:
            continue
        if clean_person_name(entry.get("name")) is None:
            continue
        seen.add(pid)
        valid.append(entry)
    return valid


def first_manager(valid):
    def order(item):
        index, entry = item
        created = entry.get("createdAt")
        return (0, created, index) if is_count(created) else (1, 0, index)

    return min(enumerate(valid), key=order)[1] if valid else None


def assign_manager_if_none(entries):
    valid = roster_valid(entries)
    if not valid or any(entry.get("manager") is True for entry in valid):
        return False
    first_manager(valid)["manager"] = True
    return True


def require_manager(entries, caller_id):
    # 不是权限边界（大家共用一个账号），防的是过期的界面：在另一台电脑上被取消了管理员，这边还显示成管理员
    caller = next((entry for entry in roster_valid(entries) if entry["id"] == caller_id), None)
    if caller is None:
        raise HelperError("no-identity", "no name chosen on this linked computer yet")
    if caller.get("manager") is not True:
        raise HelperError("not-manager", "you are no longer a manager on this linked computer")
    return caller


def entry_keys(entry):
    raw = entry.get("keys") if isinstance(entry, dict) else None
    keys = set()
    for item in raw if isinstance(raw, list) else []:
        parsed = clean_public_key(item) if isinstance(item, str) else None
        if parsed is not None:
            keys.add((parsed[0], parsed[1]))
    return keys


def members_of(entries):
    valid = roster_valid(entries)
    managers = set(entry["id"] for entry in valid if entry.get("manager") is True)
    if not managers and valid:
        managers.add(first_manager(valid)["id"])
    members = []
    for entry in valid:
        members.append({
            "id": entry["id"],
            "name": clean_person_name(entry.get("name")),
            "manager": entry["id"] in managers,
            "mayInvite": entry.get("invite") is True,
            "hasKey": len(entry_keys(entry)) > 0,
        })
        line = clean_line_report(entry.get("line"))
        if line is not None:
            members[-1]["line"] = line
    return sorted(members, key=lambda item: (name_key(item["name"]), item["id"]))


def authorized_keys_path(home):
    return os.path.join(home, ".ssh", "authorized_keys")


def read_authorized_keys(home):
    path = authorized_keys_path(home)
    try:
        fd = os.open(path, os.O_RDONLY)
    except FileNotFoundError:
        return b""
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            raise OSError("~/.ssh/authorized_keys is not a regular file")
        if info.st_size > MAX_AUTHORIZED_KEYS_BYTES:
            raise OSError("~/.ssh/authorized_keys is too large")
        return os.pread(fd, info.st_size, 0) if info.st_size > 0 else b""
    finally:
        os.close(fd)


def reported_keys(home, args):
    # 报来的不可信：逐条按 clean_public_key 校验、至多看 MAX_PERSON_KEYS 条；authorized_keys 读不了就当一把也没有（下次连上再记）
    raw = args.get("keys")
    if not isinstance(raw, list) or not raw:
        return set()
    wanted = set()
    for item in raw[:MAX_PERSON_KEYS]:
        parsed = clean_public_key(item) if isinstance(item, str) else None
        if parsed is not None:
            wanted.add((parsed[0], parsed[1]))
    if not wanted:
        return set()
    try:
        content = read_authorized_keys(home)
    except OSError:
        return set()
    present = set(key for key in (authorized_line_key(line) for line in content.splitlines()) if key is not None)
    return wanted & present


def merge_keys(entry, keys):
    have = entry_keys(entry)
    fresh = sorted(keys - have)
    if not fresh:
        return False
    old = [item for item in entry.get("keys", []) if isinstance(item, str)] if isinstance(entry.get("keys"), list) else []
    lines = old + [key_type + " " + body for key_type, body in fresh]
    entry["keys"] = lines[:MAX_PERSON_KEYS]
    return entry_keys(entry) != have


def read_members(home, identity_id=None, keys=frozenset()):
    # 顺手写回（锁里再查一遍：别的客户端可能刚写过）：补记管理员；identity_id 报来的 keys 里还没记在他名下的，记上
    entries = read_entries_raw(home, "people")
    valid = roster_valid(entries)
    mine = next((entry for entry in valid if entry["id"] == identity_id), None) if identity_id else None
    needs_manager = bool(valid) and not any(entry.get("manager") is True for entry in valid)
    needs_keys = mine is not None and bool(keys - entry_keys(mine))
    if needs_manager or needs_keys:

        def mutate(raw):
            assign_manager_if_none(raw)
            target = next((entry for entry in roster_valid(raw) if entry["id"] == identity_id), None)
            if target is not None:
                merge_keys(target, keys)
            return raw, members_of(raw)

        try:
            return mutate_entries(home, "people", mutate)
        except OSError:
            pass  # 写不进去：照同一条规矩现算（members_of），下次读再试
    return members_of(entries)


def cmd_whoami(args):
    # removed = 这个 id 被移除过（客户端据此丢掉本机记着的「我」，重新起名）
    home = os.path.expanduser("~")
    people = read_people(home)
    identity_id = args.get("identityId")
    keys = reported_keys(home, args) if me_of(people, identity_id) is not None else set()
    return {
        "me": me_of(people, identity_id),
        "people": read_members(home, identity_id, keys),
        "removed": isinstance(identity_id, str) and identity_id in read_former(home),
    }


def cmd_mark_set(args):
    home = os.path.expanduser("~")
    me = require_identity(home, args)
    person_id = args.get("personId")
    if not isinstance(person_id, str) or PERSON_ID_RE.match(person_id) is None:
        raise HelperError("invalid", "personId must be 32 lowercase hex characters")
    mark = args.get("mark")
    if mark not in ("manager", "invite"):
        raise HelperError("invalid", "mark must be manager or invite")
    value = args.get("value")
    if not isinstance(value, bool):
        raise HelperError("invalid", "value must be true or false")

    def mutate(entries):
        assign_manager_if_none(entries)
        require_manager(entries, me["id"])
        valid = roster_valid(entries)
        target = next((entry for entry in valid if entry["id"] == person_id), None)
        if target is None:
            raise HelperError("not-found", "that person is no longer on this linked computer")
        if value:
            target[mark] = True
        elif target.get(mark) is True:
            if mark == "manager" and sum(1 for entry in valid if entry.get("manager") is True) <= 1:
                raise HelperError("last-manager", "a linked computer needs at least one manager")
            del target[mark]
        return entries, {"people": members_of(entries)}

    return mutate_entries(home, "people", mutate)


def cmd_name_set(args):
    # 查重与写入在同一把锁里：两个客户端同时抢同一个空着的名字，只有一个成功。
    # 被移除过的 id 不能再起名：重新邀请的人是一个新身份
    identity_id = args.get("identityId")
    if not isinstance(identity_id, str) or PERSON_ID_RE.match(identity_id) is None:
        raise HelperError("invalid", "identityId must be 32 lowercase hex characters")
    name = clean_person_name(args.get("name"))
    if name is None or name_refused(name):
        raise HelperError("invalid", "name must be 1-40 characters with something visible and no control characters")
    key = name_key(name)
    home = os.path.expanduser("~")
    if identity_id in read_former(home):
        raise HelperError("removed", "this identity was removed from this linked computer")
    keys = reported_keys(home, args)

    def mutate(entries):
        mine = None
        for entry in entries:
            if entry.get("id") == identity_id:
                mine = entry
                continue
            other = clean_person_name(entry.get("name"))
            if other is not None and PERSON_ID_RE.match(str(entry.get("id"))) is not None and name_key(other) == key:
                raise HelperError("name-taken", "name already taken on this linked computer: " + other)
        now = int(time.time() * 1000)
        if mine is None:
            mine = {"id": identity_id, "name": name, "createdAt": now, "updatedAt": now}
            entries.append(mine)
        else:
            mine["name"] = name
            mine["updatedAt"] = now
        merge_keys(mine, keys)
        # 第一个起名的人是管理员；没记过管理员的老名册顺手按起名先后补上（不一定是这个人）
        assign_manager_if_none(entries)
        return entries, {"id": identity_id, "name": name, "people": members_of(entries)}

    return mutate_entries(home, "people", mutate)


# 移除一个人（在名册的锁里）：
# 1. 从 people.json 删掉，他的名字空出来；
# 2. id 与名字记进 removed.json（{"removed": [{id, name, removedAt}]}，至多 MAX_FORMER 条，最新的在后）：过去的署名照旧
#    （read_names），name-set 拒绝这个 id 再起名。老助手不读它；
# 3. authorized_keys 里只删钥匙等于记在他名下、且没记在任何还留着的人名下的行。点的人这次报来的钥匙先记在他自己名下再算：
#    点的人正在用的钥匙永远不删（两台装机可能共用一份钥匙文件）。按 (类型, 本体) 比，带选项前缀的行照样认得出；
#    别的行逐字节原样、顺序不变；先整份备份到 authorized_keys.orbita-backup（0600），再写临时文件、原子替换。
#    钥匙那一半出了错不回滚名字：结果里照实说他的电脑还连得上。

MAX_FORMER = 500


def read_former(home):
    names = {}
    for entry in read_entries_raw(home, "removed"):
        pid = entry.get("id")
        name = clean_person_name(entry.get("name"))
        if isinstance(pid, str) and PERSON_ID_RE.match(pid) is not None and name is not None:
            names[pid] = name
    return names


def read_names(home):
    names = read_former(home)
    names.update(read_people(home))
    return names


def authorized_line_key(line):
    # 行首可以有选项（逗号隔开，带引号的值里可以有空格与转义的引号）：跳过选项再找钥
    try:
        text = line.decode("utf-8")
    except UnicodeDecodeError:
        text = line.decode("latin-1")
    text = text.strip()
    if not text or text.startswith("#"):
        return None
    if text.split(None, 1)[0] not in PUBLIC_KEY_FIELDS:
        quoted = False
        at = 0
        while at < len(text):
            ch = text[at]
            if ch == "\\" and quoted and at + 1 < len(text):
                at += 2
                continue
            if ch == '"':
                quoted = not quoted
            elif not quoted and ch in " \t":
                break
            at += 1
        text = text[at:].strip()
    parts = text.split()
    if len(parts) < 2 or parts[0] not in PUBLIC_KEY_FIELDS:
        return None
    return parts[0], parts[1]


def remove_authorized(home, doomed, spared=frozenset()):
    counts = rewrite_authorized(home, lambda line: authorized_line_key(line) in doomed, spared)
    return (0, 0) if counts is None else (counts[0], counts[1])


def rewrite_authorized(home, drop, spared=frozenset(), add_line=None, edit=None):
    # 删掉 drop(行) 为真的行，add_line（校验过的一行 ASCII，不带换行）不在就补在末尾；一次原子替换，别的行逐字节原样、顺序不变。
    # edit（只给撤回用）：拿到删过、补过的那几行，回要写下的那几行。
    # 回 (删了几行, 留下的行里钥匙在 spared 里的有几行, 补没补上)；文件不在回 None。
    # 是符号链接就改它指向的那个文件（链接本身不动，备份与临时文件都在它旁边）；指向的不是普通文件就不碰
    while True:
        path = os.path.realpath(authorized_keys_path(home))
        try:
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)  # 只读开就能加锁；文件本身只读（0400）也照样能整份替换
        except FileNotFoundError:
            return None
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            os.close(fd)
            raise OSError("~/.ssh/authorized_keys is not a regular file")
        fcntl.flock(fd, fcntl.LOCK_EX)
        # 等锁的时候别人可能已经把文件整份换掉：锁住的是旧的那份，照它改写会丢掉新加的钥、写回刚删的行
        try:
            current = os.stat(path)
            same = (current.st_dev, current.st_ino) == (info.st_dev, info.st_ino)
        except FileNotFoundError:
            same = False
        if same:
            break
        os.close(fd)
    try:
        info = os.fstat(fd)
        if info.st_size > MAX_AUTHORIZED_KEYS_BYTES:
            raise OSError("~/.ssh/authorized_keys is too large")
        content = os.pread(fd, info.st_size, 0) if info.st_size > 0 else b""
        lines = content.splitlines(True)
        kept = []
        gone = []
        for index, line in enumerate(lines):
            if drop(line):
                gone.append((line, lines[index - 1] if index > 0 else None, kept[-1] if kept else None))
            else:
                kept.append(line)
        removed = len(gone)
        left = sum(1 for line in kept if authorized_line_key(line) in spared)
        added = False
        if add_line is not None:
            wanted = authorized_line_key(add_line.encode("ascii"))
            if wanted is not None and not any(authorized_line_key(line) == wanted for line in kept):
                if kept and not kept[-1].endswith(b"\n"):
                    kept[-1] = kept[-1] + b"\n"
                kept.append(add_line.encode("ascii") + b"\n")
                added = True
        if edit is not None:
            edited = edit(list(kept))
            if edited == lines:
                return 0, left, False
            kept = edited
        elif removed == 0 and not added:
            return 0, left, False
        mode = stat.S_IMODE(info.st_mode)
        backup = path + ".orbita-backup"
        write_bytes_atomic(backup, content, 0o600)
        write_bytes_atomic(path, b"".join(kept), mode)
        if UNDO is not None:
            UNDO.steps.append({"kind": "keys", "removed": gone, "added": [add_line.encode("ascii")] if added else []})
        return removed, left, added
    finally:
        os.close(fd)


def write_bytes_atomic(path, data, mode):
    # 临时文件 + fsync + os.replace；没换成（写、换哪一步失败）就不留临时文件
    temp = path + ".tmp-" + str(os.getpid())
    try:
        out = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        try:
            write_all(out, data)
            os.fchmod(out, mode)
            os.fsync(out)
        finally:
            os.close(out)
        os.replace(temp, path)
    finally:
        if os.path.lexists(temp):
            os.unlink(temp)


def cmd_person_remove(args):
    home = os.path.expanduser("~")
    me = require_identity(home, args)
    person_id = args.get("personId")
    if not isinstance(person_id, str) or PERSON_ID_RE.match(person_id) is None:
        raise HelperError("invalid", "personId must be 32 lowercase hex characters")
    if person_id == me["id"]:
        raise HelperError("self", "you cannot remove yourself")
    mine = reported_keys(home, args)

    def mutate(entries):
        assign_manager_if_none(entries)
        caller = require_manager(entries, me["id"])
        merge_keys(caller, mine)
        valid = roster_valid(entries)
        target = next((entry for entry in valid if entry["id"] == person_id), None)
        if target is None:
            raise HelperError("not-found", "that person is no longer on this linked computer")
        if target.get("manager") is True and sum(1 for entry in valid if entry.get("manager") is True) <= 1:
            raise HelperError("last-manager", "a linked computer needs at least one manager")
        name = clean_person_name(target.get("name"))
        theirs = entry_keys(target)
        remaining = [entry for entry in entries if entry.get("id") != person_id]
        others = set()
        for entry in remaining:
            others |= entry_keys(entry)
        now = int(time.time() * 1000)

        def remember(former):
            former = [entry for entry in former if entry.get("id") != person_id]
            former.append({"id": person_id, "name": name, "removedAt": now})
            return former[-MAX_FORMER:], None

        mutate_entries(home, "removed", remember)
        spared = theirs & (others | mine)
        if not theirs:
            keys = {"state": "none-recorded"}
        else:
            try:
                count, left = remove_authorized(home, theirs - spared, spared)
                if left > 0:
                    # 有留下的人也在用、此刻还在 authorized_keys 里的钥：没删，他的电脑可能还连得上
                    keys = {"state": "shared", "count": count}
                else:
                    keys = {"state": "deleted", "count": count} if count > 0 else {"state": "none-found"}
            except OSError as error:
                keys = {"state": "failed", "detail": str(error)[:300]}
        drop_picture_file(home, person_id)
        return remaining, {"people": members_of(remaining), "keys": keys}

    return mutate_entries(home, "people", mutate)


# 一个人一张图：字节存在 ~/.orbita-shared/pictures/<id>（0600，原子写），名册里他那一条记 "picture": <字节 sha256 的前 16 位>。
# 写、删都在名册那把锁里，只能改请求里那个 identityId 自己的。只收 PNG / JPEG / WebP（按文件头认）。
# 老助手的 person-remove 会留下一个没人指的文件：picture-get 只给名册里记着版本号的人，下一次有人换图时顺手删掉。

MAX_PICTURE_BYTES = 49152
MAX_PICTURE_IDS = 64
PICTURE_MARK_RE = re.compile(r"^[0-9a-f]{16}$")


def picture_format(data):
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return "png"
    if data[:3] == b"\xff\xd8\xff":
        return "jpeg"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "webp"
    return None


def pictures_dir(home):
    return os.path.join(shared_dir(home), "pictures")


def drop_picture_file(home, person_id):
    # 在 team_locked 里：等这条命令别的都写成了再删，失败撤回时头像文件还在
    if UNDO is not None:
        UNDO.later.append(lambda: drop_picture_file(home, person_id))
        return
    try:
        os.unlink(os.path.join(pictures_dir(home), person_id))
    except OSError:
        pass


def picture_marks(entries):
    marks = {}
    for entry in roster_valid(entries):
        mark = entry.get("picture")
        if isinstance(mark, str) and PICTURE_MARK_RE.match(mark) is not None:
            marks[entry["id"]] = mark
    return marks


def with_picture_marks(people, marks):
    return [dict(person, picture=marks[person["id"]]) if person["id"] in marks else person for person in people]


# "pictureRemovedAt"：这个人在哪一台上按了「去掉」、什么时候（毫秒）。没有这一条的「没有图」不算谁去掉过
def picture_removals(entries):
    removals = {}
    for entry in roster_valid(entries):
        mark = entry.get("picture")
        at = entry.get("pictureRemovedAt")
        if not (isinstance(mark, str) and PICTURE_MARK_RE.match(mark) is not None) and is_count(at):
            removals[entry["id"]] = at
    return removals


def with_picture_removals(people, removals):
    return [dict(person, pictureRemovedAt=removals[person["id"]]) if person["id"] in removals and "picture" not in person else person for person in people]


# "pictureAt"：这张图是什么时候设的（文件的修改时间，毫秒）。同一个人的两台电脑各有一张图时，后设的那张算数
def with_picture_times(home, people):
    out = []
    for person in people:
        if "picture" in person:
            try:
                person = dict(person, pictureAt=int(os.stat(os.path.join(pictures_dir(home), person["id"])).st_mtime * 1000))
            except OSError:
                pass
        out.append(person)
    return out


def decode_picture(raw):
    if not isinstance(raw, str) or len(raw) > (MAX_PICTURE_BYTES // 3 + 2) * 4:
        raise HelperError("invalid", "picture must be base64 of at most " + str(MAX_PICTURE_BYTES) + " bytes")
    try:
        data = base64.b64decode(raw, validate=True)
    except (binascii.Error, ValueError):
        raise HelperError("invalid", "picture is not valid base64")
    if not data or len(data) > MAX_PICTURE_BYTES:
        raise HelperError("invalid", "picture must be 1-" + str(MAX_PICTURE_BYTES) + " bytes")
    if picture_format(data) is None:
        raise HelperError("invalid", "picture must be PNG, JPEG or WebP")
    return data


def own_entry(entries, identity_id):
    mine = next((entry for entry in roster_valid(entries) if entry["id"] == identity_id), None)
    if mine is None:
        raise HelperError("no-identity", "no name chosen on this linked computer yet")
    return mine


def cmd_picture_set(args):
    identity_id = args.get("identityId")
    if not isinstance(identity_id, str) or PERSON_ID_RE.match(identity_id) is None:
        raise HelperError("invalid", "identityId must be 32 lowercase hex characters")
    data = decode_picture(args.get("data"))
    mark = hashlib.sha256(data).hexdigest()[:16]
    home = os.path.expanduser("~")

    def mutate(entries):
        mine = own_entry(entries, identity_id)
        directory = pictures_dir(home)
        ensure_dir0700(directory)
        path = os.path.join(directory, identity_id)
        write_bytes_atomic(path, data, 0o600)
        at = args.get("at")
        if is_count(at):
            stamp = min(at, now_ms()) / 1000.0
            os.utime(path, (stamp, stamp))
        mine["picture"] = mark
        mine.pop("pictureRemovedAt", None)
        keep = set(entry["id"] for entry in roster_valid(entries))
        for name in os.listdir(directory):
            if PERSON_ID_RE.match(name) is not None and name not in keep:
                drop_picture_file(home, name)
        return entries, {"picture": mark}

    return mutate_entries(home, "people", mutate)


def cmd_picture_remove(args):
    identity_id = args.get("identityId")
    if not isinstance(identity_id, str) or PERSON_ID_RE.match(identity_id) is None:
        raise HelperError("invalid", "identityId must be 32 lowercase hex characters")
    home = os.path.expanduser("~")

    def mutate(entries):
        mine = own_entry(entries, identity_id)
        mine.pop("picture", None)
        at = args.get("at")
        if is_count(at):
            mine["pictureRemovedAt"] = min(at, now_ms())
        else:
            mine.pop("pictureRemovedAt", None)
        drop_picture_file(home, identity_id)
        return entries, {"picture": None}

    return mutate_entries(home, "people", mutate)


def read_picture(home, person_id):
    fd, problem = open_regular(os.path.join(pictures_dir(home), person_id))
    if fd is None:
        return None
    try:
        if os.fstat(fd).st_size > MAX_PICTURE_BYTES:
            return None
        data = os.read(fd, MAX_PICTURE_BYTES + 1)
    except OSError:
        return None
    finally:
        os.close(fd)
    if not data or len(data) > MAX_PICTURE_BYTES or picture_format(data) is None:
        return None
    return data


def cmd_picture_get(args):
    raw = args.get("ids")
    if not isinstance(raw, list) or len(raw) > MAX_PICTURE_IDS:
        raise HelperError("invalid", "ids must be a list of at most " + str(MAX_PICTURE_IDS) + " person ids")
    home = os.path.expanduser("~")
    marks = picture_marks(read_entries_raw(home, "people"))
    pictures = []
    for pid in raw:
        if not isinstance(pid, str) or PERSON_ID_RE.match(pid) is None or pid not in marks:
            continue
        data = read_picture(home, pid)
        if data is not None:
            pictures.append({"id": pid, "picture": marks[pid], "data": base64.b64encode(data).decode("ascii")})
    return {"pictures": pictures}


# 名册条目里的 "line"：这个人的设备此刻走哪种线路、量得怎样。只收种类与数字，地址、主机名、端口、中转站账号一概不收，
# 所以记在名册条目里（随人删、老助手改名时原样保留），不另开文件。

LINE_REPORT_KINDS = ("direct", "tailscale", "relay")
MAX_LINE_MEDIAN_MS = 600000


def clean_line_report(raw):
    if not isinstance(raw, dict) or raw.get("kind") not in LINE_REPORT_KINDS:
        return None
    median = raw.get("medianMs")
    lost = raw.get("lost")
    at = raw.get("at")
    if median is not None and not (is_count(median) and median <= MAX_LINE_MEDIAN_MS):
        return None
    if lost is not None and not (is_count(lost) and lost <= 10):
        return None
    if not is_count(at):
        return None
    line = {"kind": raw["kind"], "medianMs": median, "lost": lost, "at": at}
    if raw["kind"] == "tailscale" and raw.get("tailscale") in ("direct", "relayed"):
        line["tailscale"] = raw["tailscale"]
    return line


def cmd_line_report(args):
    identity_id = args.get("identityId")
    if not isinstance(identity_id, str) or PERSON_ID_RE.match(identity_id) is None:
        raise HelperError("invalid", "identityId must be 32 lowercase hex characters")
    line = clean_line_report(args.get("line"))
    if line is None:
        raise HelperError("invalid", "line must be a kind, a median, a lost count and a time")
    line["at"] = min(line["at"], int(time.time() * 1000))
    home = os.path.expanduser("~")

    def mutate(entries):
        own_entry(entries, identity_id)["line"] = line
        return entries, {"line": line}

    return mutate_entries(home, "people", mutate)


def sanitize_author(raw, people):
    if not isinstance(raw, dict):
        return None
    return me_of(people, raw.get("id"))


def workspace_entry_ok(entry):
    return (isinstance(entry, dict) and clean_str(entry.get("id"), 40) != "" and clean_str(entry.get("dir"), 512).startswith("/")
            and clean_str(entry.get("name"), MAX_NAME) != "")


def shown_workspaces(entries):
    # list 列出来的那几条（原样条目）：认不出的（缺 id / 名字、目录不是绝对路径、不是对象）与目录同前面重复的不算。
    # 按 id 找工作区的命令（attach / detach / 按 id remove）也只认这几条：列表里看不见的，按 id 同样找不到
    shown = []
    seen_dirs = set()
    for entry in entries:
        if not workspace_entry_ok(entry):
            continue
        directory = clean_str(entry.get("dir"), 512)
        if directory in seen_dirs:
            continue
        seen_dirs.add(directory)
        shown.append(entry)
    return shown


def read_workspaces(home, skipped=None):
    # skipped 给了就把跳过的条数记进去
    entries = read_entries_raw(home, "workspaces", keep_all=True)
    shown = shown_workspaces(entries)
    if skipped is not None:
        skipped.append(len(entries) - len(shown))
    return [{"id": clean_str(entry.get("id"), 40), "dir": clean_str(entry.get("dir"), 512), "name": clean_str(entry.get("name"), MAX_NAME),
             "attached": attached_of(entry)} for entry in shown]


# 老助手的 workspace-add / workspace-remove 读写原样条目（read_entries_raw），不认识的 "attached" 原样留着，
# 所以老客户端登记、移除别的工作区不会抹掉它；老助手开回合不看它，只是不给 --add-dir。
def attached_of(entry):
    raw = entry.get("attached") if isinstance(entry, dict) else None
    out = []
    seen = set()
    for item in raw if isinstance(raw, list) else []:
        if not isinstance(item, dict):
            continue
        directory = clean_str(item.get("dir"), 512)
        if not directory.startswith("/") or "\x00" in directory or directory in seen:
            continue
        seen.add(directory)
        by = item.get("addedBy")
        by_id = by.get("id") if isinstance(by, dict) else None
        at = item.get("addedAt")
        out.append({
            "dir": directory,
            "addedBy": by_id if isinstance(by_id, str) and PERSON_ID_RE.match(by_id) is not None else None,
            "addedAt": at if isinstance(at, int) and not isinstance(at, bool) and at > 0 else 0,
        })
        if len(out) >= MAX_ATTACHED:
            break
    return out


def attached_problem(path):
    try:
        st = os.stat(path)
    except FileNotFoundError:
        return "missing"
    except NotADirectoryError:
        return "missing"
    except OSError:
        return "unreadable"
    if not stat.S_ISDIR(st.st_mode):
        return "not-directory"
    if not os.access(path, os.R_OK | os.X_OK):
        return "unreadable"
    return None


def attach_refusal(main_real, candidate_real, attached_reals):
    # 别的工作区的主文件夹、包含本工作区的上级文件夹故意不拒
    if inside(candidate_real, main_real):
        return "main-folder"
    if candidate_real in attached_reals:
        return "duplicate"
    if len(attached_reals) >= MAX_ATTACHED:
        return "invalid"
    return None


def dirs_for_run(main_real, cwd_real, attached):
    # 坏的跳过而不报错：一个文件夹不在了不该挡住整个回合
    out = []
    if cwd_real != main_real and attached_problem(main_real) is None:
        out.append(main_real)
    for item in attached:
        real = os.path.realpath(item["dir"])
        if real in out or inside(real, cwd_real) or attached_problem(real) is not None:
            continue
        out.append(real)
    return out


def ledger_owner_ids(home, people):
    # ledger.jsonl 只是 owners.json 的来源之一（老版本助手只记账、不登记会话的主人）：大了只读尾 4MB，
    # 每次 session_owners 看到这里有、owners.json 没有的就补进 owners.json，此后账本再长也丢不了
    path = os.path.join(shared_dir(home), "ledger.jsonl")
    found = {}
    try:
        size = os.path.getsize(path)
        with open(path, "rb") as handle:
            if size > LEDGER_TAIL_BYTES:
                handle.seek(size - LEDGER_TAIL_BYTES)
            data = handle.read().decode("utf-8", "replace")
    except OSError:
        return found
    for line in data.splitlines():
        try:
            obj = json.loads(line)
        except ValueError:
            continue
        if not isinstance(obj, dict):
            continue
        if obj.get("kind") != "start":
            continue
        sid = obj.get("sessionId")
        author = sanitize_author(obj.get("by"), people)
        if not is_uuid(sid) or author is None:
            continue
        if sid not in found:
            found[sid] = author["id"]
    return found


def owner_map(entries):
    owners = {}
    for entry in entries:
        sid = entry.get("sessionId")
        pid = entry.get("id")
        if is_uuid(sid) and isinstance(pid, str) and PERSON_ID_RE.match(pid) is not None and sid not in owners:
            owners[sid] = pid
    return owners


def session_used(home, sid, claude_config_dir):
    if os.path.isdir(os.path.join(shared_dir(home), "runs", sid)):
        return True
    roots = [os.path.join(home, ".claude", "projects")]
    if claude_config_dir:
        roots.append(os.path.join(claude_config_dir, "projects"))
    for root in roots:
        try:
            projects = os.listdir(root)
        except OSError:
            continue
        for project in projects:
            if os.path.isfile(os.path.join(root, project, sid + ".jsonl")):
                return True
    return False


def session_owners(home, people, claim=None, via=None):
    # ~/.orbita-shared/owners.json = {"owners": [{"sessionId", "id", "at"}]}：只增不改、先登记的为准，在 owners.lock 下写。
    # 列表的署名与 require_owner 都只看这一份。老会话的第一个 start 已经出了账本尾窗的补不回来，一直未署名。
    # claim 时调用方已确认这个 id 在本机没用过；两个人同时新开同一个 id，锁里只有一个记上。
    ledger = ledger_owner_ids(home, people)
    owners = owner_map(read_entries_raw(home, "owners"))
    if (claim is not None and claim[0] not in owners) or any(sid not in owners for sid in ledger):
        def mutate(entries):
            current = owner_map(entries)
            now = int(time.time() * 1000)
            for sid, pid in ledger.items():
                if sid not in current:
                    entries.append({"sessionId": sid, "id": pid, "at": now})
                    current[sid] = pid
            if claim is not None and claim[0] not in current:
                entry = {"sessionId": claim[0], "id": claim[1], "at": now}
                # 老助手读写 owners.json 时整条照抄（read_entries_raw 保留全部字段），via 这一笔不会丢
                if via == "agent":
                    entry["via"] = "agent"
                entries.append(entry)
                current[claim[0]] = claim[1]
            return entries, current

        owners = mutate_entries(home, "owners", mutate)
    named = {}
    for sid, pid in owners.items():
        author = me_of(people, pid)
        if author is not None:
            named[sid] = author
    return named


def agent_sessions(home):
    found = set()
    for entry in read_entries_raw(home, "owners"):
        sid = entry.get("sessionId")
        if entry.get("via") == "agent" and is_uuid(sid):
            found.add(sid)
    return found


def require_owner(home, sid, identity_id, claim, via=None):
    # 客户端主进程按快照先拒一次，这里是第二道。用过却没有主人的（命令行 / 别的工具开的）不认领：谁都只能看
    owner = session_owners(home, read_people(home), (sid, identity_id) if claim else None, via).get(sid)
    if owner is None or owner["id"] != identity_id:
        raise HelperError("not-owner", "only the person who started this session can continue or stop it")


def pid_alive(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True  # 活着，只是不归这个用户
    except OSError:
        return False
    return True


def live_turn(home, sid):
    rdir = os.path.join(shared_dir(home), "runs", sid)
    try:
        names = os.listdir(rdir)
    except OSError:
        return None
    for name in names:
        if not name.endswith(".pid"):
            continue
        try:
            with open(os.path.join(rdir, name), "r", encoding="utf-8") as handle:
                info = json.load(handle)
            pid = int(info.get("pid"))
        except (OSError, ValueError, TypeError):
            continue
        if pid > 0 and pid_alive(pid):
            return info
    return None


def parse_json_lines(data, drop_first_partial, drop_last_partial):
    lines = data.split(b"\n")
    if drop_first_partial and lines:
        lines = lines[1:]
    if drop_last_partial and lines:
        lines = lines[:-1]
    objs = []
    for raw in lines:
        raw = raw.strip()
        if not raw:
            continue
        try:
            obj = json.loads(raw.decode("utf-8", "replace"))
        except ValueError:
            continue
        if isinstance(obj, dict):
            objs.append(obj)
    return objs


def read_windows(path, size):
    with open(path, "rb") as handle:
        head = handle.read(HEAD_BYTES)
        tail = b""
        if size > HEAD_BYTES:
            handle.seek(max(HEAD_BYTES, size - TAIL_BYTES))
            tail = handle.read(TAIL_BYTES)
    head_objs = parse_json_lines(head, False, size > HEAD_BYTES)
    tail_objs = parse_json_lines(tail, True, False) if tail else []
    return head_objs, tail_objs


def user_text_of(obj):
    if obj.get("isMeta") is True:
        return None
    message = obj.get("message")
    if not isinstance(message, dict):
        return None
    content = message.get("content")
    text = None
    if isinstance(content, str):
        text = content
    elif isinstance(content, list):
        for block in content:
            if isinstance(block, dict) and block.get("type") == "text" and isinstance(block.get("text"), str):
                text = block["text"]
                break
    if text is None:
        return None
    text = " ".join(text.split())
    if not text or text.startswith("Caveat:") or text.startswith("<command-") or text.startswith("<local-command"):
        return None
    return text


def pick_title(head_objs, tail_objs):
    custom = None
    ai = None
    first_prompt = None
    for obj in head_objs + tail_objs:  # 头尾各自按文件顺序；尾部的一定晚于头部
        kind = obj.get("type")
        if kind == "custom-title":
            value = clean_str(obj.get("customTitle"), MAX_TITLE)
            if value:
                custom = value
        elif kind == "ai-title":
            value = clean_str(obj.get("aiTitle"), MAX_TITLE)
            if value:
                ai = value
    for obj in head_objs:
        if obj.get("type") == "user" and obj.get("isSidechain") is not True:
            text = user_text_of(obj)
            if text:
                first_prompt = ref_tags_as_titles(text)[:80]
                break
    return custom or ai or first_prompt or "Untitled"


def pick_cwd(head_objs):
    for obj in head_objs:
        cwd = obj.get("cwd")
        if isinstance(cwd, str) and cwd.startswith("/"):
            return cwd
    return None


def last_message_line(tail_objs, head_objs):
    for obj in reversed(tail_objs if tail_objs else head_objs):
        if obj.get("type") in ("user", "assistant") and obj.get("isSidechain") is not True:
            return obj
    return None


def classify_state(last, mtime, now):
    # 合成的 API 错误收尾 → failed；用户行 / 工具结果 / 带 tool_use 的 assistant 且 2 分钟内动过 → running；其余 → waiting。
    # waiting 超过 24 小时由主进程降成 idle
    if last is None:
        return "idle"
    if last.get("isApiErrorMessage") is True:
        return "failed"
    fresh = (now - mtime) <= RUNNING_WINDOW_SEC
    if last.get("type") == "user":
        return "running" if fresh else "waiting"
    message = last.get("message")
    content = message.get("content") if isinstance(message, dict) else None
    has_tool_use = isinstance(content, list) and any(
        isinstance(block, dict) and block.get("type") == "tool_use" for block in content
    )
    if has_tool_use and fresh:
        return "running"
    return "waiting"


def workspace_of(cwd, dirs):
    # cwd 等于某个登记目录或在它之下；嵌套时取最长（最具体）的那个
    best = None
    for directory in dirs:
        if cwd == directory or cwd.startswith(directory + "/"):
            if best is None or len(directory) > len(best):
                best = directory
    return best


def scan_session(path, sid, now, home, authors, dirs, agent_sids=frozenset(), unreadable=None, records=None, shown=None):
    # unreadable：给了就记下在盘上、却读不出或还没有 cwd 的（不等于没有这条会话）；读不出的另把 shown 记进 records
    try:
        stat = os.stat(path)
        head_objs, tail_objs = read_windows(path, stat.st_size)
    except OSError:
        if absent(path):
            return None
        if unreadable is not None:
            unreadable.append(sid)
        if records is not None and shown is not None:
            records.append(shown)
        return None
    cwd = pick_cwd(head_objs)
    if cwd is None:
        if unreadable is not None:
            unreadable.append(sid)
        return None
    workspace = workspace_of(cwd, dirs)
    if workspace is None:
        return None
    live = live_turn(home, sid)
    state = "running" if live is not None else classify_state(last_message_line(tail_objs, head_objs), stat.st_mtime, now)
    info = {
        "id": sid,
        "dir": workspace,
        "title": pick_title(head_objs, tail_objs),
        "state": state,
        "lastActiveAt": int(stat.st_mtime * 1000),
        "author": authors.get(sid),
    }
    # 只在是的时候带：老客户端不认这个键，照旧显示
    if sid in agent_sids:
        info["byAgent"] = True
    return info


def cmd_list(args):
    # 目录已经不在的工作区照样回，带 missing 标记，不悄悄吞掉
    now = time.time()
    home = os.path.expanduser("~")
    people = read_people(home)
    # 署名连被移除的人一起查（他过去的会话照样署他的名字）；「我」与名册只认还在名册里的
    names = read_names(home)
    authors = session_owners(home, names)
    agent_sids = agent_sessions(home)
    skipped = []
    workspaces = read_workspaces(home, skipped)
    dirs = [entry["dir"] for entry in workspaces]
    by_dir = {entry["dir"]: [] for entry in workspaces}
    unreadable = []
    projects = os.path.join(home, ".claude", "projects")
    # projects/ 或其中一个目录列不出：那里的会话点不出名，只能说「还有没列出来的」（同 agent/）
    claude_unlisted = False
    # 在却读不出的记录，显示用的路径（unreadableRecords）：客户端在那台的组头下点名
    records = []
    try:
        folders = project_folders(projects) if dirs else []
    except HelperError:
        folders = []
        claude_unlisted = True
        records.append("~/.claude/projects")
    for project in folders:
        project_dir = os.path.join(projects, project)
        try:
            files = sorted(names_in(project_dir, "~/.claude/projects/" + project))
        except HelperError:
            claude_unlisted = True
            records.append("~/.claude/projects/" + project)
            continue
        for name in files:
            if not name.endswith(".jsonl"):
                continue
            sid = name[:-len(".jsonl")]
            if not is_uuid(sid):
                continue  # 不是会话文件（Claude Code 的会话 id 恒为 UUID）
            info = scan_session(os.path.join(project_dir, name), sid, now, home, authors, dirs, agent_sids, unreadable,
                                records, "~/.claude/projects/" + project + "/" + name)
            if info is None:
                continue
            bucket = by_dir[info["dir"]]
            if len(bucket) < MAX_SESSIONS_PER_WORKSPACE:
                bucket.append(info)
    for info in agent_list(home, now, authors, dirs, agent_sids):
        if len(by_dir[info["dir"]]) < MAX_SESSIONS_PER_WORKSPACE:
            by_dir[info["dir"]].append(info)
    if dirs:
        unreadable.extend(agent_unreadable(home, dirs))
    try:
        agent_names(home)
        agent_unlisted = False
    except HelperError:
        agent_unlisted = True
    titles = session_titles(home)
    unreadable_subs = []
    mark_subs(home, by_dir, unreadable_subs)
    result = []
    for entry in workspaces:
        sessions = by_dir[entry["dir"]]
        sessions.sort(key=lambda item: item["lastActiveAt"], reverse=True)
        for info in sessions:
            if info["id"] in titles:
                info["title"] = titles[info["id"]]
        result.append(
            {
                "id": entry["id"],
                "dir": entry["dir"],
                "name": entry["name"],
                "missing": not os.path.isdir(entry["dir"]),
                "sessions": sessions,
                "attached": [attached_view(item, names) for item in entry["attached"]],
                "sessionRefs": True,
            }
        )
    # now 是互联电脑的钟：客户端据此判断主人在不在线、换算多久前同步
    now_cloud = now_ms()
    mirrors = list_mirrors(home, [entry["id"] for entry in workspaces], names, now_cloud)
    for item in result:
        item["mirrors"] = mirrors.get(item["id"], [])
    # 留言跟着 list 走：指纹（notesSig）没变只多一次 stat。名册每次都回：留言里只有 id，改名不必等留言文件变
    notes = list_notes(home, args.get("notesSig"), set(entry["id"] for entry in workspaces))
    roster = read_entries_raw(home, "people")
    marks = picture_marks(roster)
    out = {"workspaces": result, "me": me_of(people, args.get("identityId")), "now": now_cloud, "sessionEdits": True,
            "people": with_picture_removals(with_picture_times(home, with_picture_marks(people_list(people), marks)), picture_removals(roster)),
            "former": people_list(dict((pid, name) for pid, name in names.items() if pid not in people)), "notes": notes}
    # probe = 客户端在等的那几条会话（引用了它本机会话的）：逐条回在不在，不受名单上限影响。老客户端不带这个参数，就不回这个键
    probe = args.get("probe")
    if isinstance(probe, list):
        out["probed"] = probe_sessions(home, [sid for sid in probe if is_uuid(sid)][:MAX_PROBED], dirs)
    if unreadable_subs:
        out["subsUnreadable"] = sorted(unreadable_subs)[:MAX_PROBED]
    records += ["~/.orbita-shared/" + ("agent/" if item == "agent/" else subs_shown(item)) for item in unreadable_subs]
    if records:
        out["unreadableRecords"] = sorted(set(records))[:MAX_PROBED]
    # 名单里认不出、跳过了的条目数：没有就不带这个键
    if skipped[0] > 0:
        out["workspacesSkipped"] = skipped[0]
    # 在盘上、这一次没列出来的（读不出、还认不出在哪个目录）：客户端据此不把它们当成没了。没有就不带这个键
    # agent/、~/.claude/projects 列不出：那里的会话一条都点不出名，只能说「还有没列出来的」
    if unreadable or agent_unlisted or claude_unlisted:
        out["unreadable"] = sorted(set(unreadable))[:MAX_UNREADABLE_LISTED]
        if len(set(unreadable)) > MAX_UNREADABLE_LISTED or agent_unlisted or claude_unlisted:
            out["unreadableMore"] = True
    return out


def project_folders(projects):
    # ~/.claude/projects 下的目录（零散的普通文件不算）；projects/ 在却列不出：失败并点名
    return [name for name in sorted(names_in(projects, "~/.claude/projects")) if not plain_file(os.path.join(projects, name))]


def probe_sessions(home, sids, dirs):
    # 每条只看它自己的文件（agent/<id>/ 与每个 projects/<目录>/<id>.jsonl），不扫全部会话。口径同 list：
    # present = 在、读得出、落在登记的工作区里（list 不到上限就会列出它）；unreadable = 在盘上却读不出或还没有 cwd；其余 gone。
    # 盘上的量：每个 projects/<目录> 至多列一次（不论问了几条），每条在的会话只读头部窗口里到第一条带 cwd 的那一行
    projects = os.path.join(home, ".claude", "projects")
    try:
        project_names = sorted(names_in(projects, "~/.claude/projects")) if dirs else []
        projects_problem = False
    except HelperError:
        project_names = []
        projects_problem = True
    out = {}
    places = None
    for sid in sids:
        state = agent_presence(home, sid, dirs)
        if state is None:
            if places is None:
                places = claude_places(projects, project_names, set(sids))
            state = claude_presence(projects, places, sid, dirs)
            if state == "gone" and projects_problem:
                state = "unreadable"
        out[sid] = state
    return out


def agent_presence(home, sid, dirs):
    # 不是 Orbita 自己的会话：None
    try:
        os.stat(agent_dir(home, sid))
    except OSError:
        return None if absent(agent_dir(home, sid)) else "unreadable"
    info = agent_session_info(home, sid)
    if info is None:
        return "unreadable"
    if workspace_of(info["dir"], dirs) is None:
        return "gone"
    log = os.path.join(agent_dir(home, sid), "log.jsonl")
    try:
        os.stat(log)
    except OSError:
        return "gone" if absent(log) else "unreadable"
    return "present"


def claude_places(projects, project_names, wanted):
    # 回 ({会话 id: [有它的 projects/<目录>]}, [列不出的目录])：列不出的目录逐条按路径去问
    found = {}
    unlisted = []
    for project in project_names:
        folder = os.path.join(projects, project)
        try:
            names = os.listdir(folder)
        except OSError:
            if not (absent(folder) or plain_file(folder)):
                unlisted.append(project)
            continue
        for name in names:
            if name.endswith(".jsonl") and name[:-len(".jsonl")] in wanted:
                found.setdefault(name[:-len(".jsonl")], []).append(project)
    return found, unlisted


def claude_presence(projects, places, sid, dirs):
    found, unlisted = places
    unreadable = False
    for project in found.get(sid, []) + unlisted:
        path = os.path.join(projects, project, sid + ".jsonl")
        try:
            cwd = head_cwd(path)
        except OSError:
            if not absent(path):
                unreadable = True
            continue
        if cwd is None:
            unreadable = True
        elif workspace_of(cwd, dirs) is not None:
            return "present"
    return "unreadable" if unreadable else "gone"


PROBE_CHUNK = 8192


def line_cwd(raw):
    raw = raw.strip()
    if not raw:
        return None
    try:
        obj = json.loads(raw.decode("utf-8", "replace"))
    except ValueError:
        return None
    cwd = obj.get("cwd") if isinstance(obj, dict) else None
    return cwd if isinstance(cwd, str) and cwd.startswith("/") else None


def head_cwd(path):
    # 同 pick_cwd(read_windows 的头部)：头部窗口（HEAD_BYTES）里第一条带绝对 cwd 的整行；窗口之外的那半行不算。
    # 一块一块读（不经缓冲，读多少就是向盘要多少），读到那一行就停：至多 HEAD_BYTES，通常是第一块
    with open(path, "rb", buffering=0) as handle:
        size = os.fstat(handle.fileno()).st_size
        pending = b""
        got = 0
        while got < HEAD_BYTES:
            chunk = handle.read(min(PROBE_CHUNK, HEAD_BYTES - got))
            if not chunk:
                break
            got += len(chunk)
            lines = (pending + chunk).split(b"\n")
            pending = lines.pop()
            for raw in lines:
                cwd = line_cwd(raw)
                if cwd is not None:
                    return cwd
    return line_cwd(pending) if size <= HEAD_BYTES else None


def agent_unreadable(home, dirs):
    # Orbita 自己的会话里 agent_list 跳过的、却在盘上的：session.json 读不出，或日志 stat 不了（不读日志）
    try:
        names = sorted(agent_names(home))
    except HelperError:
        return []
    out = []
    for sid in names:
        if not is_uuid(sid):
            continue
        info = agent_session_info(home, sid)
        if info is None:
            out.append(sid)
            continue
        if workspace_of(info["dir"], dirs) is None:
            continue
        log = os.path.join(agent_dir(home, sid), "log.jsonl")
        try:
            os.stat(log)
        except OSError:
            if not absent(log):
                out.append(sid)
    return out


def attached_view(item, names):
    view = {"dir": item["dir"], "addedBy": me_of(names, item["addedBy"]), "addedAt": item["addedAt"]}
    problem = attached_problem(item["dir"])
    if problem is not None:
        view["problem"] = problem
    return view


def unreadable_file(name):
    # name 相对 ~/.orbita-shared；~/ 打头的（~/.claude/projects 下的）原样
    shown = name if name.startswith("~/") else "~/.orbita-shared/" + name
    return HelperError("unreadable-file", shown + " exists but could not be read; it was left as it is")


def read_json_strict(path, shown, code="unreadable-file"):
    # 不在 = None，只认 lstat 说这一项没有：指到不存在处的软链是在、读不出。在却读不出、解不开：失败，原件不动
    try:
        with open(path, "r", encoding="utf-8") as handle:
            return json.load(handle)
    except FileNotFoundError:
        if absent(path):
            return None
        raise HelperError(code, unreadable_file(shown).message)
    except (OSError, ValueError):
        raise HelperError(code, unreadable_file(shown).message)


def read_entries_at(path, key, shown, code="unreadable-file", version=None):
    # 不在 = None；在却读不出、骨架不对（不是对象、key 不是列表、version 对不上）：整条命令失败（当成空写回去等于把它清掉）
    raw = read_json_strict(path, shown, code)
    if raw is None:
        return None
    entries = raw.get(key) if isinstance(raw, dict) else None
    if not isinstance(entries, list) or (version is not None and raw.get("v") != version):
        raise HelperError(code, unreadable_file(shown).message)
    return raw


def read_entries_file(home, stem):
    raw = read_entries_at(os.path.join(shared_dir(home), stem + ".json"), stem, stem + ".json")
    return {stem: []} if raw is None else raw


def read_entries_raw(home, stem, keep_all=False):
    entries = read_entries_file(home, stem)[stem]
    return list(entries) if keep_all else [entry for entry in entries if isinstance(entry, dict)]


def is_dict(value):
    return isinstance(value, dict)


def json_copy(value):
    return json.loads(json.dumps(value))


def write_json_file(path, value, indent=2):
    # 原子替换（临时文件 0600 + fsync + os.replace）：读者要么看到旧的完整 JSON，要么看到新的；没换成就不留临时文件
    temp = path + ".tmp-" + str(os.getpid())
    try:
        with os.fdopen(os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w", encoding="utf-8") as handle:
            json.dump(value, handle, ensure_ascii=False, indent=indent)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temp, path)
    finally:
        if os.path.lexists(temp):
            os.unlink(temp)


def rewrite_entries(path, key, shown, mutate, understood=is_dict, code="unreadable-file", version=None, lock=None, indent=2):
    # 改写 {key: [条目], ...} 这一类文件的唯一一处，调用方持着它的锁（lock = 那把锁的路径，撤回时再拿同一把）。
    # mutate 只看得到 understood 的条目，回 (新条目, 结果)，新条目为 None = 不写；别的条目（更新的助手写的、坏了的）
    # 与顶层别的键原样写回。在 team_locked 里时，改了哪些条目记进 UNDO
    raw = read_entries_at(path, key, shown, code, version)
    existed = raw is not None
    if raw is None:
        raw = {key: []} if version is None else {"v": version, key: []}
    entries = [entry for entry in raw[key] if understood(entry)]
    foreign = [entry for entry in raw[key] if not understood(entry)]
    before = json_copy(entries) if UNDO is not None else None
    new_entries, result = mutate(entries)
    if new_entries is None:
        return result
    whole = dict(raw)
    whole[key] = list(new_entries) + foreign
    write_json_file(path, whole, indent)
    if before is not None:
        UNDO.steps.append({"kind": "entries", "path": path, "key": key, "shown": shown, "lock": lock, "existed": existed,
                           "understood": understood, "version": version, "code": code, "indent": indent,
                           "before": before, "after": json_copy(list(new_entries))})
    return result


def locked_file(lockpath):
    handle = os.fdopen(os.open(lockpath, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600), "a", encoding="utf-8")
    fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
    return handle


def mutate_entries(home, stem, mutate):
    # 文件锁 + 原子写：两个客户端同时改不互相踩，写到一半被 kill 也不留半截 JSON。mutate 抛 HelperError = 不写
    ensure_dir0700(shared_dir(home))
    lockpath = os.path.join(shared_dir(home), stem + ".lock")
    with locked_file(lockpath):
        return rewrite_entries(os.path.join(shared_dir(home), stem + ".json"), stem, stem + ".json", mutate, lock=lockpath)


def cmd_workspace_add(args):
    directory = clean_str(args.get("dir"), 512)
    name = clean_str(args.get("name"), MAX_NAME)
    if not directory.startswith("/"):
        raise HelperError("invalid", "dir must be an absolute path")
    if not name or name_refused(name):
        raise HelperError("invalid", "name must not be empty or carry control or text-direction characters")
    real = os.path.realpath(directory)
    if name_refused(directory) or name_refused(real):
        raise HelperError("invalid", "the folder path carries a line break, control or text-direction character")
    if not os.path.isdir(real):
        raise HelperError("missing", "directory does not exist: " + directory[:120])
    home = os.path.expanduser("~")
    require_inside_home(home, real, directory)
    created_by = require_identity(home, args)
    return register_workspace(home, real, name, created_by)


def register_workspace(home, real, name, created_by):
    def mutate(entries):
        for entry in entries:
            if not workspace_entry_ok(entry):
                continue
            existing = clean_str(entry.get("dir"), 512)
            if os.path.realpath(existing) == real:
                raise HelperError("duplicate", "directory already registered as: " + clean_str(entry.get("name"), MAX_NAME))
        entry = {
            "id": "ws-" + uuid.uuid4().hex[:12],
            "dir": real,
            "name": name,
            "createdBy": created_by,
            "createdAt": int(time.time() * 1000),
        }
        entries.append(entry)
        return entries, entry

    return mutate_entries(home, "workspaces", mutate)


def inside_home(home, real):
    # 按真实路径比：家目录里一条指到外面的软链也算外面
    top = os.path.realpath(home)
    return real == top or real.startswith(top.rstrip("/") + "/")


def require_inside_home(home, real, shown):
    if not inside_home(home, real):
        raise HelperError("outside-home", "outside the home folder of this account: " + shown[:120])


def folder_name_problem(name):
    if name == "":
        return "empty"
    if "/" in name:
        return "slash"
    if name in (".", ".."):
        return "dots"
    if len(name) > MAX_NAME:
        return "too-long"
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in name):
        return "control"
    return None


def cmd_workspace_create(args):
    # 新建一个文件夹并登记成共享工作区：已经有同名的什么都不建；登记失败把刚建的空文件夹删掉
    parent = clean_str(args.get("parent"), 512)
    folder = args.get("folder")
    name = clean_str(args.get("name"), MAX_NAME)
    if not parent.startswith("/") or "\x00" in parent:
        raise HelperError("invalid", "parent must be an absolute path")
    if not isinstance(folder, str) or folder_name_problem(folder) is not None:
        raise HelperError("invalid", "folder name not allowed")
    if not name or name_refused(name):
        raise HelperError("invalid", "name must not be empty or carry control or text-direction characters")
    real_parent = os.path.realpath(parent)
    if not os.path.isdir(real_parent):
        raise HelperError("missing", "directory does not exist: " + parent[:120])
    home = os.path.expanduser("~")
    require_inside_home(home, real_parent, parent)
    created_by = require_identity(home, args)
    target = os.path.join(real_parent, folder)
    if name_refused(parent) or name_refused(target):
        raise HelperError("invalid", "the folder path carries a line break, control or text-direction character")
    if os.path.lexists(target):
        raise HelperError("exists", "already exists: " + folder[:120])
    try:
        os.mkdir(target)
    except FileExistsError:
        raise HelperError("exists", "already exists: " + folder[:120])
    except PermissionError:
        raise HelperError("permission", "permission denied: " + parent[:120])
    try:
        return register_workspace(home, os.path.realpath(target), name, created_by)
    except BaseException:
        try:
            os.rmdir(target)
        except OSError:
            pass
        raise


def cmd_workspace_remove(args):
    # 只删名单里的条目，绝不碰目录本身
    ws_id = clean_str(args.get("id"), 40)
    by_dir = clean_str(args.get("dir"), 512)
    if not ws_id and not by_dir.startswith("/"):
        raise HelperError("invalid", "id or absolute dir required")
    real_dir = os.path.realpath(by_dir) if by_dir else None

    def matches(entry, shown):
        if not workspace_entry_ok(entry):
            return False
        if ws_id:
            return clean_str(entry.get("id"), 40) == ws_id and any(entry is each for each in shown)
        existing = clean_str(entry.get("dir"), 512)
        return existing == by_dir or (existing != "" and os.path.realpath(existing) == real_dir)

    def mutate(entries):
        shown = shown_workspaces(entries)
        kept = [entry for entry in entries if not matches(entry, shown)]
        if len(kept) == len(entries):
            raise HelperError("not-found", "no such id in the registry")
        return kept, {"removed": ws_id or by_dir}

    return mutate_entries(os.path.expanduser("~"), "workspaces", mutate)


ATTACH_REFUSALS = {
    "main-folder": "this folder is the workspace's own folder or inside it",
    "duplicate": "this folder is already attached",
    "invalid": "too many attached folders (at most " + str(MAX_ATTACHED) + ")",
}


def require_attach_args(args):
    ws_id = clean_str(args.get("workspaceId"), 40)
    directory = clean_str(args.get("dir"), 512)
    if WS_ID_RE.match(ws_id) is None:
        raise HelperError("invalid", "workspaceId must be ws- followed by 12 lowercase hex characters")
    if not directory.startswith("/") or "\x00" in directory:
        raise HelperError("invalid", "dir must be an absolute path")
    return ws_id, directory


def raw_workspace(entries, ws_id):
    for entry in shown_workspaces(entries):
        if clean_str(entry.get("id"), 40) == ws_id:
            return entry
    raise HelperError("not-found", "no workspace with this id")


def cmd_workspace_attach(args):
    ws_id, directory = require_attach_args(args)
    real = os.path.realpath(directory)
    if name_refused(directory) or name_refused(real):
        raise HelperError("invalid", "the folder path carries a line break, control or text-direction character")
    problem = attached_problem(real)
    if problem is not None:
        raise HelperError(problem, problem + ": " + directory[:120])
    home = os.path.expanduser("~")
    by = require_identity(home, args)

    def mutate(entries):
        target = raw_workspace(entries, ws_id)
        main_real = os.path.realpath(clean_str(target.get("dir"), 512))
        reals = [os.path.realpath(item["dir"]) for item in attached_of(target)]
        refusal = attach_refusal(main_real, real, reals)
        if refusal is not None:
            raise HelperError(refusal, ATTACH_REFUSALS[refusal])
        item = {"dir": real, "addedBy": by, "addedAt": now_ms()}
        raw = target.get("attached")
        target["attached"] = (raw if isinstance(raw, list) else []) + [item]
        return entries, {"dir": real, "addedAt": item["addedAt"]}

    return mutate_entries(home, "workspaces", mutate)


def cmd_workspace_detach(args):
    # 已经不在名单里不报错：两个人同时拿掉同一个都算成
    ws_id, directory = require_attach_args(args)
    real = os.path.realpath(directory)

    def matches(item):
        if not isinstance(item, dict):
            return False
        existing = clean_str(item.get("dir"), 512)
        return existing != "" and (existing == directory or os.path.realpath(existing) == real)

    def mutate(entries):
        target = raw_workspace(entries, ws_id)
        raw = target.get("attached")
        items = raw if isinstance(raw, list) else []
        kept = [item for item in items if not matches(item)]
        if len(kept) != len(items):
            target["attached"] = kept
        return entries, {"removed": len(kept) != len(items)}

    return mutate_entries(os.path.expanduser("~"), "workspaces", mutate)


def cmd_dirs(args):
    home = os.path.expanduser("~")
    path = clean_str(args.get("path"), 512) if args.get("path") is not None else home
    if not path.startswith("/"):
        raise HelperError("invalid", "path must be an absolute path")
    if not os.path.isdir(path):
        raise HelperError("missing", "directory does not exist: " + path[:120])
    # 选工作区的文件夹才以家目录为顶；附加文件夹（老客户端不给 purpose 时同样）哪里都能列
    if args.get("purpose") == "workspace":
        require_inside_home(home, os.path.realpath(path), path)
    names = []
    truncated = False
    try:
        it = os.scandir(path)
    except PermissionError:
        raise HelperError("permission", "permission denied: " + path[:120])
    with it:
        for entry in it:
            try:
                if not entry.is_dir(follow_symlinks=False):
                    continue
            except OSError:
                continue
            if entry.name.startswith("."):
                continue
            names.append(entry.name)
            if len(names) >= MAX_DIRS_LISTED:
                truncated = True
                break
    names.sort()
    registered = set()
    for entry in read_workspaces(home):
        registered.add(entry["dir"])
        registered.add(os.path.realpath(entry["dir"]))
    entries = []
    for name in names:
        full = os.path.join(path, name)
        entries.append({"name": name, "registered": full in registered or os.path.realpath(full) in registered})
    return {"path": path, "dirs": names, "entries": entries, "truncated": truncated, "home": home}


def append_ledger(home, record):
    # 追加也上锁：两个客户端同时记账不交错
    ensure_dir0700(shared_dir(home))
    path = os.path.join(shared_dir(home), "ledger.jsonl")
    with os.fdopen(open_private(path, True), "a", encoding="utf-8") as handle:
        fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
        handle.write(json.dumps(record, ensure_ascii=False) + "\n")
        handle.flush()
        os.fsync(handle.fileno())
        fcntl.flock(handle.fileno(), fcntl.LOCK_UN)


def cmd_start(args):
    directory = clean_str(args.get("dir"), 512)
    sid = args.get("sessionId")
    prompt = args.get("prompt")
    if not directory.startswith("/"):
        raise HelperError("invalid", "dir must be an absolute path")
    real = os.path.realpath(directory)
    if not os.path.isdir(real):
        raise HelperError("invalid", "directory does not exist: " + directory[:120])
    home = os.path.expanduser("~")
    # 目录必须等于某个已登记的共享工作区或在其之下，不能只验存在（不然任何路径都能被起回合）；用 realpath 比
    workspaces = read_workspaces(home)
    registered = [entry["dir"] for entry in workspaces]
    home_dir = workspace_of(real, registered)
    if home_dir is None:
        raise HelperError("unknown-workspace", "dir is not inside any registered workspace")
    directory = real
    owning = next(entry for entry in workspaces if entry["dir"] == home_dir)
    add_dirs = dirs_for_run(os.path.realpath(home_dir), real, owning["attached"])
    if not is_uuid(sid):
        raise HelperError("invalid", "sessionId must be a UUID")
    if not isinstance(prompt, str) or not prompt.strip() or len(prompt) > MAX_PROMPT:
        raise HelperError("invalid", "prompt is empty or over 64KB")
    claude_path = clean_str(args.get("claudePath"), 512)
    claude_config_dir = clean_str(args.get("claudeConfigDir"), 512)
    if claude_path and not claude_path.startswith("/"):
        raise HelperError("invalid", "claudePath must be an absolute path")
    if claude_config_dir and not claude_config_dir.startswith("/"):
        raise HelperError("invalid", "claudeConfigDir must be an absolute path")
    model = args.get("model")
    if model is not None and (not isinstance(model, str) or MODEL_RE.fullmatch(model) is None):
        raise HelperError("invalid", "model is malformed")
    effort = args.get("effort")
    if effort is not None and effort not in EFFORTS:
        raise HelperError("invalid", "effort is not a known level")
    by = require_identity(home, args)
    if agent_session_info(home, sid) is not None:
        raise HelperError("engine", "this session runs on your own model; it cannot continue with Claude Code")
    via = "agent" if args.get("via") == "agent" else None
    # 在拿锁之前：别人的会话正在跑时回 not-owner，不回 busy。新开的在这里登记主人
    claim = args.get("resume") is not True and not session_used(home, sid, claude_config_dir)
    require_owner(home, sid, by["id"], claim, via)
    turn_id = uuid.uuid4().hex[:12]
    locks = os.path.join(shared_dir(home), "locks")
    runs = os.path.join(shared_dir(home), "runs", sid)
    ensure_dir0700(locks)
    ensure_dir0700(runs)
    lock_path = os.path.join(locks, sid + ".lock")
    lock_fd = os.open(lock_path, os.O_RDWR | os.O_CREAT, 0o600)
    try:
        fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        holder = None
        try:
            with open(lock_path, "r", encoding="utf-8") as handle:
                holder = sanitize_author(json.load(handle).get("by"), read_names(home))
        except (OSError, ValueError):
            pass
        os.close(lock_fd)
        return {"started": False, "busy": holder}
    # start 进程退出后，包装进程靠继承的 fd 继续持锁（锁跟着打开文件描述走，不走进程）
    os.ftruncate(lock_fd, 0)
    os.write(lock_fd, json.dumps({"by": by, "turnId": turn_id, "since": int(time.time() * 1000)}).encode("utf-8"))
    payload = {
        "sessionId": sid,
        "turnId": turn_id,
        "dir": directory,
        "prompt": prompt,
        "resume": args.get("resume") is True,
        "model": model or "",
        "effort": effort or "",
        "claudePath": claude_path,
        "claudeConfigDir": claude_config_dir,
        "by": by,
        "startedAt": int(time.time() * 1000),
        "addDirs": add_dirs,
    }
    if via is not None:
        payload["via"] = via
    request_id = turn_request_id(args.get("requestId"))
    if request_id is not None:
        payload["requestId"] = request_id
    # 提示词走文件（0600）不进命令行：ps 对同机的其他用户可见
    payload_path = os.path.join(runs, turn_id + ".json")
    payload_fd = os.open(payload_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(payload_fd, "w", encoding="utf-8") as handle:
        json.dump(payload, handle, ensure_ascii=False)
    log_path = os.path.join(runs, turn_id + ".log")
    with os.fdopen(open_private(log_path, True), "ab") as log:
        proc = subprocess.Popen(
            [sys.executable, os.path.abspath(__file__), "--run", payload_path, str(lock_fd)],
            stdin=subprocess.DEVNULL,
            stdout=log,
            stderr=log,
            start_new_session=True,  # 脱离终端与进程组：ssh 断了回合照跑
            pass_fds=(lock_fd,),
        )
    os.close(lock_fd)
    note_wrapper(runs, turn_id, proc, {"pid": proc.pid, "pgid": proc.pid, "turnId": turn_id, "by": by, "startedAt": payload["startedAt"]})
    follow_sub_turn(home, sid, turn_id, args)
    return await_turn_start(runs, sid, turn_id, proc, TURN_START_WAIT_SEC)


TURN_START_WAIT_SEC = 2


def note_wrapper(runs, turn_id, proc, info):
    # 包装进程报到（.started）之前就记下它的 pid：在跑、能停、tail 不当没起来，都凭它还活着；它报到时整份换掉
    path = os.path.join(runs, turn_id + ".pid")
    if os.path.exists(os.path.join(runs, turn_id + ".started")):
        return
    temp = path + ".tmp-" + str(os.getpid())
    try:
        with os.fdopen(os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w", encoding="utf-8") as handle:
            json.dump(info, handle)
        os.link(temp, path)
    except OSError:
        pass
    finally:
        try:
            os.unlink(temp)
        except OSError:
            pass
    forget_dead_wrapper(runs, turn_id, proc)


def wrapper_record(runs, turn_id, proc):
    # 记着这个包装进程 pid 的那份 .pid（不论谁写的）；早记的那份没有 claudePid / runnerPid
    try:
        with open(os.path.join(runs, turn_id + ".pid"), "r", encoding="utf-8") as handle:
            info = json.load(handle)
    except (OSError, ValueError):
        return None
    return info if isinstance(info, dict) and info.get("pid") == proc.pid else None


def forget_dead_wrapper(runs, turn_id, proc):
    # 包装进程确知已经退了：记着它 pid 的 .pid 删掉，不然 pid 一被复用，这一轮就一直「在跑」、停会打到别人的进程组
    if proc.poll() is None or wrapper_record(runs, turn_id, proc) is None:
        return
    try:
        os.unlink(os.path.join(runs, turn_id + ".pid"))
    except OSError:
        pass


def settle_wrapper_record(runs, turn_id, proc, keep_own, deadline):
    # 回话之前等那份 .pid 有个定论：没了；或（keep_own）换成了包装进程自己的那份；或包装进程退了、删掉它。
    # 报到之后还是早记的那份 = 它马上整份换掉，或已经做完删了、早记的这份是后来才补上的；留了 .err 的接下来就删 .pid、退出。
    # 等到 deadline 还没定论就不等了：早记的那份记着的是还活着的包装进程，它收尾时自己删
    while True:
        info = wrapper_record(runs, turn_id, proc)
        if info is None or (keep_own and ("claudePid" in info or "runnerPid" in info)):
            return
        if proc.poll() is not None:
            forget_dead_wrapper(runs, turn_id, proc)
            return
        if time.time() >= deadline:
            return
        time.sleep(0.05)


def wrapper_gone_or_started(runs, turn_id, proc, deadline):
    # 等包装进程退了或报到了；到 deadline 为止。回它是不是已经有了定论
    while proc.poll() is None and not os.path.exists(os.path.join(runs, turn_id + ".started")):
        if time.time() >= deadline:
            return False
        time.sleep(0.05)
    return True


def await_turn_start(runs, sid, turn_id, proc, wait_sec):
    # 起没起来只凭证据：报到了（.started）是起了；留了 .err、或没报到就退了，是没起来。
    # 等到时候了包装进程还活着：是起了、只是慢，回合 id 照回，结局走这一轮自己的收尾
    started_path = os.path.join(runs, turn_id + ".started")
    err_path = os.path.join(runs, turn_id + ".err")
    deadline = time.time() + wait_sec
    while True:
        if os.path.exists(started_path):
            settle_wrapper_record(runs, turn_id, proc, True, deadline)
            return {"started": True, "turnId": turn_id}
        exited = proc.poll() is not None
        if os.path.exists(err_path):
            try:
                with open(err_path, "r", encoding="utf-8", errors="replace") as handle:
                    text = handle.read(200)
            except OSError:
                text = ""
            settle_wrapper_record(runs, turn_id, proc, False, deadline)
            raise HelperError("start-failed", text or "the turn failed to start")
        if exited:
            forget_dead_wrapper(runs, turn_id, proc)
            if os.path.exists(started_path):
                return {"started": True, "turnId": turn_id}
            raise HelperError("start-failed", "turn failed to start (see runs/" + sid[:8] + ".../" + turn_id + ".log)")
        if time.time() >= deadline and proc.poll() is None:
            return {"started": True, "turnId": turn_id}
        time.sleep(0.05)


def cmd_run(payload_path, lock_fd_text):
    lock_fd = int(lock_fd_text)  # 不碰它，让它开到进程结束
    try:
        with open(payload_path, "r", encoding="utf-8") as handle:
            payload = json.load(handle)
    except (OSError, ValueError):
        return 2
    sid = payload["sessionId"]
    turn_id = payload["turnId"]
    home = os.path.expanduser("~")
    runs = os.path.join(shared_dir(home), "runs", sid)
    started = time.time()
    start_record = {
        "t": int(started * 1000), "sessionId": sid, "turnId": turn_id, "kind": "start",
        "by": payload["by"], "cwd": payload["dir"], "title": ref_tags_as_titles(payload["prompt"])[:80],
    }
    if payload.get("via") == "agent":
        start_record["via"] = "agent"
    if turn_request_id(payload.get("requestId")) is not None:
        start_record["requestId"] = payload["requestId"]
    append_ledger(home, start_record)
    claude = clean_str(payload.get("claudePath"), 512) or claude_for_run(home)
    exit_code = None
    error_message = None
    if not claude:
        error_message = "claude-not-found"
        try:
            with os.fdopen(open_private(os.path.join(runs, turn_id + ".err"), False), "w", encoding="utf-8") as handle:
                handle.write("claude not found (tried claudePath, ~/.local/bin/claude, PATH, ~/.claude/local/claude, "
                             + ", ".join(SYSTEM_BIN_DIRS) + ")")
        except OSError:
            pass
    else:
        argv = [claude, "-p"]
        argv += ["--resume", sid] if payload.get("resume") else ["--session-id", sid]
        # --include-partial-messages：stream-json 里多出 stream_event（逐字增量）；只在 -p --output-format stream-json 下生效
        argv += ["--output-format", "stream-json", "--verbose", "--include-partial-messages",
                 "--permission-mode", "bypassPermissions"]
        # start 校验过形状；这里再认一遍（只防 payload 文件被写坏）
        if MODEL_RE.fullmatch(payload.get("model") or "") is not None:
            argv += ["--model", payload["model"]]
        if payload.get("effort") in EFFORTS:
            argv += ["--effort", payload["effort"]]
        add_dirs = payload.get("addDirs")
        for extra in add_dirs if isinstance(add_dirs, list) else []:
            if isinstance(extra, str) and extra.startswith("/") and "\x00" not in extra:
                argv += ["--add-dir", extra]
        env = dict(os.environ)
        env["PATH"] = path_with_system_dirs(env.get("PATH", ""))
        if payload.get("claudeConfigDir"):
            env["CLAUDE_CONFIG_DIR"] = payload["claudeConfigDir"]
        try:
            with os.fdopen(open_private(os.path.join(runs, turn_id + ".ndjson"), True), "ab") as out:
                proc = subprocess.Popen(
                    argv, stdin=subprocess.PIPE, stdout=out, stderr=subprocess.STDOUT,
                    cwd=payload["dir"], env=env,
                )
                # pid 文件回合一结束就删，claude 秒退（如登录失效）时 start 可能来不及看见它而误报 start-failed；这个标记不删，start 认它
                os.close(open_private(os.path.join(runs, turn_id + ".started"), False))
                write_private_json(os.path.join(runs, turn_id + ".pid"), {
                    "pid": os.getpid(), "pgid": os.getpgid(0), "claudePid": proc.pid,
                    "turnId": turn_id, "by": payload["by"], "startedAt": int(started * 1000),
                })
                try:
                    # 提示词走 stdin（claude -p 没有位置参数时从 stdin 读），不进 ps
                    proc.communicate(input=payload["prompt"].encode("utf-8"))
                    exit_code = proc.returncode
                except BaseException:
                    proc.kill()
                    raise
        except OSError as error:
            error_message = str(error)[:200]
            if not os.path.exists(os.path.join(runs, turn_id + ".started")):
                try:
                    with os.fdopen(open_private(os.path.join(runs, turn_id + ".err"), False), "w", encoding="utf-8") as handle:
                        handle.write(error_message)
                except OSError:
                    pass
    try:
        os.unlink(os.path.join(runs, turn_id + ".pid"))
    except OSError:
        pass
    append_ledger(home, {
        "t": int(time.time() * 1000), "sessionId": sid, "turnId": turn_id, "kind": "turn",
        "by": payload["by"], "cwd": payload["dir"], "title": ref_tags_as_titles(payload["prompt"])[:80],
        "exit": exit_code, "error": error_message, "durationMs": int((time.time() - started) * 1000),
    })
    _ = lock_fd
    return 0 if exit_code == 0 else 1


def cmd_stop(args):
    sid = args.get("sessionId")
    turn_id = clean_str(args.get("turnId"), 40)
    if not is_uuid(sid):
        raise HelperError("invalid", "sessionId must be a UUID")
    if TURN_ID_RE.match(turn_id) is None:
        raise HelperError("invalid", "turnId is malformed")
    home = os.path.expanduser("~")
    # 只有开会话的人能停（不论这一轮是谁起的）
    require_owner(home, sid, args.get("identityId"), False)
    pid_path = os.path.join(shared_dir(home), "runs", sid, turn_id + ".pid")
    try:
        with open(pid_path, "r", encoding="utf-8") as handle:
            info = json.load(handle)
        pid = int(info.get("pid"))
        pgid = int(info.get("pgid"))
    except (OSError, ValueError, TypeError):
        return {"stopped": False, "reason": "not-running"}
    if not pid_alive(pid):
        try:
            os.unlink(pid_path)
        except OSError:
            pass
        return {"stopped": False, "reason": "not-running"}
    try:
        os.close(open_private(os.path.join(shared_dir(home), "runs", sid, turn_id + ".stopping"), False))
    except OSError:
        pass
    subs_problem = stop_subs_of(home, sid, args.get("identityId"))
    # pid 复用保险：确认那个进程真是我们的回合包装进程再动手
    try:
        out = subprocess.run(["ps", "-p", str(pid), "-o", "command="], capture_output=True, timeout=5)
        command = out.stdout.decode("utf-8", "replace")
    except (OSError, subprocess.SubprocessError):
        command = ""
    if "helper-" not in command or "--run" not in command:
        raise HelperError("refused", "pid does not belong to an Orbita turn wrapper; refusing to kill")
    try:
        os.killpg(pgid, signal.SIGTERM)  # 杀整个进程组：包装进程与 claude 一起停
    except (ProcessLookupError, PermissionError) as error:
        raise HelperError("refused", "could not kill: " + str(error)[:120])
    deadline = time.time() + 3
    while time.time() < deadline and pid_alive(pid):
        time.sleep(0.05)
    if pid_alive(pid):
        try:
            os.killpg(pgid, signal.SIGKILL)
        except OSError:
            pass
    mark_sub_stopped(home, sid, turn_id)
    try:
        os.unlink(pid_path)
    except OSError:
        pass
    append_ledger(home, {
        "t": int(time.time() * 1000), "sessionId": sid, "turnId": turn_id, "kind": "stop",
        "by": sanitize_author({"id": args.get("identityId")}, read_people(home)), "cwd": "", "title": "",
    })
    # 这一轮照样停（那是人要的）；子会话名单读不出、一条都没停，在回执里说出来，不当成没有子会话
    if subs_problem is not None:
        return {"stopped": True, "reason": "subs-unreadable", "detail": subs_problem}
    return {"stopped": True}


def find_session_file(home, sid, registered_dirs):
    # 可能有多份（桌面应用分叉会复制历史）：优先回 cwd 落在已登记工作区里的那份
    agent = agent_session_file(home, sid, registered_dirs)
    if agent is not None:
        return agent
    projects = os.path.join(home, ".claude", "projects")
    fallback = None
    try:
        projects_list = sorted(os.listdir(projects))
    except OSError:
        return None, None
    for project in projects_list:
        path = os.path.join(projects, project, sid + ".jsonl")
        if not os.path.isfile(path):
            continue
        try:
            head_objs, _tail = read_windows(path, os.path.getsize(path))
        except OSError:
            continue
        cwd = pick_cwd(head_objs)
        if cwd is None:
            continue
        if workspace_of(cwd, registered_dirs) is not None:
            return path, cwd
        if fallback is None:
            fallback = (path, cwd)
    if fallback is not None:
        return fallback
    return None, None


def ledger_turns(home, sid):
    # 尾部窗口与 ledger_owner_ids 同一个：老回合可能出窗，宁缺毋错
    path = os.path.join(shared_dir(home), "ledger.jsonl")
    people = read_names(home)
    turns = []
    try:
        size = os.path.getsize(path)
        with open(path, "rb") as handle:
            if size > LEDGER_TAIL_BYTES:
                handle.seek(size - LEDGER_TAIL_BYTES)
            data = handle.read().decode("utf-8", "replace")
    except OSError:
        return turns
    for line in data.splitlines():
        try:
            obj = json.loads(line)
        except ValueError:
            continue
        if not isinstance(obj, dict) or obj.get("kind") != "start" or obj.get("sessionId") != sid:
            continue
        author = sanitize_author(obj.get("by"), people)
        t = obj.get("t")
        if author is None or not isinstance(t, (int, float)):
            continue
        turns.append({
            "turnId": clean_str(obj.get("turnId"), 40),
            "t": int(t),
            "by": author,
            "title": clean_str(obj.get("title"), MAX_TITLE),
        })
    return turns[-MAX_TURNS_RETURNED:]


def cmd_transcript(args):
    # 会话文件必须属于某个已登记的共享工作区（按记录里的 cwd 归属，与 list 同一口径）。带 mirror 的走副本，不碰 ~/.claude
    if "mirror" in args:
        return cmd_mirror_transcript(args)
    sid = args.get("sessionId")
    if not is_uuid(sid):
        raise HelperError("invalid", "sessionId must be a UUID")
    offset = args.get("offset")
    if not isinstance(offset, int) or isinstance(offset, bool) or offset < 0:
        raise HelperError("invalid", "offset must be a non-negative integer")
    home = os.path.expanduser("~")
    registered = [entry["dir"] for entry in read_workspaces(home)]
    path, cwd = find_session_file(home, sid, registered)
    if path is None:
        # 刚发话的新会话还没写出会话文件（通常几百毫秒）：这一轮还活着、或账本里有它 60 秒内的 start，就回空记录 + 活回合，不闪「读不出来」
        turns = ledger_turns(home, sid)
        latest = turns[-1] if turns else None
        live = live_turn(home, sid)
        if offset == 0 and (live is not None or (latest is not None and time.time() * 1000 - latest["t"] < 60_000)):
            live_out = None
            if live is not None:
                started = live.get("startedAt")
                live_out = {
                    "turnId": clean_str(live.get("turnId"), 40),
                    "by": sanitize_author(live.get("by"), read_names(home)),
                    "startedAt": int(started) if isinstance(started, (int, float)) else 0,
                }
            return {"lines": [], "offset": 0, "size": 0, "live": live_out, "turns": turns}
        raise HelperError("not-found", "no transcript file for this session")
    if workspace_of(cwd, registered) is None:
        raise HelperError("forbidden", "session is not inside any registered workspace")
    size = os.path.getsize(path)
    if offset > size:
        offset = size  # 文件不会变小（只追加）；真变小了（被换了）从头重读由调用方决定
    lines = []
    new_offset = offset
    with open(path, "rb") as handle:
        handle.seek(offset)
        budget = MAX_TRANSCRIPT_READ
        pending = b""
        while budget > 0:
            chunk = handle.read(min(262144, budget))
            if not chunk:
                break
            pending += chunk
            budget -= len(chunk)
            while True:
                nl = pending.find(b"\n")
                if nl < 0:
                    break
                line = pending[:nl]
                pending = pending[nl + 1:]
                new_offset += nl + 1
                if line.strip():
                    lines.append(line.decode("utf-8", "replace"))
        # 一整批里一行都没读完：这一行本身就比一批大（带图的行常有几 MB），读到它的换行为止，不然偏移永远停在它前面。
        # 上限留在 ssh 输出上限（16 MiB）以内；超了跳过读到的这一段，同 follow_read_lines 对疯掉的单行
        while not lines and pending:
            nl = pending.find(b"\n")
            if nl >= 0:
                line = pending[:nl]
                new_offset += nl + 1
                if line.strip():
                    lines.append(line.decode("utf-8", "replace"))
                break
            if len(pending) > MAX_TRANSCRIPT_LINE:
                new_offset += len(pending)
                break
            chunk = handle.read(262144)
            if not chunk:
                break
            pending += chunk
        # pending 里是没换行的半行：留给下一次（offset 没走过它）
    live = live_turn(home, sid)
    live_out = None
    if live is not None:
        started = live.get("startedAt")
        live_out = {
            "turnId": clean_str(live.get("turnId"), 40),
            "by": sanitize_author(live.get("by"), read_names(home)),
            "startedAt": int(started) if isinstance(started, (int, float)) else 0,
        }
    return {
        "lines": lines,
        "offset": new_offset,
        "size": size,
        "live": live_out,
        "turns": ledger_turns(home, sid),
    }


TURN_ATTEMPT_STALE_MS = 60000
TURN_ATTEMPTS_RETURNED = 20
TURN_PAYLOAD_MAX = 1048576
REQUEST_ID_RE = re.compile(r"[0-9A-Za-z-]{8,64}")


def turn_request_id(value):
    # 发送带来的请求 id（交接按它认出这一笔起的是哪一轮）：形状不对当没带，这一轮照样起
    return value if isinstance(value, str) and REQUEST_ID_RE.fullmatch(value) is not None else None


def turn_payload_request_id(runs, turn_id):
    try:
        with open(os.path.join(runs, turn_id + ".json"), "rb") as handle:
            data = handle.read(TURN_PAYLOAD_MAX + 1)
        if len(data) > TURN_PAYLOAD_MAX:
            return None
        payload = json.loads(data.decode("utf-8"))
    except (OSError, ValueError):
        return None
    return turn_request_id(payload.get("requestId")) if isinstance(payload, dict) else None


def turn_start_error(runs, turn_id, fallback):
    try:
        with open(os.path.join(runs, turn_id + ".err"), "r", encoding="utf-8", errors="replace") as handle:
            text = handle.read(400).strip()
    except OSError:
        text = ""
    return clean_str(" ".join((text or fallback).split()), 300)


def turn_log_last_line(runs, turn_id):
    try:
        path = os.path.join(runs, turn_id + ".log")
        size = os.path.getsize(path)
        with open(path, "rb") as handle:
            handle.seek(max(0, size - 2048))
            lines = [line.strip() for line in handle.read().decode("utf-8", "replace").splitlines() if line.strip()]
    except OSError:
        return ""
    return clean_str(lines[-1], 200) if lines else ""


def turn_wrapper_alive(runs, turn_id):
    try:
        with open(os.path.join(runs, turn_id + ".pid"), "r", encoding="utf-8") as handle:
            pid = int(json.load(handle).get("pid"))
    except (OSError, ValueError, TypeError, AttributeError):
        return False
    return pid > 0 and pid_alive(pid)


def cmd_turn_starts(args):
    # 起了没起是事实：只看账本与 runs/，不要会话文件，也不按名册筛掉起的人。读不了 = unreadable，不当成「没有」。
    # 带 requestId：带着它的那一轮不论多早都回。windowAge = 比它年轻的都看过了（null = 全看过）：尾部窗口、轮数上限、attempts 上限都把它往下压
    sid = args.get("sessionId")
    if not is_uuid(sid):
        raise HelperError("invalid", "sessionId must be a UUID")
    asked = turn_request_id(args.get("requestId"))
    home = os.path.expanduser("~")
    now = int(time.time() * 1000)
    path = os.path.join(shared_dir(home), "ledger.jsonl")
    data = ""
    truncated = False
    try:
        size = os.path.getsize(path)
        with open(path, "rb") as handle:
            if size > LEDGER_TAIL_BYTES:
                handle.seek(size - LEDGER_TAIL_BYTES)
                truncated = True
            data = handle.read().decode("utf-8", "replace")
    except FileNotFoundError:
        data = ""
    except OSError as error:
        raise HelperError("unreadable", "ledger.jsonl: " + str(error)[:160])
    starts = []
    ended = {}
    first_t = None
    for line in data.splitlines():
        try:
            obj = json.loads(line)
        except ValueError:
            continue
        if not isinstance(obj, dict):
            continue
        t = obj.get("t")
        if first_t is None and isinstance(t, (int, float)) and not isinstance(t, bool):
            first_t = int(t)
        turn_id = obj.get("turnId")
        if obj.get("sessionId") != sid or not isinstance(turn_id, str) or TURN_ID_RE.match(turn_id) is None:
            continue
        if obj.get("kind") == "start":
            started_at = int(t) if isinstance(t, (int, float)) and not isinstance(t, bool) else None
            starts.append((turn_id, turn_request_id(obj.get("requestId")), started_at))
        elif obj.get("kind") == "turn":
            ended[turn_id] = obj.get("error")
    window_age = (now - first_t if first_t is not None else 0) if truncated else None

    def unseen_from(age):
        nonlocal window_age
        below = max(0, age - 1)
        window_age = below if window_age is None else min(window_age, below)

    listed = starts[-MAX_TURNS_RETURNED:]
    if len(starts) > MAX_TURNS_RETURNED:
        mine = [entry for entry in starts if asked is not None and entry[1] == asked]
        if mine and mine[-1] not in listed:
            listed = [mine[-1]] + listed
        elif asked is None:
            youngest_cut = starts[-MAX_TURNS_RETURNED - 1][2]
            unseen_from(now - youngest_cut if youngest_cut is not None else 0)
    runs = os.path.join(shared_dir(home), "runs", sid)
    turns = []
    for turn_id, request_id, _started_at in listed:
        entry = {"turnId": turn_id}
        if request_id is not None:
            entry["requestId"] = request_id
        error = ended.get(turn_id)
        # 包装进程记了 start、却没走到起 claude / 执行器那一步（.started 是起来之后才建的）
        if isinstance(error, str) and error and not os.path.exists(os.path.join(runs, turn_id + ".started")):
            entry["notStarted"] = turn_start_error(runs, turn_id, error)
        turns.append(entry)
    try:
        names = os.listdir(runs)
    except FileNotFoundError:
        names = []
    except OSError as error:
        raise HelperError("unreadable", "runs/" + sid[:8] + "...: " + str(error)[:160])
    started_ids = set(entry[0] for entry in starts)
    attempts = []
    for name in names:
        turn_id = name[:-5] if name.endswith(".json") else ""
        if TURN_ID_RE.match(turn_id) is None or turn_id in started_ids:
            continue
        try:
            age = max(0, now - int(os.path.getmtime(os.path.join(runs, name)) * 1000))
        except OSError:
            continue
        failed = None
        # 账本里没有它的 start 行（没写到、或那一行坏了），包装进程却已经起来了：是起了，不是没起来
        started = os.path.exists(os.path.join(runs, turn_id + ".started")) or turn_wrapper_alive(runs, turn_id)
        if started:
            pass
        elif os.path.exists(os.path.join(runs, turn_id + ".err")):
            failed = turn_start_error(runs, turn_id, "the turn failed to start")
        elif age > TURN_ATTEMPT_STALE_MS:
            last = turn_log_last_line(runs, turn_id)
            failed = "the turn runner never recorded a start" + (": " + last if last else "")
        attempts.append({"turnId": turn_id, "age": age, "failed": failed, "started": started})
    attempts.sort(key=lambda entry: entry["age"])
    if len(attempts) > TURN_ATTEMPTS_RETURNED:
        unseen_from(attempts[TURN_ATTEMPTS_RETURNED]["age"])
    attempts = attempts[:TURN_ATTEMPTS_RETURNED]
    for entry in attempts:
        request_id = turn_payload_request_id(runs, entry["turnId"])
        if request_id is not None:
            entry["requestId"] = request_id
    return {
        "now": now,
        "turns": turns,
        "windowAge": window_age,
        "windowAll": True,
        "attempts": attempts,
        "requestIds": True,
    }


def cmd_tail(args):
    sid = args.get("sessionId")
    turn_id = clean_str(args.get("turnId"), 40)
    if not is_uuid(sid):
        raise HelperError("invalid", "sessionId must be a UUID")
    if TURN_ID_RE.match(turn_id) is None:
        raise HelperError("invalid", "turnId is malformed")
    offset = args.get("offset")
    if not isinstance(offset, int) or isinstance(offset, bool) or offset < 0:
        raise HelperError("invalid", "offset must be a non-negative integer")
    home = os.path.expanduser("~")
    runs = os.path.join(shared_dir(home), "runs", sid)
    path = os.path.join(runs, turn_id + ".ndjson")
    # done = pid 文件没了，或里面的进程死了（被 SIGKILL 的包装进程来不及删 pid 文件）
    done = True
    try:
        with open(os.path.join(runs, turn_id + ".pid"), "r", encoding="utf-8") as handle:
            done = not pid_alive(int(json.load(handle).get("pid")))
    except (OSError, ValueError, TypeError, AttributeError):
        done = True
    # failed = 包装进程留下的「起不来」原话（.err）
    failed = turn_start_error(runs, turn_id, "") if os.path.exists(os.path.join(runs, turn_id + ".err")) else ""
    try:
        size = os.path.getsize(path)
    except OSError:
        if failed or not done:
            out = {"data": "", "offset": 0, "done": done, "size": 0}
            if failed:
                out["failed"] = failed
            return out
        raise HelperError("not-found", "no output for this turn")
    if offset > size:
        offset = size
    with open(path, "rb") as handle:
        handle.seek(offset)
        data = handle.read(MAX_TAIL_READ)
    out = {"data": data.decode("utf-8", "replace"), "offset": offset + len(data), "done": done, "size": size}
    if failed:
        out["failed"] = failed
    return out


# 输出（stdout 一行一个 JSON，每行立刻写出，不经缓冲）：
#   {"kind":"hello","offset","size","pid","live","turns"}  开跟（live = 此刻活着的回合或 null）
#   {"kind":"lines","from","offset","lines":[...]}          会话文件新的完整行（from = 这批起点偏移）
#   {"kind":"turn","state":"start","turn":{turnId,by,startedAt}}
#   {"kind":"turn","state":"end","turnId","result":{isError,text}|null}
#   {"kind":"ledger","turns":[...]}                          这条会话的账本回合变了
#   {"kind":"delta","turnId","messageId","index","channel":"text"|"thinking","text"}  逐字增量（片段）
#   {"kind":"hb","t"}                                        心跳（15 秒没别的输出时）
#   {"kind":"bye","reason":"idle"}                           空闲上限到了，正常退出（客户端重连）
#   {"kind":"error","code","message"}                        出错退出（not-found / forbidden / invalid …）
#
# 回合输出里的逐字事件是 stream_event，event 是 Anthropic 流式 API 的原始事件（message_start / content_block_start /
#   content_block_delta / content_block_stop / message_delta / message_stop）。子智能体的（parent_tool_use_id 非空）跳过。
#   解析是宽容的：不认识的事件、坏行一律跳过，绝不因形状不对中断跟随。
#
# 回合结束只认回合进程退出（live_turn 变成 None）：被 stop 过的会话再 --resume，一次运行会先吐一个
# num_turns=0 的空 result、再跑真正的提示词吐第二个 result，拿第一个 result 当结束是错的。
#
# 不留孤儿：ssh 没有 TTY 时远端进程收不到 SIGHUP，所以用 select 等 stdin 而不是睡：客户端断开时 stdin 读到 EOF 当场退出；
# 心跳保证最迟 15 秒内写一次，写不进去（EPIPE）也退出。

FOLLOW_LINES_BATCH = 524288
FOLLOW_MAX_LINE = 33554432
FOLLOW_NDJSON_READ = 1048576
FOLLOW_NEW_SESSION_WINDOW_MS = 60000


class FollowClosed(Exception):
    # 对端没了（stdin EOF / stdout 写不进去）：安静退出
    pass


def follow_emit(obj):
    data = (json.dumps(obj, ensure_ascii=False) + "\n").encode("utf-8")
    try:
        while data:
            written = os.write(1, data)
            data = data[written:]
    except OSError:
        raise FollowClosed()


def follow_wait(timeout, watch_stdin):
    if not watch_stdin:
        time.sleep(timeout)
        return
    try:
        ready, _w, _x = select.select([0], [], [], timeout)
    except (OSError, ValueError):
        time.sleep(timeout)
        return
    if ready:
        try:
            chunk = os.read(0, 65536)
        except OSError:
            chunk = b""
        if not chunk:
            raise FollowClosed()


def follow_num(args, key, default, low, high):
    value = args.get(key)
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return default
    return min(max(value, low), high)


def follow_live_out(live, home):
    if live is None:
        return None
    started = live.get("startedAt")
    return {
        "turnId": clean_str(live.get("turnId"), 40),
        "by": sanitize_author(live.get("by"), read_names(home)),
        "startedAt": int(started) if isinstance(started, (int, float)) else 0,
    }


def follow_read_lines(path, offset):
    # 单行超过批量就一直读到它的换行（上限 32MB，超了当坏行跳过——不然偏移永远卡在它前面）
    with open(path, "rb") as handle:
        handle.seek(offset)
        data = handle.read(FOLLOW_LINES_BATCH)
        cut = data.rfind(b"\n")
        while cut < 0 and data:
            more = handle.read(FOLLOW_LINES_BATCH)
            if not more:
                return [], offset  # 只有半行：等它写完
            data += more
            cut = data.find(b"\n")
            if cut < 0 and len(data) > FOLLOW_MAX_LINE:
                return [], offset + len(data)  # 疯掉的单行：跳过
    if cut < 0:
        return [], offset
    lines = []
    for raw in data[:cut].split(b"\n"):
        if raw.strip():
            lines.append(raw.decode("utf-8", "replace"))
    return lines, offset + cut + 1


def follow_ndjson_events(turn, raw_lines, out):
    # 同一块的连续片段并成一条：重放整轮时行数少很多
    for raw in raw_lines:
        try:
            obj = json.loads(raw.decode("utf-8", "replace"))
        except ValueError:
            continue
        if not isinstance(obj, dict):
            continue
        kind = obj.get("type")
        if kind == "result":
            text = obj.get("result")
            turn["result"] = {
                "isError": obj.get("is_error") is True,
                "text": text[:300] if isinstance(text, str) else "",
            }
            continue
        if kind != "stream_event" or obj.get("parent_tool_use_id") is not None:
            continue
        event = obj.get("event")
        if not isinstance(event, dict):
            continue
        etype = event.get("type")
        if etype == "message_start":
            message = event.get("message")
            mid = message.get("id") if isinstance(message, dict) else None
            turn["messages"] += 1
            turn["messageId"] = mid if isinstance(mid, str) and mid else turn["turnId"] + ":" + str(turn["messages"])
            continue
        channel = None
        text = None
        if etype == "content_block_start":
            block = event.get("content_block")
            if isinstance(block, dict) and block.get("type") in ("text", "thinking"):
                channel = block.get("type")
                text = block.get(channel)
        elif etype == "content_block_delta":
            delta = event.get("delta")
            if isinstance(delta, dict):
                if delta.get("type") == "text_delta":
                    channel, text = "text", delta.get("text")
                elif delta.get("type") == "thinking_delta":
                    channel, text = "thinking", delta.get("thinking")
        if channel is None or not isinstance(text, str) or not text:
            continue
        index = event.get("index")
        if isinstance(index, bool) or not isinstance(index, int):
            index = 0
        if turn["messageId"] is None:
            turn["messages"] += 1
            turn["messageId"] = turn["turnId"] + ":" + str(turn["messages"])
        last = out[-1] if out else None
        if last is not None and last["messageId"] == turn["messageId"] and last["index"] == index and last["channel"] == channel:
            last["text"] += text
        else:
            out.append({
                "kind": "delta", "turnId": turn["turnId"], "messageId": turn["messageId"],
                "index": index, "channel": channel, "text": text,
            })


def follow_drain_ndjson(turn, limit):
    out = []
    try:
        with open(turn["path"], "rb") as handle:
            handle.seek(turn["offset"])
            data = handle.read(limit)
    except OSError:
        return out
    cut = data.rfind(b"\n")
    if cut < 0:
        return out
    turn["offset"] += cut + 1
    follow_ndjson_events(turn, data[:cut].split(b"\n"), out)
    return out


def follow_ledger_sig(home):
    # 账本或名册变了都要重发回合署名（有人改名 = 他过去的回合换名字）
    sig = []
    for name in ("ledger.jsonl", "people.json"):
        try:
            st = os.stat(os.path.join(shared_dir(home), name))
            sig.append((st.st_size, st.st_mtime_ns))
        except OSError:
            sig.append(None)
    return tuple(sig)


def cmd_follow(args):
    sid = args.get("sessionId")
    if not is_uuid(sid):
        raise HelperError("invalid", "sessionId must be a UUID")
    offset = args.get("offset")
    if not isinstance(offset, int) or isinstance(offset, bool) or offset < 0:
        raise HelperError("invalid", "offset must be a non-negative integer")
    # 下面三个只给测试调小；生产用默认值
    poll = follow_num(args, "pollMs", 250, 20, 2000) / 1000.0
    heartbeat = follow_num(args, "heartbeatSec", 15, 0.1, 60)
    idle_limit = follow_num(args, "idleSec", 1800, 0.5, 86400)
    watch_stdin = args.get("watchStdin") is not False
    home = os.path.expanduser("~")
    runs = os.path.join(shared_dir(home), "runs", sid)

    def locate():
        registered = [entry["dir"] for entry in read_workspaces(home)]
        found, cwd = find_session_file(home, sid, registered)
        if found is not None and workspace_of(cwd, registered) is None:
            raise HelperError("forbidden", "session is not inside any registered workspace")
        return found

    def recent_start():
        turns = ledger_turns(home, sid)
        return bool(turns) and time.time() * 1000 - turns[-1]["t"] < FOLLOW_NEW_SESSION_WINDOW_MS

    path = locate()
    if path is None and not recent_start() and live_turn(home, sid) is None:
        raise HelperError("not-found", "no transcript file for this session")
    size = 0
    if path is not None:
        size = os.path.getsize(path)
        if offset > size:
            offset = size
    elif offset != 0:
        offset = 0
    ledger_sig = follow_ledger_sig(home)
    turns_now = ledger_turns(home, sid)
    follow_emit({
        "kind": "hello", "offset": offset, "size": size, "pid": os.getpid(),
        "live": follow_live_out(live_turn(home, sid), home), "turns": turns_now,
    })
    turn = None
    last_change = time.time()
    last_emit = time.time()
    last_locate = time.time()
    while True:
        now = time.time()
        emitted = False
        # 先看回合活没活：活着的判定早于读会话文件，回合结束前写下的行一定在本轮读到
        live = live_turn(home, sid)
        if path is None and now - last_locate >= 1:
            last_locate = now
            path = locate()
            if path is None and turn is None and live is None and not recent_start():
                raise HelperError("not-found", "no transcript file for this session")
        if path is not None:
            try:
                size = os.path.getsize(path)
            except OSError:
                raise HelperError("not-found", "transcript file disappeared")
            if offset > size:
                offset = size
            while size > offset:
                lines, new_offset = follow_read_lines(path, offset)
                if new_offset == offset:
                    break
                if lines:
                    follow_emit({"kind": "lines", "from": offset, "offset": new_offset, "lines": lines})
                    emitted = True
                offset = new_offset
                last_change = now
        sig = follow_ledger_sig(home)
        if sig != ledger_sig:
            ledger_sig = sig
            turns = ledger_turns(home, sid)
            if turns != turns_now:
                turns_now = turns
                follow_emit({"kind": "ledger", "turns": turns})
                emitted = True
                last_change = now
        live_id = clean_str(live.get("turnId"), 40) if live is not None else None
        if turn is not None and live_id != turn["turnId"]:
            for event in follow_drain_ndjson(turn, 1 << 30):
                follow_emit(event)
            follow_emit({"kind": "turn", "state": "end", "turnId": turn["turnId"], "result": turn["result"]})
            turn = None
            emitted = True
            last_change = now
        if turn is None and live is not None and TURN_ID_RE.match(live_id or "") is not None:
            turn = {
                "turnId": live_id, "path": os.path.join(runs, live_id + ".ndjson"), "offset": 0,
                "messageId": None, "messages": 0, "result": None,
            }
            follow_emit({"kind": "turn", "state": "start", "turn": follow_live_out(live, home)})
            emitted = True
            last_change = now
        if turn is not None:
            events = follow_drain_ndjson(turn, FOLLOW_NDJSON_READ)
            for event in events:
                follow_emit(event)
            if events:
                emitted = True
                last_change = now
        if emitted:
            last_emit = now
        elif now - last_emit >= heartbeat:
            follow_emit({"kind": "hb", "t": int(now * 1000)})
            last_emit = now
        if turn is None and now - last_change >= idle_limit:
            follow_emit({"kind": "bye", "reason": "idle"})
            return
        follow_wait(poll, watch_stdin)


def run_follow(args):
    # follow 不走一行 JSON 的协议：出错也是一个事件行；对端断了安静退出（不写 traceback）
    try:
        if "mirror" in args:
            cmd_mirror_follow(args)
        else:
            cmd_follow(args)
    except FollowClosed:
        pass
    except HelperError as error:
        try:
            follow_emit({"kind": "error", "code": error.code, "message": error.message[:300]})
        except FollowClosed:
            pass
    except Exception as error:  # 没想到的：留一句人话
        try:
            follow_emit({"kind": "error", "code": "internal", "message": (type(error).__name__ + ": " + str(error))[:300]})
        except FollowClosed:
            pass
    os._exit(0)


# 本机会话的只读副本（mirrors/）的写的一半；读者的规矩在客户端 src/shared/cloud-mirror.ts 的文件头：
#
#   mirrors/.trash/<linkId>-<随机>/          正在删的关联
#   mirrors/<linkId>/link.json               {linkId, cloudWorkspaceId, ownerId, client, createdAt, aliveAt, running}
#   mirrors/<linkId>/link.lock               写这个关联下的任何东西都持它（flock）；读者不拿锁
#   mirrors/<linkId>/sessions/<sid>.meta.json         提交点
#   mirrors/<linkId>/sessions/<sid>.g<generation>.jsonl   只追加；超出 meta.bytes 的部分视为未提交
#   mirrors/<linkId>/sessions/<sid>.part              换代上传的暂存
#
# 提交协议：记录先写进日志并 fsync，再原子替换 meta——替换那一刻即提交。meta 里同一次替换落下云端字节数 bytes 与主人本地的
# 续传游标 source：回执没回到客户端时，客户端带着旧的 expect 拿到 conflict 与新的 meta，从新的 source.bytes 往后算，不重复也不乱序。
# 提交前崩溃留在日志末尾的半截，下一次 append 先截到 meta.bytes；读者从不读过 bytes。
#
# 一个关联只有一个写者（主人的那台 Orbita），所以锁按关联一把（link.lock）：没有「删锁文件时另一个进程正拿着它」的竞态。
# 助手从不解析记录内容。删副本、删关联不要求名册里有这个人（删自己的东西不该被名册拦住），但关联必须是这个 id 的——
# 防手误，不是安全边界。

# 正常客户端一批至多约 12 MiB（见 mirror-transform.ts），碰不到这个上限
MIRROR_MAX_STDIN = 16 * 1024 * 1024
MIRROR_MAX_ITEMS = 500
MIRROR_MAX_RUNNING = 200
LINK_ID_RE = re.compile(r"^lk-[0-9a-f]{16}$")
CLOUD_WS_ID_RE = re.compile(r"^ws-[0-9a-f]{12}$")
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
LOWER_UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
MIRROR_FORMAT = {"name": "orbita.session-jsonl", "version": 1}
MIRROR_OPS = ("append", "stage", "commit", "meta")


def is_count(value):
    return isinstance(value, int) and not isinstance(value, bool) and value >= 0


def now_ms():
    return int(time.time() * 1000)


def mirrors_root(home):
    return os.path.join(shared_dir(home), "mirrors")


def require_link_id(args):
    link_id = args.get("linkId")
    if not isinstance(link_id, str) or LINK_ID_RE.match(link_id) is None:
        raise HelperError("invalid", "linkId must be lk- followed by 16 lowercase hex characters")
    return link_id


def require_person_id(args):
    identity_id = args.get("identityId")
    if not isinstance(identity_id, str) or PERSON_ID_RE.match(identity_id) is None:
        raise HelperError("invalid", "identityId must be 32 lowercase hex characters")
    return identity_id


def read_json_object(path):
    try:
        with open(path, "r", encoding="utf-8") as handle:
            value = json.load(handle)
    except (OSError, ValueError):
        return None
    return value if isinstance(value, dict) else None


def write_private_json(path, obj):
    # 原子替换（临时文件 0600 + fsync + os.replace）：读者要么看到旧的完整 JSON，要么看到新的；没换成就不留临时文件
    temp = path + ".tmp-" + str(os.getpid())
    try:
        with os.fdopen(os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w", encoding="utf-8") as handle:
            json.dump(obj, handle, ensure_ascii=False)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temp, path)
    finally:
        if os.path.lexists(temp):
            os.unlink(temp)


def write_all(fd, data):
    view = memoryview(data)
    while len(view) > 0:
        written = os.write(fd, view)
        view = view[written:]


def sweep_mirror_trash(home):
    # 上一次删到一半（进程被杀）留在 .trash 里的：任何 mirror 命令开头顺手清掉
    trash = os.path.join(mirrors_root(home), ".trash")
    try:
        names = os.listdir(trash)
    except OSError:
        return
    for name in names:
        shutil.rmtree(os.path.join(trash, name), ignore_errors=True)


class LinkLock:
    # 关联级的写锁：with LinkLock(dir): ...；目录在拿锁前被改名进 .trash（unlink）时 open 失败 = 关联不在
    def __init__(self, directory):
        self.path = os.path.join(directory, "link.lock")
        self.fd = None

    def __enter__(self):
        try:
            self.fd = os.open(self.path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
        except OSError:
            raise HelperError("not-found", "no such link")
        fcntl.flock(self.fd, fcntl.LOCK_EX)
        return self

    def __exit__(self, *_exc):
        os.close(self.fd)
        return False


def cloud_workspace_ids(home):
    return {entry["id"] for entry in read_workspaces(home)}


def link_dir(home, link_id):
    return os.path.join(mirrors_root(home), link_id)


def mirror_shown(directory, path):
    return "mirrors/" + os.path.basename(directory) + "/" + os.path.relpath(path, directory)


def read_link_strict(directory, link_id, code="unreadable-file"):
    # 不在 = None（lstat 说没有；悬空软链算在却读不出）；在却读不出、不是一个对象：失败。mirror-state 回 not-found 客户端就会 mirror-link 重建，盖掉原件。
    # 要据此删副本、收评论的命令用 code="unreadable"：主人那一行据它说「那边的副本坏了、原样留着」
    value = read_json_strict(os.path.join(directory, "link.json"), "mirrors/" + link_id + "/link.json", code)
    if value is None:
        return None
    if not isinstance(value, dict):
        raise HelperError(code, unreadable_file("mirrors/" + link_id + "/link.json").message)
    return value


def link_dir_present(directory, link_id):
    # 不在（或不是文件夹）= False；stat 出的别的错不当成不在：据此要连评论一起删
    try:
        st = os.stat(directory)
    except (FileNotFoundError, NotADirectoryError):
        return False
    except OSError:
        raise HelperError("unreadable", "~/.orbita-shared/mirrors/" + link_id + " could not be read; it was left as it is")
    return stat.S_ISDIR(st.st_mode)


def owned_link(home, link_id, owner_id):
    directory = link_dir(home, link_id)
    link = read_link_strict(directory, link_id, "unreadable")
    if link is None:
        raise HelperError("not-found", "no such link")
    if link.get("ownerId") != owner_id:
        raise HelperError("refused", "this link belongs to someone else")
    return directory, link


def session_path(directory, sid, suffix):
    return os.path.join(directory, "sessions", sid + suffix)


def read_session_meta(directory, sid):
    meta = read_json_object(session_path(directory, sid, ".meta.json"))
    if meta is None or meta.get("sessionId") != sid:
        return None
    if not is_count(meta.get("generation")) or meta["generation"] < 1 or not is_count(meta.get("bytes")):
        return None
    return meta


def remove_session_files(directory, sid, keep=None):
    sessions = os.path.join(directory, "sessions")
    try:
        names = os.listdir(sessions)
    except OSError:
        return
    for name in names:
        if name.startswith(sid + ".") and name != keep and name != sid + ".meta.json":
            try:
                os.unlink(os.path.join(sessions, name))
            except OSError:
                pass


def new_generation(meta):
    # 新建的副本从互联电脑钟的毫秒数起：删了又传的同一条会话不会复用旧的代号
    if meta is not None:
        return meta["generation"] + 1
    return max(1, now_ms())


def with_marks(meta, item):
    # 归档与聊天标记：只有是才写，缺席 = 没归档 / 智能体会话。日志不动，只改 meta
    updated = dict(meta)
    updated.pop("archived", None)
    updated.pop("kind", None)
    updated.pop("referred", None)
    if item["archived"]:
        updated["archived"] = True
    if item["chat"]:
        updated["kind"] = "chat"
    if item["referred"]:
        updated["referred"] = True
    return updated


def mirror_meta(item, generation, nbytes, changed_at, now):
    source = item["source"]
    return with_marks({
        "sessionId": item["sessionId"],
        "format": MIRROR_FORMAT,
        "title": item["title"],
        "createdAt": item["createdAt"],
        "generation": generation,
        "bytes": nbytes,
        "source": {"bytes": source["bytes"], "anchor": source["anchor"]},
        "changedAt": changed_at,
        "syncedAt": now,
    }, item)


def parse_mirror_item(raw):
    if not isinstance(raw, dict):
        raise HelperError("invalid", "item must be an object")
    sid = raw.get("sessionId")
    op = raw.get("op")
    expect = raw.get("expect")
    length = raw.get("length")
    digest = raw.get("sha256")
    if not isinstance(sid, str) or LOWER_UUID_RE.match(sid) is None:
        raise HelperError("invalid", "sessionId must be a lowercase UUID")
    if op not in MIRROR_OPS:
        raise HelperError("invalid", "op must be one of append / stage / commit / meta")
    if not isinstance(expect, dict) or not is_count(expect.get("generation")):
        raise HelperError("invalid", "expect.generation must be a non-negative integer")
    if op in ("append", "meta") and not is_count(expect.get("bytes")):
        raise HelperError("invalid", "expect.bytes must be a non-negative integer")
    if op in ("stage", "commit") and not is_count(expect.get("partBytes")):
        raise HelperError("invalid", "expect.partBytes must be a non-negative integer")
    if not is_count(length) or not isinstance(digest, str) or SHA256_RE.match(digest) is None:
        raise HelperError("invalid", "length / sha256 malformed")
    if op in ("commit", "meta") and length != 0:
        raise HelperError("invalid", op + " carries no data")
    item = {"sessionId": sid, "op": op, "expect": expect, "length": length, "sha256": digest}
    if op != "stage":
        title = raw.get("title")
        created = raw.get("createdAt")
        item["title"] = title[:MAX_TITLE] if isinstance(title, str) else ""
        item["createdAt"] = created if is_count(created) else 0
        item["archived"] = raw.get("archived") is True
        item["chat"] = raw.get("kind") == "chat"
        item["referred"] = raw.get("referred") is True
    if op in ("append", "commit"):
        source = raw.get("source")
        if not isinstance(source, dict) or not is_count(source.get("bytes")) or not isinstance(source.get("anchor"), str) or SHA256_RE.match(source["anchor"]) is None:
            raise HelperError("invalid", "source must be {bytes, anchor}")
        item["source"] = source
    return item


def mirror_apply(directory, item, data, now):
    # 一条的落盘（调用方持着 link.lock）。expect 对不上 = conflict，回现在的 meta，客户端据此重算
    sid = item["sessionId"]
    op = item["op"]
    expect = item["expect"]
    meta = read_session_meta(directory, sid)
    generation = meta["generation"] if meta is not None else 0
    committed = meta["bytes"] if meta is not None else 0
    part = session_path(directory, sid, ".part")
    try:
        part_size = os.path.getsize(part)
    except OSError:
        part_size = 0

    def conflict():
        return {"sessionId": sid, "ok": False, "code": "conflict", "meta": meta, "partBytes": part_size}

    if expect["generation"] != generation:
        return conflict()
    if op in ("append", "meta") and expect["bytes"] != committed:
        return conflict()
    meta_path = session_path(directory, sid, ".meta.json")
    if op == "append":
        if meta is None:
            target_generation = new_generation(None)
            remove_session_files(directory, sid)
        else:
            target_generation = generation
        log = session_path(directory, sid, ".g" + str(target_generation) + ".jsonl")
        fd = open_record(log, os.O_WRONLY, mirror_shown(directory, log), "unreadable")
        try:
            os.ftruncate(fd, committed)  # 上次提交前崩溃留下的尾巴先截掉
            os.lseek(fd, committed, os.SEEK_SET)
            write_all(fd, data)
            os.fsync(fd)
        finally:
            os.close(fd)
        changed = now if data or meta is None else meta.get("changedAt", now)
        updated = mirror_meta(item, target_generation, committed + len(data), changed, now)
        write_private_json(meta_path, updated)  # 提交点
        return {"sessionId": sid, "ok": True, "meta": updated}
    if op == "meta":
        if meta is None:
            return conflict()
        updated = with_marks(meta, item)
        updated["title"] = item["title"]
        updated["syncedAt"] = now
        write_private_json(meta_path, updated)
        return {"sessionId": sid, "ok": True, "meta": updated}
    if op == "stage":
        offset = expect["partBytes"]
        if offset > part_size:
            return conflict()
        fd = open_record(part, os.O_WRONLY, mirror_shown(directory, part), "unreadable")
        try:
            os.ftruncate(fd, offset)
            os.lseek(fd, offset, os.SEEK_SET)
            write_all(fd, data)
            os.fsync(fd)
        finally:
            os.close(fd)
        return {"sessionId": sid, "ok": True, "meta": meta, "partBytes": offset + len(data)}
    # commit：暂存整份改名成新的一代，再换 meta（提交点），最后删旧的一代
    if part_size != expect["partBytes"] or not os.path.isfile(part):
        return conflict()
    target_generation = new_generation(meta)
    name = sid + ".g" + str(target_generation) + ".jsonl"
    os.replace(part, os.path.join(directory, "sessions", name))
    updated = mirror_meta(item, target_generation, part_size, now, now)
    write_private_json(meta_path, updated)
    remove_session_files(directory, sid, keep=name)
    return {"sessionId": sid, "ok": True, "meta": updated, "partBytes": 0}


def cmd_mirror_link(args):
    home = os.path.expanduser("~")
    link_id = require_link_id(args)
    ws_id = args.get("cloudWorkspaceId")
    if not isinstance(ws_id, str) or CLOUD_WS_ID_RE.match(ws_id) is None:
        raise HelperError("invalid", "cloudWorkspaceId must be ws- followed by 12 lowercase hex characters")
    owner = require_identity(home, args)["id"]
    raw_client = args.get("client")
    client = {
        "name": clean_str(raw_client.get("name"), 40) if isinstance(raw_client, dict) else "",
        "version": clean_str(raw_client.get("version"), 40) if isinstance(raw_client, dict) else "",
    }
    target = next((entry for entry in read_workspaces(home) if entry["id"] == ws_id), None)
    if target is None:
        raise HelperError("unknown-workspace", "no workspace with id " + ws_id)
    sweep_mirror_trash(home)
    directory = link_dir(home, link_id)
    ensure_dir0700(os.path.join(directory, "sessions"))
    with LinkLock(directory):
        existing = read_link_strict(directory, link_id)
        if existing is not None:
            if existing.get("ownerId") != owner or existing.get("cloudWorkspaceId") != ws_id:
                raise HelperError("conflict", "link id already used for another owner or workspace")
            return {"link": existing, "created": False, "workspaceName": target["name"]}
        now = now_ms()
        link = {
            "linkId": link_id, "cloudWorkspaceId": ws_id, "ownerId": owner, "client": client,
            "createdAt": now, "aliveAt": now, "running": [],
        }
        write_private_json(os.path.join(directory, "link.json"), link)
    return {"link": link, "created": True, "workspaceName": target["name"]}


def cmd_mirror_state(args):
    home = os.path.expanduser("~")
    link_id = require_link_id(args)
    sweep_mirror_trash(home)
    directory = link_dir(home, link_id)
    link = read_link_strict(directory, link_id)
    if link is None:
        raise HelperError("not-found", "no such link")
    sessions = []
    files = {}
    # 列不出不回「一条副本都没有」：客户端据它决定传什么、删什么
    sessions_dir = os.path.join(directory, "sessions")
    names = sorted(names_in(sessions_dir, mirror_shown(directory, sessions_dir), "unreadable"))
    for name in names:
        if not name.endswith(".meta.json"):
            continue
        sid = name[: -len(".meta.json")]
        if LOWER_UUID_RE.match(sid) is None:
            continue
        meta = read_session_meta(directory, sid)
        if meta is not None:
            sessions.append(meta)
            index = writer_files_index(directory, sid)
            if index is not None:
                files[sid] = index
    return {
        "link": link,
        "targetMissing": link.get("cloudWorkspaceId") not in cloud_workspace_ids(home),
        "sessions": sessions,
        "files": files,
        "now": now_ms(),
    }


def cmd_mirror_push(args, data):
    # 先整批校验，有一处不对整批拒、什么都不写；再持 link.lock 逐条落盘。items 为空 = 心跳
    home = os.path.expanduser("~")
    link_id = require_link_id(args)
    owner = require_identity(home, args)["id"]
    raw_items = args.get("items")
    if not isinstance(raw_items, list) or len(raw_items) > MIRROR_MAX_ITEMS:
        raise HelperError("invalid", "items must be a list of at most " + str(MIRROR_MAX_ITEMS))
    items = [parse_mirror_item(raw) for raw in raw_items]
    if sum(item["length"] for item in items) != len(data):
        raise HelperError("bad-digest", "stdin length does not match the items")
    slices = []
    offset = 0
    for item in items:
        chunk = data[offset:offset + item["length"]]
        offset += item["length"]
        if hashlib.sha256(chunk).hexdigest() != item["sha256"]:
            raise HelperError("bad-digest", "sha256 mismatch for " + item["sessionId"])
        slices.append(chunk)
    raw_running = args.get("running")
    running = [sid for sid in (raw_running if isinstance(raw_running, list) else []) if isinstance(sid, str) and LOWER_UUID_RE.match(sid) is not None]
    sweep_mirror_trash(home)
    directory, link = owned_link(home, link_id, owner)
    if link.get("cloudWorkspaceId") not in cloud_workspace_ids(home):
        raise HelperError("target-missing", "the workspace this link points at is no longer registered")
    results = []
    with LinkLock(directory):
        # 锁里再确认关联还在：拿锁之前它可能刚被 mirror-unlink 改名进 .trash
        link = read_link_strict(directory, link_id, "unreadable")
        if link is None:
            raise HelperError("not-found", "no such link")
        now = now_ms()
        for item, chunk in zip(items, slices):
            results.append(mirror_apply(directory, item, chunk, now))
        link["aliveAt"] = now
        link["running"] = running[:MIRROR_MAX_RUNNING]
        write_private_json(os.path.join(directory, "link.json"), link)
    return {"results": results, "now": now}


def require_session_ids(args):
    sids = args.get("sessionIds")
    if not isinstance(sids, list) or len(sids) > MIRROR_MAX_ITEMS or any(not isinstance(s, str) or LOWER_UUID_RE.match(s) is None for s in sids):
        raise HelperError("invalid", "sessionIds must be a list of lowercase UUIDs")
    return sids


def cmd_mirror_remove(args):
    # 两把锁恒为 notes.lock → link.lock。评论先挪开 / 删掉，再删 meta（对读者立刻消失）、日志与暂存：
    # 中途被杀重来，meta 还在，该挪开的照样认得出来。不在算成功
    home = os.path.expanduser("~")
    link_id = require_link_id(args)
    owner = require_person_id(args)
    sids = require_session_ids(args)
    known = require_known(args)
    sweep_mirror_trash(home)
    directory = link_dir(home, link_id)
    link = read_link_strict(directory, link_id, "unreadable")
    if link is None:
        return {"removed": [], "linkMissing": True}
    if link.get("ownerId") != owner:
        raise HelperError("refused", "this link belongs to someone else")
    with NotesLock(home):
        with LinkLock(directory):
            if read_link_strict(directory, link_id, "unreadable") is None:
                return {"removed": [], "linkMissing": True}
            # sessions/ 看不清就认不出哪几条是被引用的（该挪开的评论会被当成该删的）：先拒
            sessions_dir = os.path.join(directory, "sessions")
            names_in(sessions_dir, mirror_shown(directory, sessions_dir), "unreadable")
            park = referred_sids(directory, sids)
            check_known(home, link_id, set(sids), park, known)
            parked = drop_link_comments(home, link_id, set(sids), park, owner)
            stuck = []
            for sid in sids:
                # 删过的记号先落下、再删：主人之后再往这条上写评论也拒（不然没人收得回）；再传上来时 remove_session_files 顺手清掉。
                # 记号写不下就什么都不删，回执说的「还没删」与盘上一致，下一次照样再来
                gone = session_path(directory, sid, ".gone")
                marked = False
                if absent(gone):
                    try:
                        os.close(os.open(gone, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600))
                        marked = True
                    except OSError as error:
                        stuck.append(("write", gone, error))
                        continue
                meta = session_path(directory, sid, ".meta.json")
                try:
                    os.unlink(meta)
                except OSError as error:
                    # meta 删不掉（或那里看不清）：这条副本读者照样看得见，日志与产出也留着（不留一份只剩 meta 的残缺副本），记号也撤掉
                    if not absent(meta):
                        stuck.append(("delete", meta, error))
                        if marked:
                            try:
                                os.unlink(gone)
                            except OSError:
                                pass  # meta 还在时谁都不看这个记号（同 comment-post）
                        continue
                remove_session_files(directory, sid, sid + ".gone")
                shutil.rmtree(files_dir(directory, sid), ignore_errors=True)
            if stuck:
                verb, path, error = stuck[0]
                more = "" if len(stuck) == 1 else " (and " + str(len(stuck) - 1) + " more)"
                raise HelperError("failed", "could not " + verb + " ~/.orbita-shared/" + mirror_shown(directory, path) + more + ": " + (error.strerror or error.__class__.__name__) + "; the copy is not removed yet")
    return {"removed": sids, "linkMissing": False, "parked": parked}


def cmd_mirror_unlink(args):
    # 评论先挪开 / 删掉，再持 link.lock 把目录整个改名进 .trash（读者立刻看不到），最后递归删
    home = os.path.expanduser("~")
    link_id = require_link_id(args)
    owner = require_person_id(args)
    known = require_known(args)
    sweep_mirror_trash(home)
    directory = link_dir(home, link_id)
    if not link_dir_present(directory, link_id):
        with NotesLock(home):
            check_known(home, link_id, None, frozenset(), known)
            parked = drop_link_comments(home, link_id, None, frozenset(), owner)
        return {"deleted": True, "existed": False, "parked": parked}
    link = read_link_strict(directory, link_id, "unreadable")
    if link is not None and link.get("ownerId") != owner:
        raise HelperError("refused", "this link belongs to someone else")
    trash = os.path.join(mirrors_root(home), ".trash")
    ensure_dir0700(trash)
    doomed = os.path.join(trash, link_id + "-" + uuid.uuid4().hex[:8])
    parked = []
    with NotesLock(home):
        with LinkLock(directory):
            link = read_link_strict(directory, link_id, "unreadable")
            if link is not None and link.get("ownerId") != owner:
                raise HelperError("refused", "this link belongs to someone else")
            if link is not None:
                park = referred_sids(directory, all_session_ids(directory))
                check_known(home, link_id, None, park, known)
                parked = drop_link_comments(home, link_id, None, park, owner)
            os.replace(directory, doomed)
    shutil.rmtree(doomed, ignore_errors=True)
    return {"deleted": True, "existed": True, "parked": parked}


# 产出文件（同 src/shared/cloud-mirror.ts 的 files/）：mirrors/<linkId>/files/<sid>/index.json 列着这条副本的产出，内容按 sha256 命名。
# 上传分块走 stdin 的 base64 文本（数据体只认 utf-8 文本）；整份到齐、sha256 对上才改名成正式的那一份。index 最后换，换的那一刻即提交：
# index 里带 sha256 的项，它的那一份必须已经在盘上。没被新 index 用到的内容与所有 .part 一并删掉。
MIRROR_FILE_MAX = 20 * 1024 * 1024
MIRROR_FILE_CHUNK = 4 * 1024 * 1024
MIRROR_FILES_MAX = 200
MIRROR_FILES_INDEX_MAX = 262144
FILE_ID_RE = re.compile(r"^[0-9a-f]{16}$")
OUTPUT_KINDS = ("slides", "pptx", "doc", "word", "web", "pdf", "image", "audio", "video", "file")


def files_dir(directory, sid):
    return os.path.join(directory, "files", sid)


def clean_file_name(value):
    if not isinstance(value, str):
        return None
    name = "".join(ch for ch in value if ch not in "/\\" and ord(ch) >= 32 and ord(ch) != 127).strip()
    if name in ("", ".", ".."):
        return None
    return name[:255]


def parse_file_entry(raw):
    if not isinstance(raw, dict):
        return None
    fid = raw.get("id")
    name = clean_file_name(raw.get("name"))
    kind = raw.get("kind")
    size = raw.get("size")
    mtime = raw.get("mtime")
    digest = raw.get("sha256")
    by = raw.get("by")
    if not isinstance(fid, str) or FILE_ID_RE.match(fid) is None or name is None:
        return None
    if kind not in OUTPUT_KINDS or not is_count(size) or not is_count(mtime):
        return None
    if digest is not None and (not isinstance(digest, str) or SHA256_RE.match(digest) is None or size > MIRROR_FILE_MAX):
        return None
    if by is not None and not isinstance(by, str):
        return None
    return {"id": fid, "name": name, "kind": kind, "size": size, "mtime": mtime, "sha256": digest, "by": None if by is None else by[:300]}


def parse_file_entries(raw_list):
    entries = []
    seen = set()
    for raw in raw_list[:MIRROR_FILES_MAX] if isinstance(raw_list, list) else []:
        entry = parse_file_entry(raw)
        if entry is None or entry["id"] in seen:
            continue
        seen.add(entry["id"])
        entries.append(entry)
    return entries


def writer_files_index(directory, sid):
    raw = read_json_object(os.path.join(files_dir(directory, sid), "index.json"))
    if raw is None or raw.get("v") != 1:
        return None
    return parse_file_entries(raw.get("files"))


def require_file_session(args):
    sid = args.get("sessionId")
    if not isinstance(sid, str) or LOWER_UUID_RE.match(sid) is None:
        raise HelperError("invalid", "sessionId must be a lowercase UUID")
    return sid


def locked_copy(home, args):
    link_id = require_link_id(args)
    owner = require_identity(home, args)["id"]
    sid = require_file_session(args)
    sweep_mirror_trash(home)
    directory, _link = owned_link(home, link_id, owner)
    return directory, sid, link_id


def cmd_mirror_file_put(args, data):
    home = os.path.expanduser("~")
    digest = args.get("sha256")
    size = args.get("size")
    offset = args.get("offset")
    chunk_digest = args.get("chunkSha256")
    if not isinstance(digest, str) or SHA256_RE.match(digest) is None:
        raise HelperError("invalid", "sha256 must be 64 lowercase hex characters")
    if not is_count(size) or size > MIRROR_FILE_MAX:
        raise HelperError("invalid", "size must be at most " + str(MIRROR_FILE_MAX))
    if not is_count(offset) or not isinstance(chunk_digest, str) or SHA256_RE.match(chunk_digest) is None:
        raise HelperError("invalid", "offset / chunkSha256 malformed")
    try:
        chunk = base64.b64decode(data, validate=True)
    except (binascii.Error, ValueError):
        raise HelperError("invalid", "body must be base64")
    if len(chunk) > MIRROR_FILE_CHUNK or offset + len(chunk) > size:
        raise HelperError("invalid", "chunk out of range")
    if hashlib.sha256(chunk).hexdigest() != chunk_digest:
        raise HelperError("bad-digest", "chunk sha256 mismatch")
    directory, sid, link_id = locked_copy(home, args)
    with LinkLock(directory):
        if read_link_strict(directory, link_id, "unreadable") is None:
            raise HelperError("not-found", "no such link")
        if read_session_meta(directory, sid) is None:
            raise HelperError("no-copy", "upload the session copy before its files")
        fdir = files_dir(directory, sid)
        ensure_dir0700(fdir)
        blob = os.path.join(fdir, digest)
        if os.path.isfile(blob) and not os.path.islink(blob) and os.path.getsize(blob) == size:
            return {"done": True, "partBytes": size}
        part = blob + ".part"
        try:
            part_size = os.path.getsize(part)
        except OSError:
            part_size = 0
        if offset != 0 and offset != part_size:
            return {"done": False, "partBytes": part_size}
        fd = os.open(part, os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW, 0o600)
        try:
            os.ftruncate(fd, offset)
            os.lseek(fd, offset, os.SEEK_SET)
            write_all(fd, chunk)
            os.fsync(fd)
        finally:
            os.close(fd)
        written = offset + len(chunk)
        if written < size:
            return {"done": False, "partBytes": written}
        hasher = hashlib.sha256()
        with open(part, "rb") as handle:
            for block in iter(lambda: handle.read(1048576), b""):
                hasher.update(block)
        if hasher.hexdigest() != digest:
            os.unlink(part)
            raise HelperError("bad-digest", "file sha256 mismatch")
        os.replace(part, blob)
        return {"done": True, "partBytes": size}


def cmd_mirror_files_set(args):
    home = os.path.expanduser("~")
    raw_files = args.get("files")
    if not isinstance(raw_files, list) or len(raw_files) > MIRROR_FILES_MAX:
        raise HelperError("invalid", "files must be a list of at most " + str(MIRROR_FILES_MAX))
    entries = [parse_file_entry(raw) for raw in raw_files]
    if any(entry is None for entry in entries) or len({entry["id"] for entry in entries}) != len(entries):
        raise HelperError("invalid", "malformed or duplicate file entry")
    directory, sid, link_id = locked_copy(home, args)
    with LinkLock(directory):
        if read_link_strict(directory, link_id, "unreadable") is None:
            raise HelperError("not-found", "no such link")
        if read_session_meta(directory, sid) is None:
            raise HelperError("no-copy", "upload the session copy before its files")
        fdir = files_dir(directory, sid)
        if not entries:
            shutil.rmtree(fdir, ignore_errors=True)
            return {"files": []}
        ensure_dir0700(fdir)
        for entry in entries:
            if entry["sha256"] is None:
                continue
            blob = os.path.join(fdir, entry["sha256"])
            if not os.path.isfile(blob) or os.path.islink(blob) or os.path.getsize(blob) != entry["size"]:
                raise HelperError("missing-blob", "file " + entry["id"] + " was not uploaded")
        write_private_json(os.path.join(fdir, "index.json"), {"v": 1, "files": entries})
        keep = {entry["sha256"] for entry in entries if entry["sha256"] is not None}
        for name in os.listdir(fdir):
            if name == "index.json" or name in keep:
                continue
            try:
                os.unlink(os.path.join(fdir, name))
            except OSError:
                pass
    return {"files": entries}


# 读者的规矩（同 src/shared/cloud-mirror.ts）：只信 meta；读那一代日志的前 meta.bytes 字节；日志打不开（ENOENT）= 换了代，
# 回去重读 meta，至多 5 次。读者不拿锁、从不写这棵树。
#
# mirrors/ 能登录这台互联电脑的人谁都能写（没有 ACL），所以这里读到的一切都当不可信：
# - 路径只由校验过的 linkId / 小写 UUID / 整数代号拼出来，不用文件里的任何字符串拼路径；
# - 目录用 lstat 确认是真目录（不是软链），文件用 O_NOFOLLOW | O_NONBLOCK 打开、fstat 确认是普通文件——
#   软链出不了 mirrors/，FIFO / 设备文件不会把助手卡死；
# - link.json / meta 有大小上限，字段逐个校验，不对就当这条不在（列表里不出现；打开时回 unreadable）；
# - 一次 list 扫的关联数、每个共享工作区扫的 meta 数有上限；一条副本的总字节数有上限（超了不读，回 too-large）；
# - 助手从不解析日志内容，只按 meta.bytes 截、按换行切；内容由客户端当不可信数据校验。
# list 只读 link.json 与 meta，从不打开日志。

MIRROR_MAX_JSON = 65536
MIRROR_MAX_LINKS_SCANNED = 1000
MIRROR_MAX_METAS_SCANNED = 5000
MIRROR_MAX_COPY_BYTES = 256 * 1024 * 1024
MIRROR_READ_BATCH = 2 * 1024 * 1024
MIRROR_FOLLOW_BATCH = 524288
# 一行最长 8 MiB（上传侧超了换占位行）；读者多留一点余量，再长的当坏行跳过
MIRROR_MAX_LINE = 9 * 1024 * 1024
MIRROR_READ_TRIES = 5


def real_dir(path):
    try:
        return stat.S_ISDIR(os.lstat(path).st_mode)
    except OSError:
        return False


def open_regular(path):
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return None, "missing"
    except OSError:
        return None, "bad"
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            os.close(fd)
            return None, "bad"
    except OSError:
        os.close(fd)
        return None, "bad"
    return fd, None


def read_small_json(path):
    fd, problem = open_regular(path)
    if fd is None:
        return None, problem
    try:
        if os.fstat(fd).st_size > MIRROR_MAX_JSON:
            return None, "bad"
        data = os.read(fd, MIRROR_MAX_JSON + 1)
    except OSError:
        return None, "bad"
    finally:
        os.close(fd)
    if len(data) > MIRROR_MAX_JSON:
        return None, "bad"
    try:
        value = json.loads(data.decode("utf-8"))
    except (ValueError, UnicodeDecodeError):
        return None, "bad"
    return (value, None) if isinstance(value, dict) else (None, "bad")


def file_sig(path):
    try:
        st = os.lstat(path)
    except OSError:
        return None
    return (st.st_ino, st.st_size, st.st_mtime_ns)


def reader_link(home, link_id):
    root = mirrors_root(home)
    directory = os.path.join(root, link_id)
    if not real_dir(root) or not real_dir(directory):
        return None, "missing"
    raw, problem = read_small_json(os.path.join(directory, "link.json"))
    if raw is None:
        return None, problem
    ws_id = raw.get("cloudWorkspaceId")
    owner = raw.get("ownerId")
    alive = raw.get("aliveAt")
    running = raw.get("running")
    if raw.get("linkId") != link_id or not isinstance(ws_id, str) or CLOUD_WS_ID_RE.match(ws_id) is None:
        return None, "bad"
    if not isinstance(owner, str) or PERSON_ID_RE.match(owner) is None or not is_count(alive):
        return None, "bad"
    ids = [sid for sid in (running if isinstance(running, list) else [])[:MIRROR_MAX_RUNNING] if isinstance(sid, str) and LOWER_UUID_RE.match(sid) is not None]
    return {"linkId": link_id, "cloudWorkspaceId": ws_id, "ownerId": owner, "aliveAt": alive, "running": ids}, None


def reader_meta(sessions_dir, sid):
    raw, problem = read_small_json(os.path.join(sessions_dir, sid + ".meta.json"))
    if raw is None:
        return None, problem
    fmt = raw.get("format")
    title = raw.get("title")
    if raw.get("sessionId") != sid or not isinstance(fmt, dict) or not isinstance(fmt.get("name"), str) or not is_count(fmt.get("version")):
        return None, "bad"
    if not isinstance(title, str) or not is_count(raw.get("generation")) or raw["generation"] < 1 or not is_count(raw.get("bytes")):
        return None, "bad"
    if not is_count(raw.get("changedAt")) or not is_count(raw.get("syncedAt")):
        return None, "bad"
    return {
        "sessionId": sid,
        "format": {"name": fmt["name"][:100], "version": fmt["version"]},
        "title": " ".join(title.split())[:MAX_TITLE],
        "generation": raw["generation"],
        "bytes": raw["bytes"],
        "changedAt": raw["changedAt"],
        "syncedAt": raw["syncedAt"],
        "archived": raw.get("archived") is True,
        "chat": raw.get("kind") == "chat",
        "referred": raw.get("referred") is True,
    }, None


def mirror_format_ok(meta, accept):
    # 客户端说自己认得哪种格式（name + 最高 version）；不认得的不传内容
    if not isinstance(accept, dict):
        return True
    return meta["format"]["name"] == accept.get("name") and is_count(accept.get("version")) and meta["format"]["version"] <= accept["version"]


def list_mirrors(home, ws_ids, people, now):
    # 封顶时没归档的在前、归档的在后（各自新→旧）：封顶只会挤掉最旧的归档副本，不会因为归档的多就把没归档的挤出去
    out = {ws_id: [] for ws_id in ws_ids}
    root = mirrors_root(home)
    if not ws_ids or not real_dir(root):
        return out
    try:
        names = sorted(os.listdir(root))
    except OSError:
        return out
    scanned = {ws_id: 0 for ws_id in ws_ids}
    links = 0
    for link_id in names:
        if LINK_ID_RE.match(link_id) is None:
            continue
        links += 1
        if links > MIRROR_MAX_LINKS_SCANNED:
            break
        link, _problem = reader_link(home, link_id)
        if link is None or link["cloudWorkspaceId"] not in out:
            continue
        ws_id = link["cloudWorkspaceId"]
        sessions_dir = os.path.join(root, link_id, "sessions")
        if not real_dir(sessions_dir):
            continue
        try:
            files = sorted(os.listdir(sessions_dir))
        except OSError:
            continue
        owner = me_of(people, link["ownerId"])
        running = set(link["running"])
        for name in files:
            if not name.endswith(".meta.json"):
                continue
            sid = name[: -len(".meta.json")]
            if LOWER_UUID_RE.match(sid) is None:
                continue
            if scanned[ws_id] >= MIRROR_MAX_METAS_SCANNED:
                break
            scanned[ws_id] += 1
            meta, _problem = reader_meta(sessions_dir, sid)
            if meta is None:
                continue
            out[ws_id].append({
                "id": sid,
                "linkId": link_id,
                "ownerId": link["ownerId"],
                "owner": owner,
                "title": meta["title"],
                "format": meta["format"],
                "changedAt": meta["changedAt"],
                "syncedAt": meta["syncedAt"],
                "aliveAt": link["aliveAt"],
                "running": sid in running,
                "archived": meta["archived"],
                "chat": meta["chat"],
                "referred": meta["referred"],
            })
    for ws_id in out:
        out[ws_id].sort(key=lambda item: (item["archived"], -item["changedAt"]))
        del out[ws_id][MAX_SESSIONS_PER_WORKSPACE:]
    return out


def require_mirror_ref(args):
    mirror = args.get("mirror")
    if not isinstance(mirror, dict):
        raise HelperError("invalid", "mirror must be an object")
    link_id = mirror.get("linkId")
    ws_id = mirror.get("cloudWorkspaceId")
    sid = args.get("sessionId")
    if not isinstance(link_id, str) or LINK_ID_RE.match(link_id) is None:
        raise HelperError("invalid", "linkId must be lk- followed by 16 lowercase hex characters")
    if not isinstance(ws_id, str) or CLOUD_WS_ID_RE.match(ws_id) is None:
        raise HelperError("invalid", "cloudWorkspaceId must be ws- followed by 12 lowercase hex characters")
    if not isinstance(sid, str) or LOWER_UUID_RE.match(sid) is None:
        raise HelperError("invalid", "sessionId must be a lowercase UUID")
    return link_id, ws_id, sid


def mirror_locate(home, link_id, ws_id, sid):
    # 不在回 not-found（界面说「不再共享」），坏了回 unreadable
    if ws_id not in cloud_workspace_ids(home):
        raise HelperError("not-found", "the workspace is no longer registered")
    link, problem = reader_link(home, link_id)
    if link is None:
        raise HelperError("not-found" if problem == "missing" else "unreadable", "link " + problem)
    if link["cloudWorkspaceId"] != ws_id:
        raise HelperError("not-found", "this link does not point at that workspace")
    sessions_dir = os.path.join(mirrors_root(home), link_id, "sessions")
    if not real_dir(sessions_dir):
        raise HelperError("not-found", "session copy missing")
    meta, problem = reader_meta(sessions_dir, sid)
    if meta is None:
        raise HelperError("not-found" if problem == "missing" else "unreadable", "session copy " + problem)
    return link, sessions_dir, meta


def mirror_open_log(home, link_id, ws_id, sid):
    # fd 为 None = 这一阵一直在换代（暂时读不到，下次再读）
    for _attempt in range(MIRROR_READ_TRIES):
        link, sessions_dir, meta = mirror_locate(home, link_id, ws_id, sid)
        if meta["bytes"] > MIRROR_MAX_COPY_BYTES:
            raise HelperError("too-large", "session copy is " + str(meta["bytes"]) + " bytes")
        fd, problem = open_regular(os.path.join(sessions_dir, sid + ".g" + str(meta["generation"]) + ".jsonl"))
        if fd is not None:
            return link, meta, fd
        if problem != "missing":
            raise HelperError("unreadable", "session log is not a regular file")
    return link, meta, None


def mirror_read_lines(fd, offset, end, batch):
    # 单行超过 batch 就一直读到它的换行（至多 MIRROR_MAX_LINE，再长的当坏行跳过）。short = 文件比 meta.bytes 短（不该发生）
    if offset >= end:
        return [], offset, False
    data = b""
    position = offset
    limit = min(end - offset, batch)
    while True:
        chunk = os.pread(fd, limit - len(data), position)
        if not chunk:
            return [], offset, True
        data += chunk
        position += len(chunk)
        if len(data) >= limit:
            break
    cut = data.rfind(b"\n")
    while cut < 0:
        if position >= end:
            return [], offset, False  # 提交的一段不以换行结尾：不该发生，等下次
        if len(data) > MIRROR_MAX_LINE:
            while position < end:
                chunk = os.pread(fd, min(batch, end - position), position)
                if not chunk:
                    return [], offset, True
                nl = chunk.find(b"\n")
                if nl >= 0:
                    return [], position + nl + 1, False
                position += len(chunk)
            return [], end, False
        chunk = os.pread(fd, min(batch, end - position), position)
        if not chunk:
            return [], offset, True
        start = len(data)
        data += chunk
        position += len(chunk)
        nl = data.find(b"\n", start)
        cut = nl
    lines = []
    for raw in data[:cut].split(b"\n"):
        if len(raw) > MIRROR_MAX_LINE or not raw.strip():
            continue
        lines.append(raw.decode("utf-8", "replace"))
    return lines, offset + cut + 1, False


def mirror_state_out(link, meta, now):
    return {
        "title": meta["title"],
        "format": meta["format"],
        "syncedAt": meta["syncedAt"],
        "changedAt": meta["changedAt"],
        "aliveAt": link["aliveAt"],
        "running": meta["sessionId"] in link["running"],
        "now": now,
    }


def cmd_mirror_transcript(args):
    # 代号变了（主人那边整份换过）从 0 读，回 reset。不认得的格式不传内容
    link_id, ws_id, sid = require_mirror_ref(args)
    offset = args.get("offset")
    want = args.get("generation")
    if not is_count(offset):
        raise HelperError("invalid", "offset must be a non-negative integer")
    home = os.path.expanduser("~")
    link, meta, fd = mirror_open_log(home, link_id, ws_id, sid)
    out = mirror_state_out(link, meta, now_ms())
    out.update({"generation": meta["generation"], "size": meta["bytes"], "lines": [], "offset": offset, "reset": False, "pending": False, "unsupported": False})
    if not mirror_format_ok(meta, args.get("accept")):
        if fd is not None:
            os.close(fd)
        out.update({"unsupported": True, "offset": 0})
        return out
    if want != meta["generation"]:
        out.update({"reset": True, "offset": 0})
        offset = 0
    elif offset > meta["bytes"]:
        out.update({"reset": True, "offset": 0})
        offset = 0  # 同一代只会变长：游标比提交的还长 = 客户端记错了，从头来
    if fd is None:
        out["pending"] = True
        return out
    try:
        lines, new_offset, short = mirror_read_lines(fd, offset, meta["bytes"], MIRROR_READ_BATCH)
    finally:
        os.close(fd)
    if short:
        out["pending"] = True
        return out
    out.update({"lines": lines, "offset": new_offset})
    return out


def cmd_mirror_follow(args):
    # follow 的 mirror 分支（长驻）。事件：
    #   {"kind":"hello","offset","size","generation","mirror":{...}}   开跟；generation 与客户端带来的不同 = 从 0 来
    #   {"kind":"lines","from","offset","generation","lines":[...]}   新的完整行；generation 变了时 from 为 0，客户端整份换掉
    #   {"kind":"mirror", ...}                                          标题 / 同步时刻 / 主人在线与否变了
    #   {"kind":"hb","t"}  {"kind":"bye","reason":"idle"}  {"kind":"error","code","message"}（not-found = 副本 / 关联没了）
    link_id, ws_id, sid = require_mirror_ref(args)
    offset = args.get("offset")
    generation = args.get("generation")
    if not is_count(offset):
        raise HelperError("invalid", "offset must be a non-negative integer")
    poll = follow_num(args, "pollMs", 250, 20, 2000) / 1000.0
    heartbeat = follow_num(args, "heartbeatSec", 15, 0.1, 60)
    idle_limit = follow_num(args, "idleSec", 1800, 0.5, 86400)
    watch_stdin = args.get("watchStdin") is not False
    accept = args.get("accept")
    home = os.path.expanduser("~")
    root = mirrors_root(home)
    link_path = os.path.join(root, link_id, "link.json")
    meta_path = os.path.join(root, link_id, "sessions", sid + ".meta.json")
    registry_path = os.path.join(shared_dir(home), "workspaces.json")

    link, meta, fd = mirror_open_log(home, link_id, ws_id, sid)
    if fd is not None:
        os.close(fd)
    if not mirror_format_ok(meta, accept):
        raise HelperError("unsupported-format", meta["format"]["name"] + " v" + str(meta["format"]["version"]))
    if generation != meta["generation"] or offset > meta["bytes"]:
        offset = 0
    generation = meta["generation"]
    state = mirror_state_out(link, meta, now_ms())
    follow_emit({"kind": "hello", "offset": offset, "size": meta["bytes"], "generation": generation, "mirror": state})
    sigs = (file_sig(link_path), file_sig(meta_path), file_sig(registry_path))
    dirty = True
    last_change = time.time()
    last_emit = time.time()
    while True:
        now = time.time()
        emitted = False
        current = (file_sig(link_path), file_sig(meta_path), file_sig(registry_path))
        if current != sigs:
            sigs = current
            dirty = True
        if dirty:
            link, meta, fd = mirror_open_log(home, link_id, ws_id, sid)
            if not mirror_format_ok(meta, accept):
                if fd is not None:
                    os.close(fd)
                raise HelperError("unsupported-format", meta["format"]["name"] + " v" + str(meta["format"]["version"]))
            dirty = fd is None  # 一直在换代：下一拍再来
            if fd is not None:
                try:
                    if meta["generation"] != generation:
                        generation = meta["generation"]
                        offset = 0
                        lines, new_offset, short = mirror_read_lines(fd, 0, meta["bytes"], MIRROR_FOLLOW_BATCH)
                        if short:
                            dirty = True
                        else:
                            follow_emit({"kind": "lines", "from": 0, "offset": new_offset, "generation": generation, "lines": lines})
                            offset = new_offset
                            emitted = True
                    while not dirty and offset < meta["bytes"]:
                        lines, new_offset, short = mirror_read_lines(fd, offset, meta["bytes"], MIRROR_FOLLOW_BATCH)
                        if short:
                            dirty = True
                            break
                        if new_offset == offset:
                            break
                        follow_emit({"kind": "lines", "from": offset, "offset": new_offset, "generation": generation, "lines": lines})
                        offset = new_offset
                        emitted = True
                    if offset < meta["bytes"]:
                        dirty = True
                finally:
                    os.close(fd)
                next_state = mirror_state_out(link, meta, now_ms())
                if {k: v for k, v in next_state.items() if k != "now"} != {k: v for k, v in state.items() if k != "now"}:
                    state = next_state
                    follow_emit(dict({"kind": "mirror"}, **state))
                    emitted = True
                if emitted:
                    last_change = now
        if emitted:
            last_emit = now
        elif now - last_emit >= heartbeat:
            follow_emit({"kind": "hb", "t": now_ms()})
            last_emit = now
        if now - last_change >= idle_limit:
            follow_emit({"kind": "bye", "reason": "idle"})
            return
        follow_wait(poll, watch_stdin)


# 产出文件的读者一侧：同副本的规矩，index 与内容都当不可信。路径只由校验过的 linkId / 小写 UUID / sha256 拼出来；
# 内容用 O_NOFOLLOW 打开、fstat 确认是普通文件且大小与 index 一致；一次至多 MIRROR_FILE_CHUNK 字节，整份至多 MIRROR_FILE_MAX。
def read_json_limited(path, limit):
    fd, problem = open_regular(path)
    if fd is None:
        return None, problem
    try:
        if os.fstat(fd).st_size > limit:
            return None, "bad"
        data = os.read(fd, limit + 1)
    except OSError:
        return None, "bad"
    finally:
        os.close(fd)
    try:
        value = json.loads(data.decode("utf-8"))
    except (ValueError, UnicodeDecodeError):
        return None, "bad"
    return (value, None) if isinstance(value, dict) else (None, "bad")


def reader_files(link_id, sid):
    home = os.path.expanduser("~")
    link_path = os.path.join(mirrors_root(home), link_id)
    files_root = os.path.join(link_path, "files")
    fdir = os.path.join(files_root, sid)
    if not real_dir(files_root) or not real_dir(fdir):
        return fdir, []
    raw, _problem = read_json_limited(os.path.join(fdir, "index.json"), MIRROR_FILES_INDEX_MAX)
    if raw is None or raw.get("v") != 1:
        return fdir, []
    return fdir, parse_file_entries(raw.get("files"))


def open_blob(fdir, entry):
    # None = 这一份不在（或不是普通文件、大小对不上）
    if entry["sha256"] is None:
        return None
    fd, _problem = open_regular(os.path.join(fdir, entry["sha256"]))
    if fd is None:
        return None
    try:
        if os.fstat(fd).st_size != entry["size"]:
            os.close(fd)
            return None
    except OSError:
        os.close(fd)
        return None
    return fd


def require_chunk(args):
    offset = args.get("offset")
    length = args.get("length")
    if not is_count(offset) or not is_count(length) or length < 1 or length > MIRROR_FILE_CHUNK:
        raise HelperError("invalid", "offset / length out of range (length at most " + str(MIRROR_FILE_CHUNK) + ")")
    return offset, length


def require_file_id(args):
    fid = args.get("fileId")
    if not isinstance(fid, str) or FILE_ID_RE.match(fid) is None:
        raise HelperError("invalid", "fileId must be 16 lowercase hex characters")
    return fid


def cmd_mirror_files(args):
    link_id, ws_id, sid = require_mirror_ref(args)
    home = os.path.expanduser("~")
    mirror_locate(home, link_id, ws_id, sid)
    fdir, entries = reader_files(link_id, sid)
    out = []
    for entry in entries:
        fd = open_blob(fdir, entry)
        if fd is not None:
            os.close(fd)
        out.append({
            "id": entry["id"], "name": entry["name"], "kind": entry["kind"], "size": entry["size"],
            "mtime": entry["mtime"], "by": entry["by"], "downloadable": fd is not None,
        })
    return {"files": out, "now": now_ms(), "clock": "owner"}


def cmd_mirror_file_read(args):
    link_id, ws_id, sid = require_mirror_ref(args)
    fid = require_file_id(args)
    offset, length = require_chunk(args)
    home = os.path.expanduser("~")
    mirror_locate(home, link_id, ws_id, sid)
    fdir, entries = reader_files(link_id, sid)
    entry = next((candidate for candidate in entries if candidate["id"] == fid), None)
    if entry is None:
        raise HelperError("not-found", "no such file in this copy")
    if entry["sha256"] is None:
        raise HelperError("too-large", "file is " + str(entry["size"]) + " bytes")
    fd = open_blob(fdir, entry)
    if fd is None:
        raise HelperError("not-found", "file content missing")
    try:
        data = os.pread(fd, min(length, max(0, entry["size"] - offset)), offset)
    finally:
        os.close(fd)
    return {"data": base64.b64encode(data).decode("ascii"), "size": entry["size"], "sha256": entry["sha256"], "mtime": entry["mtime"], "offset": offset}


# 在互联电脑上跑的 Claude Code 会话：文件本来就在。产出 = 记录里它用写文件的工具（Write / Edit / MultiEdit / NotebookEdit）写过的路径，
# 去重，只留还在的、落在这条会话所属的那个已登记工作区目录里的普通文件：路径必须是绝对的、不含 ..，最后一段不是软链，
# realpath 之后仍在工作区目录的 realpath 里（中间经过软链跑出去的不算）。记录里写过不等于是它写的最后一版：列的是现在盘上的样子。
WRITE_TOOLS = ("Write", "Edit", "MultiEdit", "NotebookEdit")
SESSION_FILES_SCAN_MAX = 64 * 1024 * 1024


def written_paths(path):
    if is_agent_log(path):
        return agent_written_paths(path, None)
    paths = []
    seen = set()
    scanned = 0
    with open(path, "rb") as handle:
        for line in handle:
            scanned += len(line)
            if scanned > SESSION_FILES_SCAN_MAX:
                break
            if b'"tool_use"' not in line:
                continue
            try:
                obj = json.loads(line.decode("utf-8", "replace"))
            except ValueError:
                continue
            message = obj.get("message") if isinstance(obj, dict) else None
            content = message.get("content") if isinstance(message, dict) else None
            if not isinstance(content, list):
                continue
            for block in content:
                if not isinstance(block, dict) or block.get("type") != "tool_use" or block.get("name") not in WRITE_TOOLS:
                    continue
                tool_input = block.get("input")
                if not isinstance(tool_input, dict):
                    continue
                target = tool_input.get("file_path") or tool_input.get("notebook_path")
                if isinstance(target, str) and target not in seen:
                    seen.add(target)
                    paths.append(target)
    return paths


def inside(path, root):
    return path == root or path.startswith(root.rstrip(os.sep) + os.sep)


def produced_files(home, sid, workspace_dir):
    workspaces = read_workspaces(home)
    registered = [entry["dir"] for entry in workspaces]
    if workspace_dir not in registered:
        raise HelperError("unknown-workspace", "not a registered workspace")
    path, cwd = find_session_file(home, sid, registered)
    if path is None:
        raise HelperError("not-found", "no transcript file for this session")
    if workspace_of(cwd, registered) != workspace_dir:
        raise HelperError("not-found", "session is not in this workspace")
    # 按现在的名单算：拿掉之后那里写过的文件也不再给读
    owning = next(entry for entry in workspaces if entry["dir"] == workspace_dir)
    roots = [(workspace_dir, os.path.realpath(workspace_dir))]
    for item in owning["attached"]:
        roots.append((item["dir"], os.path.realpath(item["dir"])))
    out = []
    for target in written_paths(path):
        if len(out) >= MIRROR_FILES_MAX:
            break
        if not os.path.isabs(target) or ".." in target.split(os.sep) or "\x00" in target:
            continue
        norm = os.path.normpath(target)
        root = next((pair for pair in roots if inside(norm, pair[0])), None)
        if root is None:
            continue
        try:
            st = os.lstat(norm)
        except OSError:
            continue
        if not stat.S_ISREG(st.st_mode):
            continue
        if not inside(os.path.realpath(norm), root[1]):
            continue
        out.append({
            "id": hashlib.sha256(norm.encode("utf-8", "surrogateescape")).hexdigest()[:16],
            "path": norm,
            "name": os.path.basename(norm)[:255],
            "size": st.st_size,
            "mtime": int(st.st_mtime * 1000),
        })
    return out


def require_session_files_args(args):
    sid = args.get("sessionId")
    workspace_dir = args.get("dir")
    if not is_uuid(sid):
        raise HelperError("invalid", "sessionId must be a UUID")
    if not isinstance(workspace_dir, str) or not os.path.isabs(workspace_dir):
        raise HelperError("invalid", "dir must be an absolute path")
    return sid, workspace_dir


def cmd_files(args):
    if "mirror" in args:
        return cmd_mirror_files(args)
    sid, workspace_dir = require_session_files_args(args)
    files = produced_files(os.path.expanduser("~"), sid, workspace_dir)
    return {
        "files": [{"id": f["id"], "name": f["name"], "kind": None, "size": f["size"], "mtime": f["mtime"], "by": None, "downloadable": f["size"] <= MIRROR_FILE_MAX} for f in files],
        "now": now_ms(),
        "clock": "here",
    }


def cmd_file_read(args):
    if "mirror" in args:
        return cmd_mirror_file_read(args)
    sid, workspace_dir = require_session_files_args(args)
    fid = require_file_id(args)
    offset, length = require_chunk(args)
    entry = next((f for f in produced_files(os.path.expanduser("~"), sid, workspace_dir) if f["id"] == fid), None)
    if entry is None:
        raise HelperError("not-found", "no such file among what this session wrote")
    fd, _problem = open_regular(entry["path"])
    if fd is None:
        raise HelperError("not-found", "file is gone")
    try:
        st = os.fstat(fd)
        if st.st_size > MIRROR_FILE_MAX:
            raise HelperError("too-large", "file is " + str(st.st_size) + " bytes")
        data = os.pread(fd, min(length, max(0, st.st_size - offset)), offset)
    finally:
        os.close(fd)
    return {"data": base64.b64encode(data).decode("ascii"), "size": st.st_size, "sha256": None, "mtime": int(st.st_mtime * 1000), "offset": offset}


# 共享工作区的文件树（读的一侧）：根 = 名单里这个工作区的主文件夹 + 它的附加文件夹（原样路径）。
# 请求里的 root 必须是其中之一、path 字面上在 root 里；realpath 之后必须落在某个根的 realpath 里——经软链跑到根外的不给。
# 列一个文件夹 = 一次调用，名字、类型、大小、时刻一起回；排序（点开头的在后、文件夹在前、名字不分大小写）在这里做，分批才稳。
# 名字不是 UTF-8 的照列（坏字节换成替换符），标 nameOk=false，界面不拿它拼路径。只读普通文件；套接字、设备、管道列成 other。
TREE_LIST_MAX = 2000
TREE_SCAN_MAX = 50000


def tree_roots(home, args):
    workspace_dir = args.get("dir")
    if not isinstance(workspace_dir, str) or not os.path.isabs(workspace_dir):
        raise HelperError("invalid", "dir must be an absolute path")
    entry = next((w for w in read_workspaces(home) if w["dir"] == workspace_dir), None)
    if entry is None:
        raise HelperError("unknown-workspace", "not a registered workspace")
    return [workspace_dir] + [item["dir"] for item in entry["attached"]]


def tree_target(args):
    roots = tree_roots(os.path.expanduser("~"), args)
    root = args.get("root")
    path = args.get("path")
    if not isinstance(root, str) or root not in roots:
        raise HelperError("forbidden", "root is neither the main folder nor an attached folder of this workspace")
    if not isinstance(path, str) or not os.path.isabs(path) or "\x00" in path:
        raise HelperError("invalid", "path must be an absolute path")
    norm = os.path.normpath(path)
    if not inside(norm, os.path.normpath(root)):
        raise HelperError("forbidden", "path is not inside its root")
    reals = [os.path.realpath(item) for item in roots]
    real = os.path.realpath(norm)
    if not any(inside(real, item) for item in reals):
        raise HelperError("forbidden", "path leads outside the workspace folders")
    return real, reals


def tree_name(name):
    try:
        name.encode("utf-8")
        return name, True
    except UnicodeEncodeError:
        return os.fsencode(name).decode("utf-8", "replace"), False


def tree_entry(directory, name, reals):
    shown, name_ok = tree_name(name)
    full = os.path.join(directory, name)
    try:
        st = os.lstat(full)
    except OSError:
        return None
    out = {"name": shown, "nameOk": name_ok, "mtime": int(st.st_mtime * 1000)}
    if stat.S_ISLNK(st.st_mode):
        target = os.path.realpath(full)
        try:
            tst = os.stat(target) if any(inside(target, item) for item in reals) else None
        except OSError:
            tst = None
        if tst is not None and stat.S_ISDIR(tst.st_mode):
            out.update({"kind": "directory", "link": True})
        elif tst is not None and stat.S_ISREG(tst.st_mode):
            out.update({"kind": "file", "link": True, "size": tst.st_size, "mtime": int(tst.st_mtime * 1000)})
        else:
            out["kind"] = "symlink"
    elif stat.S_ISDIR(st.st_mode):
        out["kind"] = "directory"
    elif stat.S_ISREG(st.st_mode):
        out.update({"kind": "file", "size": st.st_size})
    else:
        out["kind"] = "other"
    return out


def cmd_tree_list(args):
    real, reals = tree_target(args)
    offset = args.get("offset", 0)
    limit = args.get("limit", 200)
    if not is_count(offset) or not is_count(limit) or limit < 1 or limit > TREE_LIST_MAX:
        raise HelperError("invalid", "offset / limit out of range (limit 1.." + str(TREE_LIST_MAX) + ")")
    try:
        it = os.scandir(real)
    except FileNotFoundError:
        raise HelperError("not-found", "folder does not exist")
    except NotADirectoryError:
        raise HelperError("not-directory", "not a folder")
    except PermissionError:
        raise HelperError("permission", "permission denied")
    except OSError as error:
        raise HelperError("unreadable", type(error).__name__)
    names = []
    truncated = False
    with it:
        for entry in it:
            try:
                is_dir = entry.is_dir(follow_symlinks=False)
            except OSError:
                is_dir = False
            names.append((entry.name.startswith("."), not is_dir, entry.name.casefold(), entry.name))
            if len(names) >= TREE_SCAN_MAX:
                truncated = True
                break
    names.sort()
    entries = []
    for item in names[offset:offset + limit]:
        shown = tree_entry(real, item[3], reals)
        if shown is not None:
            entries.append(shown)
    return {"entries": entries, "offset": offset, "total": len(names), "truncated": truncated, "now": now_ms()}


def cmd_tree_read(args):
    # length 为 0 = 只问大小与时刻（预览缓存判断那份还新不新）。via = agent：本机智能体经 linked_read_file 来读，
    # 与 agent-read 拒同样的地方（工作区就是家目录、或把 ~/.ssh 附加进来时也一样）；人的文件面板不带它，照旧
    real, _reals = tree_target(args)
    why = agent_protected(real, os.path.expanduser("~"), os.path.normpath(args["path"])) if args.get("via") == "agent" else None
    if why:
        raise HelperError("protected", why if isinstance(why, str) else "that file is one of Orbita's own records or the account's keys; it is not read through this tool")
    offset = args.get("offset")
    length = args.get("length")
    if not is_count(offset) or not is_count(length) or length > MIRROR_FILE_CHUNK:
        raise HelperError("invalid", "offset / length out of range (length at most " + str(MIRROR_FILE_CHUNK) + ")")
    try:
        fd = os.open(real, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        raise HelperError("not-found", "file is gone")
    except PermissionError:
        raise HelperError("permission", "permission denied")
    except OSError as error:
        raise HelperError("not-file", type(error).__name__)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise HelperError("not-file", "not a regular file")
        data = os.pread(fd, min(length, max(0, st.st_size - offset)), offset) if length > 0 else b""
    finally:
        os.close(fd)
    return {
        "data": base64.b64encode(data).decode("ascii"),
        "size": st.st_size,
        "mtime": int(st.st_mtime * 1000),
        "sig": "%d:%d:%d:%d" % (st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns),
        "offset": offset,
        "now": now_ms(),
    }


# 本机智能体经「互联」直接动手（agent-run / agent-read / agent-write，以及带 via = agent 的 tree-read）：以这个账号的身份、非交互。
# agent-run 不看命令写了什么：它不是沙箱，命令有这个账号的全部权限。
# 助手自己的数据（~/.orbita-shared）、Claude Code 的会话记录（~/.claude*/projects）与 ~/.ssh 不经 agent-read / agent-write / tree-read 读写：
# 队友的会话对别人只读，读它们走 transcript / mirror-transcript；团队的钥匙由名册管
AGENT_RUN_MAX_TIMEOUT = 600
AGENT_RUN_KEEP = 32768
AGENT_COMMAND_MAX = 65536
AGENT_READ_MAX = 262144
AGENT_WRITE_MAX = 1048576
AGENT_SNIFF = 8192


AGENT_PROTECTED_NAMES = (".orbita-shared", ".ssh")


def agent_protected_text(path):
    # 与客户端 linked-rules.ts 的 protectedPathText 同一条：路径里任何一段是这几个名字（不分大小写）就算
    parts = [part.lower() for part in path.split("/") if part not in ("", ".")]
    for index, part in enumerate(parts):
        if part in AGENT_PROTECTED_NAMES:
            return True
        if part.startswith(".claude") and index + 1 < len(parts) and parts[index + 1] == "projects":
            return True
    return False


def agent_ancestors(path):
    # path 与它的每一级上级（设备号 + inode）
    out = set()
    current = os.path.realpath(path)
    while True:
        try:
            st = os.stat(current)
            out.add((st.st_dev, st.st_ino))
        except OSError:
            pass
        parent = os.path.dirname(current)
        if parent == current:
            return out
        current = parent


def agent_protected_places(home):
    # 这几个目录真正是哪一个（设备号 + inode）：软链到别处、或在不分大小写的盘上换了大小写写，也认得出。
    # 还有：目录里（任意深处）指到外面的软链，它指向的那个文件或那整个目录（经那条外面的路径读写，等于读写目录里的这一个），
    # 指到的目录照样往里看（visited 按 inode，绕圈的软链只看一次）；悬空的软链，它将要指向的那条路径。
    # 指到这几个目录自己的上级（.ssh/up -> ..）的不算：那样整个家目录都成了禁区，而经它走到的受保护的东西本来就认得出。
    # 每一条都看，不设上限：普通文件与文件夹凭 scandir 带回的类型就分得出，不多一次系统调用，几万条也只要几十毫秒。
    # 看不清的只有两种：列不出却进得去的文件夹、指向 stat 不了的软链。unsure 里记下 (哪一个, 为什么)，
    # 由 agent_protected 决定怎么办。回 (dirs, files, pending, unsure)
    names = [".ssh", ".orbita-shared"]
    try:
        names += [os.path.join(name, "projects") for name in sorted(os.listdir(home)) if name.lower().startswith(".claude")]
    except OSError:
        pass
    dirs = set()
    files = set()
    pending = []
    unsure = []
    roots = []
    ancestors = agent_ancestors(home)
    for name in names:
        path = os.path.join(home, name)
        try:
            st = os.stat(path)
        except FileNotFoundError:
            if os.path.islink(path):
                pending.append(os.path.realpath(path))
            continue
        except OSError:
            unsure.append(("~/" + name, "cannot be checked"))
            continue
        if not stat.S_ISDIR(st.st_mode):
            continue
        dirs.add((st.st_dev, st.st_ino))
        ancestors |= agent_ancestors(os.path.dirname(os.path.realpath(path)))
        roots.append((name, path))
    visited = set(dirs)
    top = home.rstrip("/") + "/"

    def shown(path):
        return "~/" + path[len(top):] if path.startswith(top) else path

    for name, path in roots:
        todo = [path]
        while todo:
            directory = todo.pop()
            try:
                listing = os.scandir(directory)
            except (FileNotFoundError, NotADirectoryError):
                continue
            except OSError:
                # 列不出也进不去：里面的软链谁都走不通，不算看漏
                if os.access(directory, os.X_OK):
                    unsure.append((shown(directory), "cannot be listed"))
                continue
            with listing:
                for entry in listing:
                    try:
                        if entry.is_symlink():
                            try:
                                target = os.stat(entry.path)
                            except FileNotFoundError:
                                pending.append(os.path.realpath(entry.path))
                                continue
                            except OSError as error:
                                if error.errno != errno.ELOOP:
                                    unsure.append((shown(entry.path), "is a link whose target cannot be checked"))
                                continue
                            place = (target.st_dev, target.st_ino)
                            if stat.S_ISDIR(target.st_mode):
                                if place in ancestors:
                                    continue
                                dirs.add(place)
                                if place not in visited:
                                    visited.add(place)
                                    todo.append(entry.path)
                            else:
                                files.add(place)
                        elif entry.is_dir(follow_symlinks=False):
                            todo.append(entry.path)
                    except OSError:
                        unsure.append((shown(entry.path), "cannot be checked"))
    return dirs, files, pending, unsure


def agent_protected(real, home, written=None, cwd=False):
    # 防失误的护栏，不是沙箱：命令（agent-run）照样能碰这些地方。real = 这一次真正会打开或新建的那个文件。
    # 回 None = 可以；True = 受保护；一句话 = 受保护目录里有看不清的（列不出的文件夹、查不了目标的软链）、这个文件又不在共享工作区里：
    # 看不清就不知道它是不是经软链连着那里面的东西，拒，并说出是哪一个、怎么办。只拒工作区外的文件：工作区里的照常（只按看到了的那些判），命令的 cwd 也只按看到了的判，人不会被整个关在外面
    if any(agent_protected_text(each) for each in (written, real) if isinstance(each, str)):
        return True
    dirs, files, pending, unsure = agent_protected_places(home)
    if any(real == place or inside(real, place) for place in pending):
        return True
    current = real
    first = True
    while True:
        try:
            st = os.stat(current)
            if (st.st_dev, st.st_ino) in dirs or (first and (st.st_dev, st.st_ino) in files):
                return True
        except OSError:
            pass
        first = False
        parent = os.path.dirname(current)
        if parent == current:
            break
        current = parent
    if unsure and not cwd:
        try:
            roots = agent_workspace_dirs(home)
        except HelperError:
            roots = []
        if not any(inside(real, root) for root in roots):
            seen = sorted(set(unsure))
            said = "; ".join(path + " " + why for path, why in seen[:3]) + ("; and " + str(len(seen) - 3) + " more" if len(seen) > 3 else "")
            return ("cannot tell whether this file is reached through a link into a protected folder: " + said
                    + ". Make it readable to this account (or remove it); until then only files inside the shared workspaces are read or written through this tool")
    return None


def agent_path(raw, home):
    if not isinstance(raw, str) or raw == "" or "\x00" in raw or len(raw) > 4096:
        raise HelperError("invalid", "path must be a non-empty string")
    if raw == "~" or raw.startswith("~/"):
        raw = home + raw[1:]
    if not os.path.isabs(raw):
        raise HelperError("invalid", "path must be absolute or start with ~/")
    return os.path.normpath(raw)


def agent_existing_real(path):
    # 写一份还不存在的文件：按最近一个已存在的上级判它最终落在哪
    current = path
    tail = []
    while not os.path.lexists(current):
        parent = os.path.dirname(current)
        if parent == current:
            break
        tail.insert(0, os.path.basename(current))
        current = parent
    real = os.path.realpath(current)
    return os.path.join(real, *tail) if tail else real


def agent_new_names(path):
    # 这次写会新建的那几段（还不存在的上级文件夹与文件本身）
    names = []
    current = path
    while not os.path.lexists(current):
        parent = os.path.dirname(current)
        if parent == current:
            break
        names.append(os.path.basename(current))
        current = parent
    return names


def agent_workspace_dirs(home):
    dirs = []
    for entry in read_workspaces(home):
        dirs.append(os.path.realpath(entry["dir"]))
        for item in entry["attached"]:
            dirs.append(os.path.realpath(item["dir"]))
    return dirs


def agent_cwd(home, raw):
    if raw is None or raw == "":
        return home
    if not isinstance(raw, str):
        raise HelperError("invalid", "cwd must be a string")
    named = [w for w in read_workspaces(home) if w["name"] == raw]
    if len(named) == 1:
        target = named[0]["dir"]
    elif len(named) > 1:
        raise HelperError("ambiguous", "more than one shared workspace is called that; give its folder instead")
    else:
        target = agent_path(raw, home)
    real = os.path.realpath(target)
    if agent_protected(real, home, os.path.normpath(target), cwd=True):
        raise HelperError("protected", "that folder holds Orbita's own records or the account's keys; commands do not run there")
    if not os.path.isdir(real):
        raise HelperError("not-found", "no such folder: " + raw)
    return real


class AgentStream:
    def __init__(self):
        self.head = bytearray()
        self.tail = bytearray()
        self.total = 0

    def add(self, chunk):
        self.total += len(chunk)
        room = AGENT_RUN_KEEP - len(self.head)
        if room > 0:
            self.head += chunk[:room]
            chunk = chunk[room:]
        if chunk:
            self.tail += chunk
            if len(self.tail) > AGENT_RUN_KEEP:
                del self.tail[: len(self.tail) - AGENT_RUN_KEEP]

    def out(self):
        return {
            "head": base64.b64encode(bytes(self.head)).decode("ascii"),
            "tail": base64.b64encode(bytes(self.tail)).decode("ascii"),
            "total": self.total,
        }


def agent_env(home):
    env = dict(os.environ)
    local_bin = os.path.join(home, ".local", "bin")
    parts = [p for p in path_with_system_dirs(env.get("PATH", "/usr/bin:/bin")).split(os.pathsep) if p]
    if local_bin not in parts:
        parts.insert(0, local_bin)
    env["PATH"] = os.pathsep.join(parts)
    for name in ("SUDO_ASKPASS", "SSH_ASKPASS", "DISPLAY", "WAYLAND_DISPLAY"):
        env.pop(name, None)
    env.update({
        "TERM": "dumb",
        "PAGER": "cat",
        "GIT_PAGER": "cat",
        "GIT_TERMINAL_PROMPT": "0",
        "DEBIAN_FRONTEND": "noninteractive",
        "SSH_ASKPASS_REQUIRE": "never",
        "CI": "1",
    })
    return env


def agent_killpg(proc, sig):
    try:
        os.killpg(proc.pid, sig)
    except (ProcessLookupError, PermissionError):
        pass


def cmd_agent_run(args):
    home = os.path.expanduser("~")
    command = args.get("command")
    timeout = args.get("timeout")
    if not isinstance(command, str) or command.strip() == "" or "\x00" in command or len(command.encode("utf-8")) > AGENT_COMMAND_MAX:
        raise HelperError("invalid", "command must be a non-empty string under " + str(AGENT_COMMAND_MAX) + " bytes")
    if not is_count(timeout) or timeout < 1 or timeout > AGENT_RUN_MAX_TIMEOUT:
        raise HelperError("invalid", "timeout must be 1.." + str(AGENT_RUN_MAX_TIMEOUT) + " seconds")
    cwd = agent_cwd(home, args.get("cwd"))
    started = time.monotonic()
    try:
        proc = subprocess.Popen(
            ["/bin/sh", "-c", command],
            cwd=cwd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=agent_env(home),
            start_new_session=True,
        )
    except OSError as error:
        raise HelperError("spawn-failed", type(error).__name__ + ": " + str(error)[:200])
    streams = {proc.stdout.fileno(): AgentStream(), proc.stderr.fileno(): AgentStream()}
    names = {proc.stdout.fileno(): "stdout", proc.stderr.fileno(): "stderr"}
    open_fds = set(streams)
    deadline = started + timeout
    timed_out = False
    exited_at = None
    while open_fds:
        now = time.monotonic()
        if exited_at is None and proc.poll() is not None:
            exited_at = now
        # 命令退了，后台留下的子进程还拿着管道：再等两秒就收
        if exited_at is not None and now - exited_at > 2:
            break
        if exited_at is None and now >= deadline:
            timed_out = True
            break
        ready, _w, _x = select.select(list(open_fds), [], [], 0.2)
        for fd in ready:
            chunk = os.read(fd, 65536)
            if chunk:
                streams[fd].add(chunk)
            else:
                open_fds.discard(fd)
    if timed_out:
        agent_killpg(proc, signal.SIGTERM)
        try:
            proc.wait(3)
        except subprocess.TimeoutExpired:
            agent_killpg(proc, signal.SIGKILL)
    else:
        agent_killpg(proc, signal.SIGKILL)
    try:
        code = proc.wait(5)
    except subprocess.TimeoutExpired:
        code = None
    for pipe in (proc.stdout, proc.stderr):
        try:
            pipe.close()
        except OSError:
            pass
    out = {names[fd]: stream.out() for fd, stream in streams.items()}
    out.update({
        "exit": None if timed_out else code,
        "timedOut": timed_out,
        "ms": int((time.monotonic() - started) * 1000),
        "cwd": cwd,
    })
    return out


def cmd_agent_read(args):
    home = os.path.expanduser("~")
    path = agent_path(args.get("path"), home)
    real = os.path.realpath(path)
    why = agent_protected(real, home, path)
    if why:
        raise HelperError("protected", why if isinstance(why, str) else "that file is one of Orbita's own records or the account's keys; it is not read through this tool")
    try:
        fd = os.open(real, os.O_RDONLY | os.O_NONBLOCK)
    except FileNotFoundError:
        raise HelperError("not-found", "no such file")
    except PermissionError:
        raise HelperError("permission", "permission denied")
    except OSError as error:
        raise HelperError("not-file", type(error).__name__)
    try:
        st = os.fstat(fd)
        if stat.S_ISDIR(st.st_mode):
            raise HelperError("not-file", "that is a folder")
        if not stat.S_ISREG(st.st_mode):
            raise HelperError("not-file", "not a regular file")
        data = os.pread(fd, min(AGENT_READ_MAX, st.st_size), 0)
    finally:
        os.close(fd)
    sniff = data[:AGENT_SNIFF]
    binary = b"\x00" in sniff
    if not binary:
        try:
            sniff.decode("utf-8")
        except UnicodeDecodeError as error:
            binary = error.start < len(sniff) - 4
    return {
        "path": real,
        "size": st.st_size,
        "binary": binary,
        "data": "" if binary else base64.b64encode(data).decode("ascii"),
    }


def cmd_agent_write(args, body):
    home = os.path.expanduser("~")
    path = agent_path(args.get("path"), home)
    if len(body) > AGENT_WRITE_MAX:
        raise HelperError("too-large", "content over " + str(AGENT_WRITE_MAX) + " bytes")
    target = agent_existing_real(path)
    why = agent_protected(target, home, path)
    if why:
        raise HelperError("protected", why if isinstance(why, str) else "that place holds Orbita's own records or the account's keys; it is never written through this tool")
    if any(name_refused(name) for name in agent_new_names(path)):
        raise HelperError("invalid", "the file or folder name to create carries a line break, tab or other control character; pick a name without one")
    roots = [os.path.realpath(home)] + agent_workspace_dirs(home)
    if not any(inside(target, root) for root in roots):
        raise HelperError("outside", "writes go only inside this account's home folder or a shared workspace")
    if os.path.isdir(target):
        raise HelperError("not-file", "that is a folder")
    parent = os.path.dirname(target)
    created = not os.path.exists(target)
    try:
        os.makedirs(parent, exist_ok=True)
    except PermissionError:
        raise HelperError("permission", "permission denied creating the folder")
    except OSError as error:
        raise HelperError("unwritable", type(error).__name__)
    if not created:
        mode = stat.S_IMODE(os.stat(target).st_mode)
    else:
        umask = os.umask(0)
        os.umask(umask)
        mode = 0o666 & ~umask
    temp = os.path.join(parent, "." + os.path.basename(target) + "." + uuid.uuid4().hex[:8] + ".tmp")
    try:
        fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        try:
            write_all(fd, body)
            os.fsync(fd)
        finally:
            os.close(fd)
        os.chmod(temp, mode)
        os.replace(temp, target)
    except PermissionError:
        raise HelperError("permission", "permission denied")
    except OSError as error:
        raise HelperError("unwritable", type(error).__name__)
    finally:
        if os.path.exists(temp):
            try:
                os.unlink(temp)
            except OSError:
                pass
    return {"path": target, "bytes": len(body), "created": created}


CLAUDE_CANDIDATES_REL = [os.path.join(".local", "bin", "claude"), os.path.join(".claude", "local", "claude")]
# macOS 上 ssh 起的非交互 shell 的 PATH 只有 /usr/bin:/bin:/usr/sbin:/sbin，Homebrew 装的不在上面：排在 Linux 原有的找法之后
SYSTEM_BIN_DIRS = ["/opt/homebrew/bin", "/usr/local/bin"]


def first_executable(candidates):
    for candidate in candidates:
        if candidate and os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return candidate
    return None


def system_claudes():
    return [os.path.join(directory, "claude") for directory in SYSTEM_BIN_DIRS]


def find_claude(home, configured):
    # 只看路径存在且可执行，绝不运行它（连 --version 也不跑：一次裸跑清空过一份凭据）
    candidates = [configured] + [os.path.join(home, rel) for rel in CLAUDE_CANDIDATES_REL] + [shutil.which("claude")]
    return first_executable(candidates + system_claudes())


def claude_for_run(home):
    candidates = [os.path.join(home, ".local", "bin", "claude"), shutil.which("claude"), os.path.join(home, ".claude", "local", "claude")]
    return first_executable(candidates + system_claudes()) or ""


def path_with_system_dirs(current):
    # 用 Homebrew 的 npm 装的 claude 是 #!/usr/bin/env node 的脚本，node 也在 Homebrew 的目录里
    parts = current.split(os.pathsep) if current else []
    for directory in SYSTEM_BIN_DIRS:
        if directory not in parts and os.path.isdir(directory):
            parts.append(directory)
    return os.pathsep.join(parts)


def login_dir_state(directory, now_ms):
    # 令牌本身绝不出这个函数（不回传、不写日志）。expiresAt 是访问令牌的到期时刻（一小时级），有刷新令牌时 claude 会自己续：
    # - usable：有刷新令牌，或访问令牌没到期；expired：只有访问令牌、且已过期；
    # - unknown：其余。登录不一定在这个文件里（macOS 钥匙串、ANTHROPIC_API_KEY、apiKeyHelper 等），看不出不等于没登录
    path = os.path.join(directory, ".credentials.json")
    try:
        with open(path, "r", encoding="utf-8") as handle:
            raw = json.load(handle)
    except (OSError, ValueError):
        return {"dir": directory, "state": "unknown", "expiresAt": None}
    oauth = raw.get("claudeAiOauth") if isinstance(raw, dict) else None
    if not isinstance(oauth, dict):
        return {"dir": directory, "state": "unknown", "expiresAt": None}
    access = oauth.get("accessToken")
    refresh = oauth.get("refreshToken")
    expires = oauth.get("expiresAt")
    has_access = isinstance(access, str) and access.strip() != ""
    has_refresh = isinstance(refresh, str) and refresh.strip() != ""
    # 被清空过的凭据文件里 expiresAt 是 0：当「看不出」，不报成 1970 年
    expires_ms = int(expires) if isinstance(expires, (int, float)) and not isinstance(expires, bool) and expires > 0 else None
    del access, refresh, raw, oauth
    if has_refresh:
        return {"dir": directory, "state": "usable", "expiresAt": None}
    if has_access and expires_ms is not None:
        return {"dir": directory, "state": "usable" if expires_ms > now_ms else "expired", "expiresAt": expires_ms}
    return {"dir": directory, "state": "unknown", "expiresAt": expires_ms}


SETTINGS_MAX_BYTES = 1 << 20


def retention_of(directory):
    # "default" = 文件或键不在（Claude Code 默认 30 天）；"unknown" = 读不了 / 不合法 / 值不是正整数（布尔不算）
    path = os.path.join(directory, "settings.json")
    try:
        with open(path, "rb") as handle:
            raw = handle.read(SETTINGS_MAX_BYTES + 1)
    except FileNotFoundError:
        return "default"
    except OSError:
        return "unknown"
    if len(raw) > SETTINGS_MAX_BYTES:
        return "unknown"
    try:
        data = json.loads(raw.decode("utf-8"))
    except ValueError:
        return "unknown"
    if not isinstance(data, dict):
        return "unknown"
    if "cleanupPeriodDays" not in data:
        return "default"
    value = data["cleanupPeriodDays"]
    if isinstance(value, bool) or not isinstance(value, int) or value < 1:
        return "unknown"
    return value


# 只用来显示系统图标，不拿它分支任何行为。只认看得准的，都对不上就是 unknown，不猜；客户端只认 linux / macos / windows / harmony / unknown

HARMONY_NAMES = ("harmonyos", "openharmony", "ohos")


def os_kind(system, platform_name, release_id):
    name = (system or "").strip().lower()
    plat = (platform_name or "").strip().lower()
    release = (release_id or "").strip().strip("\"'").lower()
    if name in HARMONY_NAMES or plat.startswith("ohos") or release in ("openharmony", "harmonyos"):
        return "harmony"
    if name == "darwin" or plat == "darwin":
        return "macos"
    if name == "windows" or name.startswith(("cygwin", "msys", "mingw")) or plat in ("win32", "cygwin", "msys"):
        return "windows"
    if name == "linux" or plat.startswith("linux"):
        return "linux"
    return "unknown"


def os_release_id():
    try:
        with open("/etc/os-release", "r", encoding="utf-8", errors="replace") as handle:
            for line in handle.read(65536).splitlines():
                if line.startswith("ID="):
                    return line[3:]
    except OSError:
        pass
    return ""


def this_os():
    try:
        system = platform.system()
    except Exception:
        system = ""
    return os_kind(system, sys.platform, os_release_id())


def cmd_probe(args):
    home = os.path.expanduser("~")
    now_ms = int(time.time() * 1000)
    configured_claude = clean_str(args.get("claudePath"), 512)
    configured_dir = clean_str(args.get("claudeConfigDir"), 512)
    candidates = []
    if configured_dir.startswith("/"):
        candidates.append(configured_dir)
    profiles = os.path.join(home, ".config", "orca", "claude-profiles")
    try:
        names = sorted(os.listdir(profiles))
    except OSError:
        names = []
    for name in names[:50]:
        candidate = os.path.join(profiles, name, "home")
        if os.path.isdir(candidate):
            candidates.append(candidate)
    candidates.append(os.path.join(home, ".claude"))
    seen = set()
    dirs = []
    for candidate in candidates:
        real = os.path.realpath(candidate)
        if real in seen or not os.path.isdir(candidate):
            continue
        seen.add(real)
        entry = login_dir_state(candidate, now_ms)
        entry["retention"] = retention_of(candidate)
        dirs.append(entry)
    # 推荐顺序：usable → unknown → expired；同为 usable 时到期晚的在前（看不出到期 = 有刷新令牌，排最前）；
    # 同为 unknown 时 ~/.claude 在前：不设 CLAUDE_CONFIG_DIR 的 claude 就用它（钥匙串的默认条目、apiKeyHelper 都跟着它）
    order = {id(entry): index for index, entry in enumerate(dirs)}
    rank = {"usable": 0, "unknown": 1, "expired": 2}
    default_dir = os.path.realpath(os.path.join(home, ".claude"))
    dirs.sort(key=lambda entry: (
        rank[entry["state"]],
        (0 if entry["expiresAt"] is None else 1) if entry["state"] == "usable" else 0,
        -(entry["expiresAt"] or 0) if entry["state"] == "usable" else 0,
        (0 if os.path.realpath(entry["dir"]) == default_dir else 1) if entry["state"] == "unknown" else 0,
        order[id(entry)],
    ))
    people = read_people(home)
    identity_id = args.get("identityId")
    keys = reported_keys(home, args) if me_of(people, identity_id) is not None else set()
    agent_sign_ins = sign_in_facts(home, dirs)
    return {
        "me": me_of(people, identity_id),
        "people": read_members(home, identity_id, keys),
        "removed": isinstance(identity_id, str) and identity_id in read_former(home),
        "home": home,
        "claudePath": find_claude(home, configured_claude if configured_claude.startswith("/") else ""),
        "python3": True,
        "os": this_os(),
        "loginDirs": dirs,
        "route": read_route(home),
        "lines": read_lines(home),
        "invites": open_invites(read_entries_raw(home, "invites"), now_ms),
        "agentSignIns": agent_sign_ins,
    }


# 命令行智能体的登录记在 ~/.orbita-shared/sign-ins.json：
#   {"records": {agent: {personId, name, at, dir?, account?}}, "pending": {agent: {personId, name, startedAt, fileAt, dir?}}}
# 应用为某个智能体开登录终端时（sign-in-start）先记一条 pending，连同那一刻登录文件的修改时刻；之后哪一次探测看见登录文件变了，
# 就转成 records 里的一条（最后一次为准）。at 是登录文件变了的时刻，两头都是这台电脑的钟。
# account 只是账号 id 的摘要（令牌续期会改写登录文件、账号不变），比「还是不是同一个账号」用，从不回给客户端。
# 令牌本身绝不出读它的那个函数。Antigravity 的登录在系统钥匙串里，这个账号看不见：只回 signedIn = None

SIGN_IN_AGENTS = ("claude-code", "codex", "kimi", "antigravity")
SIGN_IN_PENDING_MS = 2 * 3600 * 1000
SIGN_IN_GRACE_MS = 5 * 60 * 1000
SIGN_IN_FILE_MAX = 1 << 20
CLAUDE_STATE_MAX = 32 << 20
ACCOUNT_DIGEST_RE = re.compile(r"^[0-9a-f]{24}$")


def sign_ins_path(home):
    return os.path.join(shared_dir(home), "sign-ins.json")


def read_capped_json(path, limit):
    try:
        with open(path, "rb") as handle:
            raw = handle.read(limit + 1)
    except OSError:
        return None
    if len(raw) > limit:
        return None
    try:
        value = json.loads(raw.decode("utf-8"))
    except (ValueError, UnicodeDecodeError):
        return None
    return value if isinstance(value, dict) else None


def mtime_ms(path):
    try:
        return int(os.stat(path).st_mtime * 1000)
    except OSError:
        return None


def account_digest(value):
    if not isinstance(value, str) or value.strip() == "":
        return None
    return hashlib.sha256(("orbita-sign-in:" + value.strip()).encode("utf-8")).hexdigest()[:24]


def env_home(name, fallback):
    value = os.environ.get(name, "")
    return value if value.startswith("/") else fallback


def claude_credentials(directory):
    return os.path.join(directory, ".credentials.json")


def claude_account(home, directory):
    # oauthAccount 在 .claude.json 里：默认的 ~/.claude 时在家目录下，设了 CLAUDE_CONFIG_DIR 时在那个目录里
    default_dir = os.path.realpath(os.path.join(home, ".claude"))
    state = os.path.join(home, ".claude.json") if os.path.realpath(directory) == default_dir else os.path.join(directory, ".claude.json")
    data = read_capped_json(state, CLAUDE_STATE_MAX)
    account = data.get("oauthAccount") if data is not None else None
    return account_digest(account.get("accountUuid")) if isinstance(account, dict) else None


def codex_dir(home):
    return env_home("CODEX_HOME", os.path.join(home, ".codex"))


def codex_sign_in(home):
    # Codex 写 $CODEX_HOME/auth.json（默认 ~/.codex）：ChatGPT 登录在 tokens 里，API key 登录在 OPENAI_API_KEY 里。
    # 配置成存在系统钥匙串（cli_auth_credentials_store = "keyring" / "auto"）又没有这个文件时，看不见
    path = os.path.join(codex_dir(home), "auth.json")
    at = mtime_ms(path)
    data = read_capped_json(path, SIGN_IN_FILE_MAX)
    if data is None:
        if at is not None:
            return {"signedIn": None, "at": at, "account": None}
        config = ""
        try:
            with open(os.path.join(codex_dir(home), "config.toml"), "r", encoding="utf-8", errors="replace") as handle:
                config = handle.read(262144)
        except OSError:
            pass
        if re.search(r'^\s*cli_auth_credentials_store\s*=\s*"(keyring|auto)"', config, re.M):
            return {"signedIn": None, "at": None, "account": None}
        return {"signedIn": False, "at": None, "account": None}
    tokens = data.get("tokens")
    has_tokens = isinstance(tokens, dict) and any(isinstance(tokens.get(key), str) and tokens.get(key).strip() != "" for key in ("access_token", "refresh_token", "id_token"))
    api_key = data.get("OPENAI_API_KEY")
    has_key = isinstance(api_key, str) and api_key.strip() != ""
    account = account_digest(tokens.get("account_id")) if has_tokens else None
    del tokens, api_key, data
    return {"signedIn": has_tokens or has_key, "at": at, "account": account}


def kimi_credentials(home):
    # Kimi Code 写 $KIMI_CODE_HOME/credentials/kimi-code.json（没设时是 ~/.kimi-code）；配置里换了登录地址时文件名是 kimi-code-env-<摘要>.json，取最新的那份
    directory = os.path.join(env_home("KIMI_CODE_HOME", os.path.join(home, ".kimi-code")), "credentials")
    default = os.path.join(directory, "kimi-code.json")
    if os.path.isfile(default):
        return default
    try:
        names = [name for name in os.listdir(directory) if name.startswith("kimi-code-env-") and name.endswith(".json")]
    except OSError:
        return default
    found = [os.path.join(directory, name) for name in names[:50]]
    found = [path for path in found if mtime_ms(path) is not None]
    return max(found, key=lambda path: mtime_ms(path) or 0) if found else default


def kimi_sign_in(home):
    path = kimi_credentials(home)
    at = mtime_ms(path)
    data = read_capped_json(path, SIGN_IN_FILE_MAX)
    if data is None:
        return {"signedIn": None if at is not None else False, "at": at, "account": None}
    refresh = data.get("refresh_token")
    access = data.get("access_token")
    expires = data.get("expires_at")
    has_refresh = isinstance(refresh, str) and refresh.strip() != ""
    live_access = isinstance(access, str) and access.strip() != "" and (
        not isinstance(expires, (int, float)) or isinstance(expires, bool) or expires * 1000 > now_ms()
    )
    del refresh, access, data
    return {"signedIn": has_refresh or live_access, "at": at, "account": None}


def sign_in_file_of(home, agent, directory):
    if agent == "claude-code":
        return claude_credentials(directory or os.path.join(home, ".claude"))
    if agent == "codex":
        return os.path.join(codex_dir(home), "auth.json")
    if agent == "kimi":
        return kimi_credentials(home)
    return None


def account_now(home, agent, directory):
    if agent == "claude-code":
        return claude_account(home, directory or os.path.join(home, ".claude"))
    if agent == "codex":
        return codex_sign_in(home)["account"]
    return None


def clean_sign_in_entry(raw, pending):
    if not isinstance(raw, dict):
        return None
    person_id = raw.get("personId")
    name = clean_person_name(raw.get("name"))
    stamp = raw.get("startedAt" if pending else "at")
    if not isinstance(person_id, str) or PERSON_ID_RE.match(person_id) is None or name is None or not is_count(stamp):
        return None
    entry = {"personId": person_id, "name": name, ("startedAt" if pending else "at"): stamp}
    directory = clean_str(raw.get("dir"), 512)
    if directory.startswith("/"):
        entry["dir"] = directory
    if pending:
        entry["fileAt"] = raw.get("fileAt") if is_count(raw.get("fileAt")) else None
    else:
        account = raw.get("account")
        if isinstance(account, str) and ACCOUNT_DIGEST_RE.match(account) is not None:
            entry["account"] = account
    return entry


def read_sign_ins(home):
    return sign_ins_of(read_capped_json(sign_ins_path(home), SIGN_IN_FILE_MAX) or {})


def sign_ins_of(raw):
    state = {"records": {}, "pending": {}}
    for part, pending in (("records", False), ("pending", True)):
        entries = raw.get(part)
        for agent in SIGN_IN_AGENTS:
            entry = clean_sign_in_entry(entries.get(agent), pending) if isinstance(entries, dict) else None
            if entry is not None:
                state[part][agent] = entry
    return state


def sign_in_lock(home):
    ensure_dir0700(shared_dir(home))
    lock = os.fdopen(os.open(os.path.join(shared_dir(home), "sign-ins.lock"), os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600), "a", encoding="utf-8")
    fcntl.flock(lock.fileno(), fcntl.LOCK_EX)
    return lock


def settle_pending(home, state, now):
    # 登录文件在开始之后变了（出现了、或修改时刻变了）：转成记录；放了两小时还没变的丢掉。改了什么就回 True
    changed = False
    for agent in list(state["pending"].keys()):
        entry = state["pending"][agent]
        if now - entry["startedAt"] > SIGN_IN_PENDING_MS:
            del state["pending"][agent]
            changed = True
            continue
        path = sign_in_file_of(home, agent, entry.get("dir"))
        at = mtime_ms(path) if path is not None else None
        if at is None or at == entry["fileAt"] or at < entry["startedAt"] - 2000:
            continue
        account = account_now(home, agent, entry.get("dir"))
        earlier = state["records"].get(agent)
        del state["pending"][agent]
        changed = True
        # 登录终端开了又关、没登录，令牌自动续期改写了文件：还是记着的那个账号，记录不动
        if earlier is not None and account is not None and earlier.get("account") == account:
            continue
        record = {"personId": entry["personId"], "name": entry["name"], "at": at}
        if "dir" in entry:
            record["dir"] = entry["dir"]
        if account is not None:
            record["account"] = account
        state["records"][agent] = record
    return changed


def rewrite_sign_ins(home, change):
    # 调用方持着 sign-ins.lock。change(认得的那几条) 回改没改；写回时认不出的智能体、认不出的条目与顶层别的键原样留着。
    # 在却读不出、太大：失败（unreadable-file），不当空写回去
    path = sign_ins_path(home)
    raw = read_json_strict(path, "sign-ins.json")
    if raw is not None and (not isinstance(raw, dict) or os.path.getsize(path) > SIGN_IN_FILE_MAX):
        raise unreadable_file("sign-ins.json")

    def keep_unknown(whole):
        state = sign_ins_of(whole)
        if not change(state):
            return None, state
        out = dict(whole)
        for part, pending in (("records", False), ("pending", True)):
            section = dict(whole.get(part)) if isinstance(whole.get(part), dict) else {}
            for agent in SIGN_IN_AGENTS:
                if agent in state[part]:
                    section[agent] = state[part][agent]
                elif clean_sign_in_entry(section.get(agent), pending) is not None:
                    del section[agent]
            out[part] = section
        return out, state

    return rewrite_object(path, raw or {}, keep_unknown)


def rewrite_object(path, raw, change):
    # 改写一个 {键: 值} 记录的唯一一处（调用方持着它的锁、已经严格读过 raw）：change 拿到原样的整份，只改它认得的键，
    # 回 (新的整份或 None = 不写, 结果)
    whole, result = change(dict(raw))
    if whole is not None:
        write_shared_json(path, whole)
    return result


def read_object_strict(path, shown):
    raw = read_json_strict(path, shown)
    if raw is not None and not isinstance(raw, dict):
        raise unreadable_file(shown)
    return raw or {}


def current_sign_ins(home):
    state = read_sign_ins(home)
    if not state["pending"]:
        return state
    lock = sign_in_lock(home)
    try:
        return rewrite_sign_ins(home, lambda state: settle_pending(home, state, now_ms()))
    except HelperError:
        return read_sign_ins(home)
    finally:
        lock.close()


def public_record(record):
    return None if record is None else {"personId": record["personId"], "name": record["name"], "at": record["at"]}


def same_account(home, agent, record, at, directory, account=None):
    # 只在登录文件晚过宽限、真要靠账号分辨时才去读（.claude.json 可能很大）；比不了回 None
    if record is None or at is None or at <= record["at"] + SIGN_IN_GRACE_MS or "account" not in record:
        return None
    current = account if account is not None else account_now(home, agent, directory)
    return None if current is None else current == record["account"]


def sign_in_facts(home, dirs):
    # dirs = 探测里的登录目录（就地给每一项加上 signedAt / recorded / sameAccount）；Claude Code 用哪一个由客户端选
    try:
        state = current_sign_ins(home)
    except OSError:
        state = read_sign_ins(home)
    records = state["records"]
    claude = records.get("claude-code")
    for entry in dirs:
        at = mtime_ms(claude_credentials(entry["dir"]))
        entry["signedAt"] = at
        here = claude is not None and os.path.realpath(claude.get("dir") or os.path.join(home, ".claude")) == os.path.realpath(entry["dir"])
        entry["recorded"] = here
        if here:
            same = same_account(home, "claude-code", claude, at, entry["dir"])
            if same is not None:
                entry["sameAccount"] = same
    facts = {"claude-code": {"record": public_record(claude)}}
    for agent, seen in (("codex", codex_sign_in(home)), ("kimi", kimi_sign_in(home))):
        record = records.get(agent)
        fact = {"signedIn": seen["signedIn"], "fileAt": seen["at"], "record": public_record(record)}
        same = same_account(home, agent, record, seen["at"], None, seen["account"])
        if same is not None:
            fact["sameAccount"] = same
        facts[agent] = fact
    facts["antigravity"] = {"signedIn": None, "fileAt": None, "record": public_record(records.get("antigravity"))}
    return facts


def cmd_sign_in_start(args):
    home = os.path.expanduser("~")
    me = require_identity(home, args)
    agent = args.get("agent")
    if agent not in SIGN_IN_AGENTS:
        raise HelperError("invalid", "agent must be one of " + ", ".join(SIGN_IN_AGENTS))
    directory = clean_str(args.get("claudeConfigDir"), 512)
    if agent != "claude-code" or not directory.startswith("/"):
        directory = ""
    name = read_people(home).get(me["id"])
    path = sign_in_file_of(home, agent, directory)
    entry = {"personId": me["id"], "name": name, "startedAt": now_ms(), "fileAt": mtime_ms(path) if path is not None else None}
    if directory:
        entry["dir"] = directory
    lock = sign_in_lock(home)
    try:
        def start(state):
            state["pending"][agent] = entry
            return True

        rewrite_sign_ins(home, start)
    finally:
        lock.close()
    return {"agent": agent, "startedAt": entry["startedAt"]}


# 问那台电脑上的 Claude Code 它认哪些模型：只写一行 list_models 控制请求就关 stdin，不发任何用户消息（不会有模型请求）；
# 等到那一条的 control_response 或 20 秒，然后连同它起的子进程一起杀掉。回的是那一行原样（客户端再按不可信的解析），
# 没等到时 response 为 None、reason 说为什么

LIST_MODELS_TIMEOUT_SEC = 20
LIST_MODELS_MAX_BYTES = 4 << 20


def cmd_claude_models(args):
    home = os.path.expanduser("~")
    configured = clean_str(args.get("claudePath"), 512)
    claude = configured if configured.startswith("/") and first_executable([configured]) else claude_for_run(home)
    if not claude:
        raise HelperError("not-found", "claude not found")
    env = dict(os.environ)
    env["PATH"] = path_with_system_dirs(env.get("PATH", ""))
    directory = clean_str(args.get("claudeConfigDir"), 512)
    if directory.startswith("/"):
        env["CLAUDE_CONFIG_DIR"] = directory
    # 登录不是 usable 时绝不起它：拿着不能用的登录起 Claude Code 清空过一份凭据
    login = directory if directory.startswith("/") else os.path.join(home, ".claude")
    if login_dir_state(login, now_ms())["state"] != "usable":
        return {"response": None, "reason": "not-usable"}
    request_id = "orbita-models-" + uuid.uuid4().hex[:16]
    line = json.dumps({"type": "control_request", "request_id": request_id, "request": {"subtype": "list_models"}}) + "\n"
    try:
        proc = subprocess.Popen(
            [claude, "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, cwd=home, env=env, start_new_session=True,
        )
    except OSError as error:
        raise HelperError("not-found", type(error).__name__)
    found = None
    reason = "exit"
    try:
        try:
            proc.stdin.write(line.encode("utf-8"))
            proc.stdin.close()
        except OSError:
            pass
        fd = proc.stdout.fileno()
        wait = args.get("timeoutSec")
        wait = min(LIST_MODELS_TIMEOUT_SEC, wait) if is_count(wait) and wait >= 1 else LIST_MODELS_TIMEOUT_SEC
        deadline = time.time() + wait
        buffer = b""
        total = 0
        while found is None:
            left = deadline - time.time()
            if left <= 0:
                reason = "timeout"
                break
            ready, _, _ = select.select([fd], [], [], left)
            if not ready:
                continue
            chunk = os.read(fd, 65536)
            if not chunk:
                reason = "exit"
                break
            total += len(chunk)
            if total > LIST_MODELS_MAX_BYTES:
                reason = "too-large"
                break
            buffer += chunk
            while found is None and b"\n" in buffer:
                raw, buffer = buffer.split(b"\n", 1)
                try:
                    message = json.loads(raw.decode("utf-8", "replace"))
                except ValueError:
                    continue
                if not isinstance(message, dict) or message.get("type") != "control_response":
                    continue
                response = message.get("response")
                answered = response.get("request_id") if isinstance(response, dict) else None
                if answered == request_id or message.get("request_id") == request_id:
                    found = message
                    reason = "answered"
    finally:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except OSError:
            pass
        try:
            proc.wait(timeout=5)
        except Exception:
            pass
    return {"response": found, "reason": reason}


# 客户端校验过，这里再按同一条校验一遍（过了 ssh 边界都当不可信）：带选项前缀、私钥、多行、控制字符一律拒。
# 只追加、不重写不重排，flock 串行；已经有这把钥（按「类型 本体」比）就什么都不写。末尾没有换行先补一个。
# 只用默认的 ~/.ssh/authorized_keys（sshd 的 AuthorizedKeysFile 改过的不管）

PUBLIC_KEY_FIELDS = {
    "ssh-ed25519": 2,
    "ssh-rsa": 3,
    "ecdsa-sha2-nistp256": 3,
    "ecdsa-sha2-nistp384": 3,
    "ecdsa-sha2-nistp521": 3,
    "sk-ssh-ed25519@openssh.com": 3,
    "sk-ecdsa-sha2-nistp256@openssh.com": 4,
}
SAFE_KEY_COMMENT_RE = re.compile(r"^[A-Za-z0-9@._+=:,-]+(?: [A-Za-z0-9@._+=:,-]+)*$")
KEY_BODY_RE = re.compile(r"^[A-Za-z0-9+/]+={0,2}$")
MAX_PUBLIC_KEY = 16384
MAX_KEY_COMMENT = 100
MAX_AUTHORIZED_KEYS_BYTES = 1048576


def key_fields(blob):
    # SSH 线格式：一串「4 字节大端长度 + 内容」；残缺回 None
    fields = []
    at = 0
    while at < len(blob):
        if at + 4 > len(blob):
            return None
        length = int.from_bytes(blob[at:at + 4], "big")
        at += 4
        if at + length > len(blob):
            return None
        fields.append(blob[at:at + length])
        at += length
    return fields


def clean_public_key(value):
    if not isinstance(value, str) or len(value) > MAX_PUBLIC_KEY:
        return None
    if any(ord(ch) < 0x20 or 0x7F <= ord(ch) <= 0x9F for ch in value):
        return None
    if "PRIVATE KEY" in value or "PuTTY-User-Key-File" in value:
        return None
    parts = value.split(" ")
    if len(parts) < 2:
        return None
    key_type, body = parts[0], parts[1]
    if key_type not in PUBLIC_KEY_FIELDS:
        return None
    if len(body) < 16 or len(body) % 4 != 0 or KEY_BODY_RE.match(body) is None:
        return None
    try:
        blob = base64.b64decode(body, validate=True)
    except (binascii.Error, ValueError):
        return None
    fields = key_fields(blob)
    if fields is None or len(fields) != PUBLIC_KEY_FIELDS[key_type] or fields[0] != key_type.encode("ascii"):
        return None
    if key_type == "ssh-ed25519" and len(fields[1]) != 32:
        return None
    if len(parts) > 2:
        comment = " ".join(parts[2:])
        if len(comment) > MAX_KEY_COMMENT or SAFE_KEY_COMMENT_RE.match(comment) is None:
            return None
    return key_type, body, value


def authorized_has(content, key_type, body):
    pattern = re.compile(r"(^|\s)" + re.escape(key_type) + r"\s+" + re.escape(body) + r"(\s|$)")
    for line in content.split("\n"):
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if pattern.search(stripped) is not None:
            return True
    return False


def cmd_authorize_key(args):
    parsed = clean_public_key(args.get("key"))
    if parsed is None:
        raise HelperError("invalid", "key must be a single OpenSSH public key line without options")
    key_type, body, line = parsed
    return {"added": append_authorized(os.path.expanduser("~"), key_type, body, line)}


def append_authorized(home, key_type, body, line):
    # line 由调用方拼好、校验过（ASCII、一行）；已经有 (类型, 本体) 这把钥就什么都不写，回 False
    ssh_dir = os.path.join(home, ".ssh")
    if not os.path.lexists(ssh_dir):
        os.mkdir(ssh_dir, 0o700)
        os.chmod(ssh_dir, 0o700)
    elif not os.path.isdir(ssh_dir):
        raise HelperError("invalid", "~/.ssh is not a directory")
    path = os.path.join(ssh_dir, "authorized_keys")
    while True:
        created = False
        try:
            fd = os.open(path, os.O_RDWR | os.O_APPEND | os.O_CREAT | os.O_EXCL, 0o600)
            created = True
        except FileExistsError:
            try:
                fd = os.open(path, os.O_RDWR | os.O_APPEND)
            except PermissionError:
                # 只读的 authorized_keys（0400）是正当的设置：钥已经在就没什么要写，不在才算写不进去
                if authorized_has(read_authorized_keys(home).decode("utf-8", "replace"), key_type, body):
                    return False
                raise
        if created:
            os.fchmod(fd, 0o600)
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            os.close(fd)
            raise HelperError("invalid", "~/.ssh/authorized_keys is not a regular file")
        fcntl.flock(fd, fcntl.LOCK_EX)
        # 等锁的时候 person-remove 可能把文件原子替换掉了：追加到旧的那份等于没加，换新的那份重来
        try:
            same = os.stat(path).st_ino == os.fstat(fd).st_ino
        except FileNotFoundError:
            same = False
        if same:
            break
        os.close(fd)
    try:
        size = os.fstat(fd).st_size
        if size > MAX_AUTHORIZED_KEYS_BYTES:
            raise HelperError("invalid", "~/.ssh/authorized_keys is too large")
        content = os.pread(fd, size, 0) if size > 0 else b""
        if authorized_has(content.decode("utf-8", "replace"), key_type, body):
            return False
        prefix = b"\n" if content and not content.endswith(b"\n") else b""
        write_all(fd, prefix + (line + "\n").encode("ascii"))
        if UNDO is not None:
            UNDO.steps.append({"kind": "keys", "removed": [], "added": [line.encode("ascii")]})
        return True
    finally:
        os.close(fd)


# sshd 的主机公钥（/etc/ssh/ssh_host_*_key.pub）的 SHA256 指纹，按 OpenSSH 新客户端默认会选的顺序排：ed25519 → ecdsa → rsa。
# sshd_config 里 HostKey 指到别处的不管（读不到就是空，邀请消息里不写指纹）

SSH_HOST_KEY_DIR = "/etc/ssh"
HOST_KEY_ORDER = ["ssh-ed25519", "ecdsa-sha2-nistp256", "ecdsa-sha2-nistp384", "ecdsa-sha2-nistp521", "ssh-rsa"]


def cmd_host_keys(args):
    found = {}
    try:
        names = sorted(os.listdir(SSH_HOST_KEY_DIR))
    except OSError:
        names = []
    for name in names:
        if not (name.startswith("ssh_host_") and name.endswith("_key.pub")):
            continue
        try:
            with open(os.path.join(SSH_HOST_KEY_DIR, name), "rb") as handle:
                raw = handle.read(MAX_PUBLIC_KEY + 1)
        except OSError:
            continue
        parts = raw.decode("ascii", "replace").strip().split()
        if len(raw) > MAX_PUBLIC_KEY or len(parts) < 2:
            continue
        parsed = clean_public_key(parts[0] + " " + parts[1])
        if parsed is None or parsed[0] not in HOST_KEY_ORDER or parsed[0] in found:
            continue
        digest = base64.b64encode(hashlib.sha256(base64.b64decode(parsed[1])).digest()).decode("ascii").rstrip("=")
        found[parsed[0]] = ("SHA256:" + digest, parsed[0] + " " + parsed[1])
    return {"keys": [{"type": key_type, "fingerprint": found[key_type][0], "key": found[key_type][1]} for key_type in HOST_KEY_ORDER if key_type in found]}


# ~/.orbita-shared/route.json = {"route": {"kind": "direct" | "tailscale" | "relay", "address": "<同事用的 ssh 地址>",
#   "relay": {"host", "port", "account"}（只有 relay）, "setBy": "<id>", "updatedAt": ms}}。单独一个文件：名册怎么改都碰不到它。
# 这些值会被拼进给人复制的命令：读写两头都按同一份白名单收（与客户端 shared/remote-setup.ts 一致），读到不合格的当没定。
# relay 的地址是 <这个账号的登录名>@<中转站>:<端口>：同事连中转站的那个端口，登录的还是这个账号。

ROUTE_KINDS = ("direct", "tailscale", "relay")
RELAY_HOST_RE = re.compile(r"^(?!-)[A-Za-z0-9.-]{1,253}\Z")
RELAY_ACCOUNT_RE = re.compile(r"^[a-z_][a-z0-9_-]{0,31}\Z")
LOGIN_NAME_RE = re.compile(r"^[A-Za-z0-9._-]{1,64}\Z")
SSH_FORBIDDEN_RE = re.compile(r"[\s;|&<>" + "\x60" + r"$(){}\[\]\\'\"*?~#]")


def is_port(value):
    return isinstance(value, int) and not isinstance(value, bool) and 1 <= value <= 65535


def is_ssh_address(value):
    # 同客户端 parseSshAddress：非空、至多 255、不以 - 开头、没有空白与 shell 元字符、至多一个 @；恰好一个冒号时冒号后是 1–65535
    if not isinstance(value, str) or value == "" or len(value) > 255 or value.strip() != value or value.startswith("-"):
        return False
    if SSH_FORBIDDEN_RE.search(value) is not None:
        return False
    parts = value.split("@")
    if len(parts) > 2 or any(part == "" for part in parts):
        return False
    rest = parts[-1]
    if rest.count(":") != 1:
        return True
    host, port_text = rest.split(":")
    if host == "" or re.match(r"^[0-9]{1,5}\Z", port_text) is None:
        return False
    return 1 <= int(port_text) <= 65535


def clean_relay(raw):
    if not isinstance(raw, dict):
        return None
    host = raw.get("host")
    port = raw.get("port")
    account = raw.get("account")
    if not isinstance(host, str) or RELAY_HOST_RE.match(host) is None:
        return None
    if not is_port(port) or not isinstance(account, str) or RELAY_ACCOUNT_RE.match(account) is None:
        return None
    return {"host": host, "port": port, "account": account}


def clean_route(raw):
    if not isinstance(raw, dict) or raw.get("kind") not in ROUTE_KINDS or not is_ssh_address(raw.get("address")):
        return None
    route = {"kind": raw["kind"], "address": raw["address"]}
    if raw["kind"] == "relay":
        relay = clean_relay(raw.get("relay"))
        if relay is None:
            return None
        route["relay"] = relay
    return route


def route_path(home):
    return os.path.join(shared_dir(home), "route.json")


def read_route(home):
    try:
        with open(route_path(home), "r", encoding="utf-8") as handle:
            raw = json.load(handle)
    except (OSError, ValueError):
        return None
    return clean_route(raw.get("route")) if isinstance(raw, dict) else None


def login_name():
    try:
        return pwd.getpwuid(os.getuid()).pw_name
    except (KeyError, OSError):
        return ""


def requested_route(raw, what):
    if not isinstance(raw, dict) or raw.get("kind") not in ROUTE_KINDS:
        raise HelperError("invalid", what + ".kind must be direct, tailscale or relay")
    if raw["kind"] == "relay":
        relay = clean_relay(raw.get("relay"))
        if relay is None:
            raise HelperError("invalid", "relay needs a host, a port 1-65535 and an account name")
        user = login_name()
        if LOGIN_NAME_RE.match(user) is None:
            raise HelperError("invalid", "this account's login name cannot be written into an address")
        return {"kind": "relay", "address": user + "@" + relay["host"] + ":" + str(relay["port"]), "relay": relay}
    if not is_ssh_address(raw.get("address")):
        raise HelperError("invalid", "address must be host, user@host or user@host:port")
    return {"kind": raw["kind"], "address": raw["address"]}


def write_shared_json(path, value):
    # 整份写一个只有这个助手认得全的记录（团队记录、线路）。team_locked 里它是最后一笔：它失败时 team.json 没换，不用撤
    write_json_file(path, value)


def manager_identity(home, args):
    me = require_identity(home, args)
    entries = read_entries_raw(home, "people")
    assign_manager_if_none(entries)
    require_manager(entries, me["id"])
    return me


def route_lock(home):
    ensure_dir0700(shared_dir(home))
    lock = os.fdopen(os.open(os.path.join(shared_dir(home), "route.lock"), os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600), "a", encoding="utf-8")
    fcntl.flock(lock.fileno(), fcntl.LOCK_EX)
    return lock


def stored_route(route, me_id):
    stored = dict(route)
    stored["setBy"] = me_id
    stored["updatedAt"] = int(time.time() * 1000)
    return stored


def cmd_route_set(args):
    home = os.path.expanduser("~")
    me = require_identity(home, args)
    route = requested_route(args.get("route"), "route")
    entries = read_entries_raw(home, "people")
    assign_manager_if_none(entries)
    require_manager(entries, me["id"])
    with route_lock(home) as lock:
        # 管理员亲手设第一条线路：读不出的 route.json 由这一下换掉（这是修它的出路）；读得出就留着别的顶层键
        try:
            whole = read_object_strict(route_path(home), "route.json")
        except HelperError:
            whole = {}
        rewrite_object(route_path(home), whole, lambda raw: (dict(raw, route=stored_route(route, me["id"])), None))
        fcntl.flock(lock.fileno(), fcntl.LOCK_UN)
    return {"route": route}


# 第一条线路只在 route.json：旧版助手、旧版 Orbita 只读它。读的时候按地址去重：旧版 route-set 可能把第一条改成 lines.json 里已有的一条。

MAX_LINES = 8


def address_key(address):
    # 与客户端 lineAddressKey 同一口径
    parts = address.split("@")
    user = parts[0] if len(parts) == 2 else ""
    host = parts[-1]
    port = 22
    if host.count(":") == 1:
        host, port_text = host.split(":")
        port = int(port_text)
    host = host.lower()
    if host.endswith("."):
        host = host[:-1]
    if ":" in host:
        try:
            host = ":".join(format(int(group, 16), "x") for group in ipaddress.IPv6Address(host).exploded.split(":"))
        except ValueError:
            pass
    return user + "@" + host + ":" + str(port)


def lines_path(home):
    return os.path.join(shared_dir(home), "lines.json")


def line_entry_ok(entry):
    return clean_route(entry) is not None


def line_key(entry):
    return address_key(clean_route(entry)["address"])


def read_extra_entries(home):
    try:
        with open(lines_path(home), "r", encoding="utf-8") as handle:
            raw = json.load(handle)
    except (OSError, ValueError):
        return []
    items = raw.get("lines") if isinstance(raw, dict) else None
    out = []
    for item in items if isinstance(items, list) else []:
        line = clean_route(item)
        if line is None:
            continue
        added_by = item.get("addedBy")
        added_at = item.get("addedAt")
        line["addedBy"] = added_by if isinstance(added_by, str) and PERSON_ID_RE.match(added_by) is not None else ""
        line["addedAt"] = added_at if isinstance(added_at, int) and not isinstance(added_at, bool) and added_at >= 0 else 0
        out.append(line)
    return out


def read_lines(home):
    first = read_route(home)
    if first is None:
        return []
    out = [first]
    seen = {address_key(first["address"])}
    for entry in read_extra_entries(home):
        key = address_key(entry["address"])
        if key in seen:
            continue
        seen.add(key)
        out.append(clean_route(entry))
        if len(out) >= MAX_LINES:
            break
    return out


def cmd_line_add(args):
    home = os.path.expanduser("~")
    me = manager_identity(home, args)
    line = requested_route(args.get("line"), "line")
    with route_lock(home) as lock:
        current = read_lines(home)
        key = address_key(line["address"])
        if any(address_key(each["address"]) == key for each in current):
            raise HelperError("duplicate", "this linked computer already has a line at " + line["address"])
        if len(current) >= MAX_LINES:
            raise HelperError("too-many", "a linked computer keeps at most " + str(MAX_LINES) + " lines")
        def first(raw):
            if clean_route(raw.get("route")) is not None:
                return None, False
            raw["route"] = stored_route(line, me["id"])
            return raw, True

        if not rewrite_object(route_path(home), read_object_strict(route_path(home), "route.json"), first):
            def add(entries):
                added = dict(line)
                added["addedBy"] = me["id"]
                added["addedAt"] = int(time.time() * 1000)
                return [entry for entry in entries if line_key(entry) != key] + [added], None

            rewrite_entries(lines_path(home), "lines", "lines.json", add, understood=line_entry_ok)
        fcntl.flock(lock.fileno(), fcntl.LOCK_UN)
    return {"lines": read_lines(home)}


def cmd_line_remove(args):
    home = os.path.expanduser("~")
    me = manager_identity(home, args)
    address = args.get("address")
    if not is_ssh_address(address):
        raise HelperError("invalid", "address must be host, user@host or user@host:port")
    key = address_key(address)
    with route_lock(home) as lock:
        current = read_lines(home)
        if not any(address_key(each["address"]) == key for each in current):
            raise HelperError("no-line", "this linked computer has no line at " + address)
        if len(current) == 1:
            raise HelperError("last-line", "a linked computer always keeps its first line")
        first_key = address_key(current[0]["address"])
        gone = {key, first_key}
        if key == first_key:
            raw = read_entries_at(lines_path(home), "lines", "lines.json")
            extras = [entry for entry in (raw or {"lines": []})["lines"] if line_entry_ok(entry) and line_key(entry) not in gone]
            if not extras:
                raise HelperError("last-line", "a linked computer always keeps its first line")
            promoted = clean_route(extras[0])
            gone.add(line_key(extras[0]))
            # 先写第一条：中途断了，两个文件里各有一份同一个地址，读的时候去重
            rewrite_object(route_path(home), read_object_strict(route_path(home), "route.json"),
                           lambda whole: (dict(whole, route=stored_route(promoted, me["id"])), None))
        rewrite_entries(lines_path(home), "lines", "lines.json", lambda entries: ([entry for entry in entries if line_key(entry) not in gone], None),
                        understood=line_entry_ok)
        fcntl.flock(lock.fileno(), fcntl.LOCK_UN)
    return {"lines": read_lines(home)}


# 转发钥匙已有就从不覆盖：中转站那头认的是它的公钥，盖掉就连不上了；私钥本脚本不读、不回。
# 服务文件与给人复制的那份（relayTunnelFull）逐字节相同，手装过的才认得成同一个服务。
# 经中转站进来的连接在 sshd 看来来自本机，所以「还收不收密码」从这台自己问本机的 sshd（relay-auth，不认证），
# 和人当下走哪条线路无关。

RELAY_KEY_NAME = "orbita_relay"
RELAY_UNIT_NAME = "orbita-relay.service"
RELAY_SSH_BIN = "/usr/bin/ssh"
# 起来之后稳住这么久才算连上：认证失败、端口被占时 ssh 一两秒内就退出（ExitOnForwardFailure）
RELAY_SETTLE_SEC = 5
RELAY_WAIT_SEC = 12
RELAY_DETAIL_MAX = 300
MAX_UNIT_BYTES = 65536
RELAY_FORWARD_RE = re.compile(r"^(?:0\.0\.0\.0:)?([0-9]{1,5}):localhost:([0-9]{1,5})\Z")
RELAY_NOISE_RE = re.compile(r"^(?:orbita-relay\.service: |Started |Starting |Stopped |Stopping |Scheduled restart|Failed to start |Orbita relay forward)")


def relay_key_path(home):
    return os.path.join(home, ".ssh", RELAY_KEY_NAME)


def relay_unit_path(home):
    return os.path.join(home, ".config", "systemd", "user", RELAY_UNIT_NAME)


def relay_lock(home):
    ensure_dir0700(shared_dir(home))
    lock = os.fdopen(os.open(os.path.join(shared_dir(home), "relay.lock"), os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600), "a", encoding="utf-8")
    fcntl.flock(lock.fileno(), fcntl.LOCK_EX)
    return lock


def relay_env():
    # 经 ssh 进来的非交互会话有时没有 XDG_RUNTIME_DIR，systemctl --user 就找不到用户实例
    env = dict(os.environ)
    if not env.get("XDG_RUNTIME_DIR"):
        runtime = "/run/user/" + str(os.getuid())
        if os.path.isdir(runtime):
            env["XDG_RUNTIME_DIR"] = runtime
    return env


def relay_run(argv, timeout):
    try:
        done = subprocess.run(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout, env=relay_env())
    except subprocess.TimeoutExpired:
        return 124, "", argv[0] + " timed out"
    except OSError as error:
        return 127, "", type(error).__name__
    return done.returncode, done.stdout.decode("utf-8", "replace"), done.stderr.decode("utf-8", "replace")


def relay_text(value):
    cleaned = "".join(ch if ch == "\n" or (ord(ch) >= 0x20 and not 0x7F <= ord(ch) <= 0x9F) else " " for ch in value)
    return cleaned.strip()[:RELAY_DETAIL_MAX]


def relay_public_line(path):
    raw = None
    try:
        with open(path + ".pub", "rb") as handle:
            raw = handle.read(MAX_PUBLIC_KEY + 1)
    except OSError:
        raw = None
    if raw is None:
        keygen = shutil.which("ssh-keygen")
        if keygen is None:
            raise HelperError("failed", "ssh-keygen is not installed on this linked computer")
        code, out, err = relay_run([keygen, "-y", "-f", path], 20)
        if code != 0:
            raise HelperError("failed", "could not read the public half of ~/.ssh/" + RELAY_KEY_NAME + ": " + relay_text(err))
        raw = out.encode("utf-8", "replace")
    if len(raw) > MAX_PUBLIC_KEY:
        raise HelperError("failed", "~/.ssh/" + RELAY_KEY_NAME + ".pub is too long for one public key")
    lines = [line.strip() for line in raw.decode("ascii", "replace").split("\n") if line.strip() != ""]
    parsed = clean_public_key(lines[0]) if len(lines) == 1 else None
    if parsed is None and len(lines) == 1 and len(lines[0].split()) >= 2:
        parsed = clean_public_key(" ".join(lines[0].split()[:2]))
    if parsed is None:
        raise HelperError("failed", "~/.ssh/" + RELAY_KEY_NAME + ".pub is not one public key line")
    return parsed[2]


def cmd_relay_key(args):
    home = os.path.expanduser("~")
    manager_identity(home, args)
    path = relay_key_path(home)
    ssh_dir = os.path.dirname(path)
    with relay_lock(home) as lock:
        if os.path.lexists(path):
            line = relay_public_line(path)
            fcntl.flock(lock.fileno(), fcntl.LOCK_UN)
            return {"publicKey": line, "created": False}
        if os.path.lexists(path + ".pub"):
            raise HelperError("conflict", "~/.ssh/" + RELAY_KEY_NAME + ".pub exists without its private key; Orbita leaves it alone")
        keygen = shutil.which("ssh-keygen")
        if keygen is None:
            raise HelperError("failed", "ssh-keygen is not installed on this linked computer")
        if not os.path.lexists(ssh_dir):
            os.mkdir(ssh_dir, 0o700)
            os.chmod(ssh_dir, 0o700)
        elif not os.path.isdir(ssh_dir):
            raise HelperError("invalid", "~/.ssh is not a directory")
        code, _out, err = relay_run([keygen, "-q", "-t", "ed25519", "-N", "", "-C", "orbita-relay", "-f", path], 60)
        if code != 0 or not os.path.lexists(path):
            raise HelperError("failed", "ssh-keygen failed: " + relay_text(err))
        line = relay_public_line(path)
        fcntl.flock(lock.fileno(), fcntl.LOCK_UN)
    return {"publicKey": line, "created": True}


def relay_target_arg(args):
    relay = clean_relay(args.get("relay"))
    relay_ssh_port = args.get("relaySshPort")
    sshd_port = args.get("sshdPort")
    if relay is None or not is_port(relay_ssh_port) or not is_port(sshd_port):
        raise HelperError("invalid", "relay needs a host, a port, an account, the relay's ssh port and this computer's sshd port")
    return {"relay": relay, "relaySshPort": relay_ssh_port, "sshdPort": sshd_port}


def relay_unit_text(target):
    relay = target["relay"]
    args = [
        "-N -R 0.0.0.0:" + str(relay["port"]) + ":localhost:" + str(target["sshdPort"]),
        "-i %h/.ssh/" + RELAY_KEY_NAME + " -o IdentitiesOnly=yes",
        "-o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3",
        "-o StrictHostKeyChecking=accept-new",
    ]
    if target["relaySshPort"] != 22:
        args.append("-p " + str(target["relaySshPort"]))
    args.append(relay["account"] + "@" + relay["host"])
    lines = [
        "[Unit]",
        "Description=Orbita relay forward",
        "After=network-online.target",
        "",
        "[Service]",
        "ExecStart=" + RELAY_SSH_BIN + " " + " ".join(args),
        "Restart=always",
        "RestartSec=10",
        "",
        "[Install]",
        "WantedBy=default.target",
    ]
    return "\n".join(lines) + "\n"


def read_unit(home):
    fd, problem = open_regular(relay_unit_path(home))
    if fd is None:
        return None if problem == "missing" else ""
    try:
        with os.fdopen(fd, "rb") as handle:
            raw = handle.read(MAX_UNIT_BYTES + 1)
    except OSError:
        return ""
    return raw.decode("utf-8", "replace") if len(raw) <= MAX_UNIT_BYTES else ""


def unit_target(text):
    # 别人改过、读不出指向哪里的回 None，照样当这个服务
    execs = [line.strip() for line in text.split("\n") if line.strip().startswith("ExecStart=")]
    if len(execs) != 1:
        return None
    parts = execs[0][len("ExecStart="):].split()
    if len(parts) < 2 or os.path.basename(parts[0]) != "ssh":
        return None
    forward = None
    relay_ssh_port = 22
    index = 1
    while index < len(parts) - 1:
        if parts[index] == "-R":
            forward = RELAY_FORWARD_RE.match(parts[index + 1])
            index += 2
        elif parts[index] == "-p":
            if re.match(r"^[0-9]{1,5}\Z", parts[index + 1]) is None:
                return None
            relay_ssh_port = int(parts[index + 1])
            index += 2
        else:
            index += 1
    destination = parts[-1].split("@")
    if forward is None or len(destination) != 2:
        return None
    relay = clean_relay({"host": destination[1], "port": int(forward.group(1)), "account": destination[0]})
    sshd_port = int(forward.group(2))
    if relay is None or not is_port(relay_ssh_port) or not is_port(sshd_port):
        return None
    return {"relay": relay, "relaySshPort": relay_ssh_port, "sshdPort": sshd_port}


def relay_support():
    if this_os() != "linux":
        return {"state": "unsupported", "reason": "not-linux", "detail": "the always-on forward is only installed on Linux"}
    systemctl = shutil.which("systemctl")
    if systemctl is None:
        return {"state": "unsupported", "reason": "no-systemd", "detail": "systemctl is not installed on this linked computer"}
    code, _out, err = relay_run([systemctl, "--user", "show-environment"], 10)
    if code != 0:
        return {"state": "unsupported", "reason": "no-user-manager", "detail": relay_text(err) or "systemctl --user is not available"}
    if not os.path.isfile(RELAY_SSH_BIN):
        return {"state": "unsupported", "reason": "no-ssh", "detail": RELAY_SSH_BIN + " is missing"}
    return None


def relay_linger(enable):
    loginctl = shutil.which("loginctl")
    user = login_name()
    if loginctl is None or LOGIN_NAME_RE.match(user) is None:
        return None
    code, out, _err = relay_run([loginctl, "show-user", user, "-p", "Linger", "--value"], 10)
    if code == 0 and out.strip() == "yes":
        return True
    if enable:
        relay_run([loginctl, "enable-linger", user], 20)
        code, out, _err = relay_run([loginctl, "show-user", user, "-p", "Linger", "--value"], 10)
        if code == 0 and out.strip() == "yes":
            return True
    return False if code == 0 and out.strip() == "no" else None


def relay_props(systemctl):
    _code, out, _err = relay_run([systemctl, "--user", "show", RELAY_UNIT_NAME, "-p", "ActiveState", "-p", "SubState", "-p", "ExecMainStartTimestampMonotonic"], 10)
    props = {}
    for line in out.split("\n"):
        if "=" in line:
            key, value = line.split("=", 1)
            props[key.strip()] = value.strip()
    return props


def relay_verdict(props):
    if props.get("ActiveState") == "active" and props.get("SubState") == "running":
        started = props.get("ExecMainStartTimestampMonotonic", "")
        started_us = int(started) if re.match(r"^[0-9]{1,20}\Z", started) else 0
        if started_us <= 0 or time.monotonic() * 1000000 - started_us >= RELAY_SETTLE_SEC * 1000000:
            return "running"
        return "settling"
    return "down"


def relay_last_error(props):
    journalctl = shutil.which("journalctl")
    found = []
    if journalctl is not None:
        code, out, _err = relay_run([journalctl, "--user", "-u", RELAY_UNIT_NAME, "-n", "30", "--no-pager", "-o", "cat"], 10)
        if code == 0:
            found = [line.strip() for line in out.split("\n") if line.strip() != "" and RELAY_NOISE_RE.match(line.strip()) is None]
    if found:
        return relay_text("\n".join(found[-2:]))
    return relay_text(RELAY_UNIT_NAME + " is " + (props.get("ActiveState") or "unknown") + " (" + (props.get("SubState") or "unknown") + ")")


def relay_report(home):
    unsupported = relay_support()
    if unsupported is not None:
        return unsupported
    text = read_unit(home)
    if text is None:
        return {"state": "absent"}
    target = unit_target(text)
    systemctl = shutil.which("systemctl")
    deadline = time.monotonic() + RELAY_WAIT_SEC
    while True:
        props = relay_props(systemctl)
        verdict = relay_verdict(props)
        if verdict != "settling" or time.monotonic() >= deadline:
            break
        time.sleep(0.5)
    at_boot = relay_linger(False)
    if verdict == "running":
        return {"state": "running", "target": target, "atBoot": at_boot}
    detail = "still connecting" if verdict == "settling" else relay_last_error(props)
    return {"state": "not-connected", "target": target, "atBoot": at_boot, "detail": detail}


def write_unit(home, text):
    path = relay_unit_path(home)
    os.makedirs(os.path.dirname(path), mode=0o755, exist_ok=True)
    write_bytes_atomic(path, text.encode("utf-8"), 0o644)


def relay_systemctl(systemctl, *argv):
    code, _out, err = relay_run([systemctl, "--user"] + list(argv), 30)
    if code != 0:
        raise HelperError("failed", "systemctl --user " + " ".join(argv) + ": " + relay_text(err))


RELAY_AUTH_SEC = 20


def cmd_relay_auth(args):
    # 用户的 ssh 配置与 known_hosts 都不读不写：只问登录方式，问完就断
    home = os.path.expanduser("~")
    require_identity(home, args)
    port = args.get("sshdPort")
    if not is_port(port):
        raise HelperError("invalid", "sshdPort must be a port")
    ssh = shutil.which("ssh")
    if ssh is None:
        raise HelperError("failed", "ssh is not installed on this linked computer")
    options = [
        "BatchMode=yes",
        "PreferredAuthentications=none",
        "StrictHostKeyChecking=no",
        "UserKnownHostsFile=/dev/null",
        "GlobalKnownHostsFile=/dev/null",
        "ConnectTimeout=10",
        "ControlMaster=no",
        "ControlPath=none",
        "ClearAllForwardings=yes",
        "LogLevel=ERROR",
    ]
    argv = [ssh, "-F", "/dev/null"]
    for option in options:
        argv += ["-o", option]
    argv += ["-T", "-p", str(port), "localhost", "true"]
    code, _out, err = relay_run(argv, RELAY_AUTH_SEC)
    return {"exit": code, "stderr": relay_text(err[-RELAY_DETAIL_MAX:])}


def cmd_relay_tunnel_install(args):
    home = os.path.expanduser("~")
    manager_identity(home, args)
    target = relay_target_arg(args)
    with relay_lock(home) as lock:
        unsupported = relay_support()
        if unsupported is not None:
            return {"changed": False, "tunnel": unsupported}
        if not os.path.lexists(relay_key_path(home)):
            raise HelperError("no-key", "~/.ssh/" + RELAY_KEY_NAME + " does not exist yet")
        systemctl = shutil.which("systemctl")
        want = relay_unit_text(target)
        rewrite = read_unit(home) != want
        changed = rewrite
        if rewrite:
            write_unit(home, want)
            relay_systemctl(systemctl, "daemon-reload")
        _code, enabled, _err = relay_run([systemctl, "--user", "is-enabled", RELAY_UNIT_NAME], 10)
        if enabled.strip() != "enabled":
            relay_systemctl(systemctl, "enable", RELAY_UNIT_NAME)
            changed = True
        if rewrite:
            relay_systemctl(systemctl, "restart", RELAY_UNIT_NAME)
        elif relay_props(systemctl).get("ActiveState", "") in ("inactive", "failed", ""):
            relay_systemctl(systemctl, "start", RELAY_UNIT_NAME)
            changed = True
        relay_linger(True)
        report = relay_report(home)
        fcntl.flock(lock.fileno(), fcntl.LOCK_UN)
    return {"changed": changed, "tunnel": report}


def cmd_relay_tunnel_status(args):
    home = os.path.expanduser("~")
    require_identity(home, args)
    return {"tunnel": relay_report(home)}


def cmd_relay_tunnel_remove(args):
    home = os.path.expanduser("~")
    manager_identity(home, args)
    match = args.get("relay")
    if match is not None:
        if not isinstance(match, dict) or not isinstance(match.get("host"), str) or RELAY_HOST_RE.match(match["host"]) is None or not is_port(match.get("port")):
            raise HelperError("invalid", "relay must be a host and a port")
    with relay_lock(home) as lock:
        text = read_unit(home)
        if text is None:
            return {"removed": False, "tunnel": {"state": "absent"}}
        target = unit_target(text)
        if match is not None and (target is None or target["relay"]["host"].lower() != match["host"].lower() or target["relay"]["port"] != match["port"]):
            return {"removed": False, "tunnel": relay_report(home)}
        systemctl = shutil.which("systemctl")
        if systemctl is None:
            return {"removed": False, "tunnel": relay_report(home)}
        relay_run([systemctl, "--user", "disable", "--now", RELAY_UNIT_NAME], 30)
        try:
            os.unlink(relay_unit_path(home))
        except FileNotFoundError:
            pass
        relay_run([systemctl, "--user", "daemon-reload"], 30)
        relay_run([systemctl, "--user", "reset-failed", RELAY_UNIT_NAME], 10)
        fcntl.flock(lock.fileno(), fcntl.LOCK_UN)
    return {"removed": True, "tunnel": {"state": "absent"}}

# ~/.orbita-shared/notes.jsonl：只追加、一行一条记录，在 notes.lock 下写，0600。写之前若末尾不是换行（上一次写到一半被 kill），
# 先补一个换行：半截行自成一行、读的时候当坏行跳过。四种记录：
#   {"v":1,"kind":"note","id":<16 位十六进制>,"ws":<共享工作区 id>,"from":<身份 id>,"to":<身份 id 或 "everyone">,
#    "text":<去过首尾空白的正文>,"about":<会话 UUID 或 null>,"at":<ms>}
#   {"v":1,"kind":"state","note":<id>,"state":"open"|"done","by":<身份 id>,"at":<ms>}
#   {"v":1,"kind":"retract","note":<id>,"by":<身份 id>,"at":<ms>}
#   {"v":1,"kind":"compacted","at":<ms>}：压缩后文件的第一行，说明更早的已经丢了
# note 可带 "anchor":{"turn","role","text","before","after"}（评论：写给 about 那条会话的主人）；老助手不认得照旧当普通留言；
#   锚不合格只丢锚、不丢留言。
# 评论成串（comment-post）：回复也是 kind=note，多 "thread":<第一条的 id> 与可选的 "re":<回的是哪一条>，锚抄第一条的，
#   写给会话主人（主人自己回复时写给第一条的作者）。老助手不认得 thread，把回复当成同一段话上的又一条评论。
#   "link":<关联 id> = about 是 mirrors/<link>/ 下的镜像会话，主人是 link.json 的 ownerId。
#   整串标完成 / 重新打开是 state 记录多 "thread":true：在这串里写过的人与第一条写给的人都能标，标了整串同一个状态；
#   老助手按老规矩只认第一条的作者与收件人标的，只改第一条。
# 删镜像副本（mirror-remove / mirror-unlink）时，先在锁里把写在那几条副本上的评论连同它们的状态 / 撤回记录从文件里删掉（改写整份），再删副本；
#   带 known 的删除先核对：要删的评论客户端都已经收回本机了（comment-collect），否则什么都不删。
# 读只读最后 NOTES_READ_BYTES，状态与撤回按同一条权限规矩再核一次（手写进文件的越权记录不生效）。
# 追加之后超过 NOTES_COMPACT_BYTES 就在锁里改写成最后 NOTES_READ_BYTES（compacted 行打头）：读者看到的不变。
# 记录里只有身份 id：客户端按名册现查（改名即变、被移除的人不署名）
# 留言是给人看的纯文本：本脚本没有任何命令把它交给 claude，客户端也不放进任何会话的上下文。

NOTES_READ_BYTES = 1048576
NOTES_COMPACT_BYTES = 4194304
NOTES_MAX_RETURNED = 300
MAX_NOTE_TEXT = 2000
NOTE_ID_RE = re.compile(r"^[0-9a-f]{16}$")
WS_ID_RE = re.compile(r"^ws-[0-9a-f]{12}$")
# JavaScript String.prototype.trim 的那张表（空白 + 行终止符 + BOM）：客户端按 trim 之后算长度，这里按同一张表 strip
JS_TRIM = "".join(chr(code) for code in [0x09, 0x0A, 0x0B, 0x0C, 0x0D, 0x20, 0xA0, 0x1680] + list(range(0x2000, 0x200B)) + [0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF])


def clean_note_text(value):
    # 与客户端 noteTextProblem 同一条：去首尾空白后 1–2000 个码点；换行、制表符以外的控制字符、落单的代理项、改写方向的控制符一律拒
    if not isinstance(value, str):
        return None
    text = value.strip(JS_TRIM)
    if not text:
        return None
    for ch in text:
        if (unicodedata.category(ch) in ("Cc", "Cs") and ch not in "\t\n") or ch in BIDI_CONTROLS:
            return None
    if len(text) > MAX_NOTE_TEXT:
        return None
    return text


MAX_ANCHOR_TEXT = 1000
MAX_ANCHOR_CONTEXT = 40
MAX_ANCHOR_TURN = 100000


def anchor_string(value, limit, required):
    if not isinstance(value, str) or len(value) > limit:
        return False
    if required and not value.strip(JS_TRIM):
        return False
    for ch in value:
        if (unicodedata.category(ch) in ("Cc", "Cs") and ch not in "\t\n") or ch in BIDI_CONTROLS:
            return False
    return True


def clean_note_anchor(value):
    # 与客户端 isNoteAnchor 同一条规矩，改一边要改另一边
    if not isinstance(value, dict):
        return None
    turn = value.get("turn")
    role = value.get("role")
    if not isinstance(turn, int) or isinstance(turn, bool) or turn < 1 or turn > MAX_ANCHOR_TURN or role not in ("user", "assistant"):
        return None
    text = value.get("text")
    before = value.get("before")
    after = value.get("after")
    if not anchor_string(text, MAX_ANCHOR_TEXT, True) or not anchor_string(before, MAX_ANCHOR_CONTEXT, False) or not anchor_string(after, MAX_ANCHOR_CONTEXT, False):
        return None
    return {"turn": turn, "role": role, "text": text, "before": before, "after": after}


def notes_path(home):
    return os.path.join(shared_dir(home), "notes.jsonl")


def notes_sig(home):
    # 留言文件此刻的指纹：list 带着上次的来，没变就不重读、不重传（每 5 秒一次的同步只多一次 stat）
    try:
        st = os.stat(notes_path(home))
    except OSError:
        return "none"
    return str(st.st_ino) + ":" + str(st.st_size) + ":" + str(st.st_mtime_ns)


def note_may(note, who, action):
    # 撤回只有作者；标完成 / 重新打开是作者与收件人，写给所有人的谁都行（调用方已确认 who 在名册里）
    if action == "retract":
        return note["from"] == who
    return note["from"] == who or note["to"] == "everyone" or note["to"] == who


def is_person_id(value):
    return isinstance(value, str) and PERSON_ID_RE.match(value) is not None


def parse_note_record(obj):
    nid = obj.get("id")
    ws = obj.get("ws")
    sender = obj.get("from")
    to = obj.get("to")
    about = obj.get("about")
    at = obj.get("at")
    text = clean_note_text(obj.get("text"))
    if not isinstance(nid, str) or NOTE_ID_RE.match(nid) is None:
        return None
    if not isinstance(ws, str) or WS_ID_RE.match(ws) is None:
        return None
    if not is_person_id(sender) or (to != "everyone" and not is_person_id(to)):
        return None
    if (about is not None and not is_uuid(about)) or text is None or not is_count(at):
        return None
    note = {"id": nid, "ws": ws, "from": sender, "to": to, "text": text, "about": about, "at": at, "state": "open", "doneBy": None, "doneAt": None}
    anchor = clean_note_anchor(obj.get("anchor")) if "anchor" in obj else None
    if anchor is not None and about is not None and to != "everyone":
        note["anchor"] = anchor
    thread = obj.get("thread")
    if thread is not None:
        if not isinstance(thread, str) or NOTE_ID_RE.match(thread) is None or "anchor" not in note:
            return None
        note["thread"] = thread
        reply_to = obj.get("re")
        if isinstance(reply_to, str) and NOTE_ID_RE.match(reply_to) is not None:
            note["re"] = reply_to
    link = obj.get("link")
    if link is not None:
        if not isinstance(link, str) or LINK_ID_RE.match(link) is None or about is None:
            return None
        note["link"] = link
    return note


def thread_members(notes, tid):
    # 第一条（id 是它、不带 thread）与它的回复，时间从旧到新
    members = [n for n in notes.values() if (n["id"] == tid and "thread" not in n) or n.get("thread") == tid]
    return sorted(members, key=lambda n: (n["at"], 0 if "thread" not in n else 1))


def thread_may(members, who):
    return any(m["from"] == who or m["to"] == who for m in members)


def fold_notes(home, limit=NOTES_MAX_RETURNED, whole=False):
    # whole：从文件头读起。删副本时会把整份文件里写在副本上的评论都删掉，挪开、交回主人的也得是整份里的
    try:
        with open(notes_path(home), "rb") as handle:
            size = os.fstat(handle.fileno()).st_size
            start = 0 if whole else max(0, size - NOTES_READ_BYTES)
            # 从窗口前一个字节读起：它是换行，窗口恰好从行首开始，不多丢一行
            handle.seek(max(0, start - 1))
            data = handle.read(size - max(0, start - 1))
    except FileNotFoundError:
        # 指到不存在处的软链：在、读不出（据此要删评论的读法不当成一条都没有）
        if whole and not absent(notes_path(home)):
            raise unreadable_file("notes.jsonl")
        return [], False
    except OSError:
        if whole:
            raise unreadable_file("notes.jsonl")
        return [], False
    truncated = start > 0
    if start > 0:
        cut = data.find(b"\n")
        data = data[cut + 1:] if cut >= 0 else b""
    notes = {}
    for raw in data.split(b"\n"):
        raw = raw.strip()
        if not raw:
            continue
        try:
            obj = json.loads(raw.decode("utf-8"))
        except ValueError:
            continue
        if not isinstance(obj, dict):
            continue
        kind = obj.get("kind")
        if kind == "compacted":
            truncated = True
            continue
        if kind == "note":
            note = parse_note_record(obj)
            if note is not None and note["id"] not in notes:
                notes[note["id"]] = note
            continue
        nid = obj.get("note") if isinstance(obj.get("note"), str) else None
        by = obj.get("by")
        at = obj.get("at")
        if nid is None or not is_person_id(by) or not is_count(at):
            continue
        if kind == "state" and obj.get("thread") is True:
            members = thread_members(notes, nid)
            if obj.get("state") in ("open", "done") and members and thread_may(members, by):
                done = obj.get("state") == "done"
                for member in members:
                    member["state"] = obj.get("state")
                    member["doneBy"] = by if done else None
                    member["doneAt"] = at if done else None
            continue
        target = notes.get(nid)
        if target is None:
            continue
        if kind == "retract" and note_may(target, by, "retract"):
            del notes[target["id"]]
        elif kind == "state" and obj.get("state") in ("open", "done") and note_may(target, by, "state"):
            done = obj.get("state") == "done"
            target["state"] = obj.get("state")
            target["doneBy"] = by if done else None
            target["doneAt"] = at if done else None
    items = sorted(notes.values(), key=lambda item: item["at"], reverse=True)
    if limit is not None and len(items) > limit:
        items = items[:limit]
        truncated = True
    return items, truncated


def list_notes(home, known_sig, ws_ids):
    sig = notes_sig(home)
    if known_sig == sig:
        return {"sig": sig, "unchanged": True}
    items, truncated = fold_notes(home)
    return {"sig": sig, "items": [item for item in items if item["ws"] in ws_ids], "truncated": truncated}


def compact_notes(home):
    path = notes_path(home)
    with open(path, "rb") as handle:
        size = os.fstat(handle.fileno()).st_size
        handle.seek(max(0, size - NOTES_READ_BYTES - 1))
        data = handle.read()
    cut = data.find(b"\n")
    keep = data[cut + 1:] if cut >= 0 else b""
    header = (json.dumps({"v": 1, "kind": "compacted", "at": now_ms()}) + "\n").encode("utf-8")
    write_bytes_atomic(path, header + keep, 0o600)


def append_locked(home, records):
    # 调用方持着 notes.lock
    path = notes_path(home)
    line = b"".join((json.dumps(one, ensure_ascii=False) + "\n").encode("utf-8") for one in records)
    fd = open_record(path, os.O_WRONLY | os.O_APPEND, "notes.jsonl")
    try:
        size = os.fstat(fd).st_size
        if size > 0:
            with open(path, "rb") as check:
                check.seek(size - 1)
                if check.read(1) != b"\n":
                    line = b"\n" + line
        write_all(fd, line)
        os.fsync(fd)
        size = os.fstat(fd).st_size
    finally:
        os.close(fd)
    if size > NOTES_COMPACT_BYTES:
        compact_notes(home)


class NotesLock:
    def __init__(self, home):
        self.home = home
        self.handle = None

    def __enter__(self):
        ensure_dir0700(shared_dir(self.home))
        lockpath = os.path.join(shared_dir(self.home), "notes.lock")
        self.handle = os.fdopen(os.open(lockpath, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600), "a", encoding="utf-8")
        fcntl.flock(self.handle.fileno(), fcntl.LOCK_EX)
        return self

    def __exit__(self, *_exc):
        fcntl.flock(self.handle.fileno(), fcntl.LOCK_UN)
        self.handle.close()


def append_note_record(home, build):
    # 在锁里调，权限按锁里那一刻的折叠结果判：两个人同时撤回 / 标记，后到的看得见先到的
    with NotesLock(home):
        items, _ = fold_notes(home)
        record = build({item["id"]: item for item in items})
        if record is not None:
            append_locked(home, record if isinstance(record, list) else [record])
    return record


def require_note_id(args):
    nid = args.get("noteId")
    if not isinstance(nid, str) or NOTE_ID_RE.match(nid) is None:
        raise HelperError("invalid", "noteId must be 16 lowercase hex characters")
    return nid


def cmd_note_post(args):
    home = os.path.expanduser("~")
    ws = args.get("workspaceId")
    to = args.get("to")
    about = args.get("about")
    text = clean_note_text(args.get("text"))
    if not isinstance(ws, str) or WS_ID_RE.match(ws) is None:
        raise HelperError("invalid", "workspaceId must be ws- followed by 12 lowercase hex characters")
    if text is None:
        raise HelperError("invalid", "text must be 1-" + str(MAX_NOTE_TEXT) + " characters after trimming, with no control characters other than newline and tab")
    if about is not None and not is_uuid(about):
        raise HelperError("invalid", "about must be a session id or null")
    if to != "everyone" and not is_person_id(to):
        raise HelperError("invalid", "to must be a person id or everyone")
    me = require_identity(home, args)["id"]
    if to == me:
        raise HelperError("invalid", "a note cannot be addressed to its author")
    people = read_people(home)
    if to != "everyone" and to not in people:
        raise HelperError("unknown-recipient", "no such person on this linked computer")
    if ws not in set(entry["id"] for entry in read_workspaces(home)):
        raise HelperError("unknown-workspace", "no workspace with this id")
    if args.get("anchor") is not None:
        raise HelperError("invalid", "comments go through comment-post")

    def build(_notes):
        return {"v": 1, "kind": "note", "id": uuid.uuid4().hex[:16], "ws": ws, "from": me, "to": to, "text": text, "about": about, "at": now_ms()}

    record = append_note_record(home, build)
    return {"id": record["id"], "at": record["at"]}


def change_note(args, action, record_of):
    home = os.path.expanduser("~")
    nid = require_note_id(args)
    me = require_identity(home, args)["id"]

    def build(notes):
        note = notes.get(nid)
        if note is None:
            raise HelperError("not-found", "no such note (retracted, or older than what is kept)")
        if not note_may(note, me, action):
            raise HelperError("not-allowed", "only the author" + ("" if action == "retract" else " or the recipient") + " can do this")
        return record_of(note, me)

    append_note_record(home, build)
    return {"id": nid}


def cmd_note_mark(args):
    state = args.get("state")
    if state not in ("open", "done"):
        raise HelperError("invalid", "state must be open or done")
    return change_note(args, "state", lambda note, me: None if note["state"] == state else {"v": 1, "kind": "state", "note": note["id"], "state": state, "by": me, "at": now_ms()})


def cmd_note_retract(args):
    return change_note(args, "retract", lambda note, me: {"v": 1, "kind": "retract", "note": note["id"], "by": me, "at": now_ms()})


MAX_IMPORTED_COMMENTS = 500


def comment_owner(home, people, ws, about, link, me):
    # 会话主人：互联电脑上的会话按 owners.json（同 require_owner），镜像按 link.json 的 ownerId。
    # 别人写在镜像上时那条副本得在（看得见才写得了）；主人自己写的可以早于副本传上来，但副本删过（留着 .gone）就不行
    if link is None:
        owner = session_owners(home, people).get(about)
        return None if owner is None else owner["id"]
    directory = link_dir(home, link)
    data = read_link_strict(directory, link, "unreadable")
    if data is None or data.get("cloudWorkspaceId") != ws:
        return None
    owner = data.get("ownerId")
    if not is_person_id(owner) or owner not in people:
        return None
    if read_session_meta(directory, about) is None and (owner != me or not absent(session_path(directory, about, ".gone"))):
        return None
    return owner


def optional_link(args):
    link = args.get("link")
    if link is None:
        return None
    if not isinstance(link, str) or LINK_ID_RE.match(link) is None:
        raise HelperError("invalid", "link must be lk- followed by 16 lowercase hex characters")
    return link


def cmd_comment_post(args):
    home = os.path.expanduser("~")
    ws = args.get("workspaceId")
    about = args.get("about")
    text = clean_note_text(args.get("text"))
    link = optional_link(args)
    if not isinstance(ws, str) or WS_ID_RE.match(ws) is None:
        raise HelperError("invalid", "workspaceId must be ws- followed by 12 lowercase hex characters")
    if not is_uuid(about):
        raise HelperError("invalid", "about must be a session id")
    if text is None:
        raise HelperError("invalid", "text must be 1-" + str(MAX_NOTE_TEXT) + " characters after trimming, with no control characters other than newline and tab")
    thread = args.get("thread")
    reply_to = args.get("re")
    if (args.get("anchor") is None) == (thread is None):
        raise HelperError("invalid", "a comment carries either an anchor (a new thread) or a thread id (a reply)")
    if thread is not None and (not isinstance(thread, str) or NOTE_ID_RE.match(thread) is None):
        raise HelperError("invalid", "thread must be 16 lowercase hex characters")
    if reply_to is not None and (thread is None or not isinstance(reply_to, str) or NOTE_ID_RE.match(reply_to) is None):
        raise HelperError("invalid", "re must be 16 lowercase hex characters and comes with thread")
    me = require_identity(home, args)["id"]
    people = read_people(home)
    if ws not in set(entry["id"] for entry in read_workspaces(home)):
        raise HelperError("unknown-workspace", "no workspace with this id")
    owner = comment_owner(home, people, ws, about, link, me)
    if owner is None:
        raise HelperError("unaddressable", "no such session here, or the person who started it is no longer on this linked computer")
    anchor = None
    if thread is None:
        anchor = clean_note_anchor(args.get("anchor"))
        if anchor is None:
            raise HelperError("invalid", "anchor must be {turn, role, text, before, after} within the limits")

    def build(notes):
        # 副本在锁外看过一次；删副本也持着 notes.lock，锁里再看一次（谁写的都看），免得刚删的副本上落下一条谁也收不回的评论
        if link is not None:
            if comment_owner(home, people, ws, about, link, me) != owner:
                raise HelperError("unaddressable", "this copy was just removed")
        record = {"v": 1, "kind": "note", "id": uuid.uuid4().hex[:16], "ws": ws, "from": me, "text": text, "about": about, "at": now_ms()}
        if link is not None:
            record["link"] = link
        if thread is None:
            record["to"] = owner
            record["anchor"] = anchor
            return record
        members = thread_members(notes, thread)
        if not members:
            raise HelperError("thread-gone", "this thread was retracted, or is older than what is kept")
        head = notes.get(thread) if thread in notes and "thread" not in notes[thread] else members[0]
        if head["ws"] != ws or head["about"] != about or head.get("link") != link:
            raise HelperError("invalid", "this thread is about another session")
        if head["state"] == "done":
            raise HelperError("thread-done", "this thread is marked done; reopen it to reply")
        if reply_to is not None and reply_to not in set(m["id"] for m in members):
            raise HelperError("invalid", "re must be an entry of this thread")
        record["to"] = owner if me != owner else head["from"]
        record["anchor"] = head["anchor"]
        record["thread"] = thread
        if reply_to is not None:
            record["re"] = reply_to
        return record

    record = append_note_record(home, build)
    return {"id": record["id"], "at": record["at"]}


def cmd_thread_mark(args):
    home = os.path.expanduser("~")
    thread = args.get("thread")
    state = args.get("state")
    if not isinstance(thread, str) or NOTE_ID_RE.match(thread) is None:
        raise HelperError("invalid", "thread must be 16 lowercase hex characters")
    if state not in ("open", "done"):
        raise HelperError("invalid", "state must be open or done")
    me = require_identity(home, args)["id"]

    def build(notes):
        members = thread_members(notes, thread)
        if not members:
            raise HelperError("not-found", "no such thread (retracted, or older than what is kept)")
        if not thread_may(members, me):
            raise HelperError("not-allowed", "only people who wrote in this thread, or the session's owner, can mark it")
        if all(m["state"] == state for m in members):
            return None
        return {"v": 1, "kind": "state", "note": thread, "thread": True, "state": state, "by": me, "at": now_ms()}

    append_note_record(home, build)
    return {"thread": thread}


def cmd_comment_import(args):
    # 本机的私人评论随会话共享上来：只有关联的主人能传，全是他自己写的。key 是客户端的临时编号，回复按 key 指回同一批里的第一条
    home = os.path.expanduser("~")
    link_id = require_link_id(args)
    me = require_identity(home, args)["id"]
    _directory, link = owned_link(home, link_id, me)
    ws = link.get("cloudWorkspaceId")
    if not isinstance(ws, str) or WS_ID_RE.match(ws) is None or ws not in set(entry["id"] for entry in read_workspaces(home)):
        raise HelperError("unknown-workspace", "this link's workspace is no longer on this linked computer")
    entries = args.get("entries")
    if not isinstance(entries, list) or len(entries) > MAX_IMPORTED_COMMENTS:
        raise HelperError("invalid", "entries must be a list of at most " + str(MAX_IMPORTED_COMMENTS))
    now = now_ms()
    ids = {}
    records = []
    done = []
    for entry in entries:
        if not isinstance(entry, dict):
            raise HelperError("invalid", "every entry must be an object")
        key = entry.get("key")
        about = entry.get("about")
        text = clean_note_text(entry.get("text"))
        anchor = clean_note_anchor(entry.get("anchor"))
        at = entry.get("at")
        parent = entry.get("thread")
        reply_to = entry.get("re")
        if not isinstance(key, str) or NOTE_ID_RE.match(key) is None or key in ids:
            raise HelperError("invalid", "every entry needs a distinct 16-hex key")
        if not is_uuid(about) or text is None or anchor is None or not is_count(at):
            raise HelperError("invalid", "every entry needs about, text, anchor and at within the limits")
        if parent is not None and parent not in ids:
            raise HelperError("invalid", "a reply must come after the first entry of its thread")
        ids[key] = uuid.uuid4().hex[:16]
        record = {"v": 1, "kind": "note", "id": ids[key], "ws": ws, "from": me, "to": me, "text": text, "about": about, "at": min(at, now), "anchor": anchor, "link": link_id}
        if parent is not None:
            record["thread"] = ids[parent]
            if isinstance(reply_to, str) and reply_to in ids:
                record["re"] = ids[reply_to]
        elif entry.get("state") == "done":
            done.append(ids[key])
        records.append(record)
    records.extend({"v": 1, "kind": "state", "note": nid, "thread": True, "state": "done", "by": me, "at": now} for nid in done)
    people = read_people(home)
    abouts = sorted(set(record["about"] for record in records if record["kind"] == "note"))

    def addressable():
        # 同 comment-post：删过的副本（.gone）上不落评论，锁外看一次、notes.lock 里再看一次（删副本也持着这把锁）
        if any(comment_owner(home, people, ws, about, link_id, me) != me for about in abouts):
            raise HelperError("unaddressable", "one of these copies was removed from this linked computer")

    addressable()

    def build(_notes):
        addressable()
        return records

    if records:
        append_note_record(home, build)
    return {"ids": ids}


# parked-comments.json（notes.lock 下改）= {"v": 1, "notes": [折叠过的评论 + "owner"（关联的主人） + "parkedAt"]}。
# 只放回同一个共享工作区、同一个主人：看得到的人与删之前是同一批。
PARKED_MAX = 3000
PARKED_KEEP_MS = 365 * 24 * 3600 * 1000
NOTE_OUT_KEYS = ("id", "ws", "from", "to", "text", "about", "at", "state", "doneBy", "doneAt", "anchor", "thread", "re", "link")


def parked_path(home):
    return os.path.join(shared_dir(home), "parked-comments.json")


def parked_note(obj):
    # 挪开的一条这个助手认得的样子；认不出的（更新的助手写的、坏了的）回 None，改写时原样留着
    if not isinstance(obj, dict):
        return None
    note = parse_note_record(obj)
    owner = obj.get("owner")
    if note is None or "anchor" not in note or "link" not in note or not is_person_id(owner):
        return None
    if obj.get("state") == "done" and is_person_id(obj.get("doneBy")) and is_count(obj.get("doneAt")):
        note["state"] = "done"
        note["doneBy"] = obj["doneBy"]
        note["doneAt"] = obj["doneAt"]
    note["owner"] = owner
    note["parkedAt"] = obj.get("parkedAt") if is_count(obj.get("parkedAt")) else 0
    return note


def parked_ok(obj):
    return parked_note(obj) is not None


def read_parked(home):
    # 在却读不出（指到不存在处的软链也算）、版本不认得：整条命令失败，不当成空——当成空，收回就答「0 条」、客户端从此不再请。
    # unreadable：主人那一行据它说「那边的一份记录坏了、原样留着」；挪开过的评论只记在这一份里，读不出就不知道这条副本有没有，什么都不删
    raw = read_entries_at(parked_path(home), "notes", "parked-comments.json", "unreadable", 1)
    objs = [] if raw is None else raw["notes"]
    return [note for note in (parked_note(obj) for obj in objs) if note is not None]


def rewrite_parked(home, drop_ids, add):
    # 调用方持着 notes.lock。拿掉 drop_ids、加上 add，过了 PARKED_KEEP_MS 的与超过 PARKED_MAX 的（最早挪开的先走）裁掉；回改过之后的
    def mutate(objs):
        cutoff = now_ms() - PARKED_KEEP_MS
        kept = [obj for obj in objs if parked_note(obj)["id"] not in drop_ids] + list(add)
        kept = sorted((obj for obj in kept if parked_note(obj)["parkedAt"] >= cutoff), key=lambda obj: parked_note(obj)["parkedAt"], reverse=True)[:PARKED_MAX]
        return kept, [parked_note(obj) for obj in kept]

    return rewrite_entries(parked_path(home), "notes", "parked-comments.json", mutate, understood=parked_ok, code="unreadable", version=1, indent=None)


def note_out(note):
    return {key: note[key] for key in NOTE_OUT_KEYS if key in note}


def link_notes(home, link_id, sids):
    # 整份文件里写在这个关联（sids 为 None = 全部）副本上的评论，折叠过、不截断
    items, _ = fold_notes(home, None, True)
    return [n for n in items if n.get("link") == link_id and (sids is None or n["about"] in sids)]


MAX_KNOWN_NOTES = 100000


def require_known(args):
    known = args.get("known")
    if known is None:
        return None
    if not isinstance(known, list) or len(known) > MAX_KNOWN_NOTES or any(not isinstance(k, str) or NOTE_ID_RE.match(k) is None for k in known):
        raise HelperError("invalid", "known must be a list of note ids")
    return set(known)


def check_known(home, link_id, sids, park, known):
    # 调用方持着 notes.lock。known = 客户端 comment-collect 之后已经存进本机的评论：要删的（挪开的不算）里有它没见过的，
    # 一个字节都不删，客户端再收一次。不带 known 的（老客户端）照老规矩直接删
    if known is None:
        return
    missing = [n["id"] for n in link_notes(home, link_id, sids) if n["about"] not in park and n["id"] not in known]
    if missing:
        raise HelperError("comments-changed", str(len(missing)) + " comment(s) on these copies are not collected yet")


def cmd_comment_collect(args):
    # 收回本机用：这个关联（sessionIds 缺席 = 全部）副本上的全部评论（整份文件里的、不截断）；referred = 其中经引用传的副本，删的时候挪开、不用抄
    home = os.path.expanduser("~")
    link_id = require_link_id(args)
    owner = require_person_id(args)
    sids = None if args.get("sessionIds") is None else require_session_ids(args)
    directory = link_dir(home, link_id)
    link = read_link_strict(directory, link_id, "unreadable")
    if link is not None and link.get("ownerId") != owner:
        raise HelperError("refused", "this link belongs to someone else")
    referred = sorted(referred_sids(directory, all_session_ids(directory) if sids is None else sids)) if link is not None else []
    notes = [note_out(n) for n in link_notes(home, link_id, None if sids is None else set(sids))]
    return {"notes": notes, "referred": referred}


def drop_link_comments(home, link_id, sids, park=frozenset(), owner=None):
    # 调用方持着 notes.lock。副本删了，写在它上面的评论也不留：把整份改写成不含它们的样子（同 compact_notes 的原子替换）。
    # sids 为 None = 这个关联下的全部。回执也带之前挪开的：回执丢了，重来一次照样拿得到
    path = notes_path(home)
    parked = read_parked(home) if park or owner is not None else []
    if park and owner is not None:
        fresh = [n for n in link_notes(home, link_id, None) if n["about"] in park and "anchor" in n]
        if fresh:
            now = now_ms()
            parked = rewrite_parked(home, set(n["id"] for n in fresh), [dict(n, owner=owner, parkedAt=now) for n in fresh])
    mine = [note_out(n) for n in parked if n["owner"] == owner and n["link"] == link_id and (sids is None or n["about"] in sids)]
    if absent(path):
        return mine
    try:
        with open(path, "rb") as handle:
            data = handle.read()
    except OSError:
        raise unreadable_file("notes.jsonl")
    doomed = set()
    parsed = []
    for raw in data.split(b"\n"):
        obj = None
        if raw.strip():
            try:
                obj = json.loads(raw.decode("utf-8"))
            except ValueError:
                obj = None
        parsed.append((raw, obj if isinstance(obj, dict) else None))
        if isinstance(obj, dict) and obj.get("kind") == "note" and obj.get("link") == link_id and (sids is None or obj.get("about") in sids):
            if isinstance(obj.get("id"), str):
                doomed.add(obj["id"])
    if not doomed:
        return mine
    kept = []
    for raw, obj in parsed:
        if obj is not None and obj.get("kind") == "note" and obj.get("id") in doomed:
            continue
        if obj is not None and obj.get("kind") in ("state", "retract") and obj.get("note") in doomed:
            continue
        if raw.strip():
            kept.append(raw)
    write_bytes_atomic(path, b"".join(line + b"\n" for line in kept), 0o600)
    return mine


def referred_sids(directory, sids):
    out = set()
    for sid in sids:
        meta = read_session_meta(directory, sid)
        if meta is not None and meta.get("referred") is True:
            out.add(sid)
    return out


def all_session_ids(directory):
    # 列不出不当成没有副本：停止共享据它挪开被引用副本上的评论，当空就把该挪开的一起删了
    sessions = os.path.join(directory, "sessions")
    names = names_in(sessions, mirror_shown(directory, sessions), "unreadable")
    return [name[:-len(".meta.json")] for name in names if name.endswith(".meta.json") and LOWER_UUID_RE.match(name[:-len(".meta.json")]) is not None]


MAX_RESTORE_STATES = 500


def cmd_comment_restore(args):
    # states = 副本不在期间主人在本机改过的整串状态
    home = os.path.expanduser("~")
    link_id = require_link_id(args)
    me = require_identity(home, args)["id"]
    directory, link = owned_link(home, link_id, me)
    ws = link.get("cloudWorkspaceId")
    if not isinstance(ws, str) or WS_ID_RE.match(ws) is None or ws not in set(entry["id"] for entry in read_workspaces(home)):
        raise HelperError("unknown-workspace", "this link's workspace is no longer on this linked computer")
    sids = args.get("sessionIds")
    if not isinstance(sids, list) or len(sids) > MIRROR_MAX_ITEMS or any(not isinstance(s, str) or LOWER_UUID_RE.match(s) is None for s in sids):
        raise HelperError("invalid", "sessionIds must be a list of lowercase UUIDs")
    raw_states = args.get("states", [])
    if not isinstance(raw_states, list) or len(raw_states) > MAX_RESTORE_STATES:
        raise HelperError("invalid", "states must be a list of at most " + str(MAX_RESTORE_STATES))
    wanted = {}
    for entry in raw_states:
        if not isinstance(entry, dict) or not isinstance(entry.get("thread"), str) or NOTE_ID_RE.match(entry["thread"]) is None or entry.get("state") not in ("open", "done"):
            raise HelperError("invalid", "every state is {thread, state}")
        wanted[entry["thread"]] = entry["state"]
    live = referred_sids(directory, sids)
    if not live:
        return {"restored": 0}
    with NotesLock(home):
        parked = read_parked(home)
        take = [n for n in parked if n["owner"] == me and n["ws"] == ws and n["about"] in live]
        if not take:
            return {"restored": 0}
        items, _ = fold_notes(home, None)
        present = set(item["id"] for item in items)
        now = now_ms()
        records = []
        states = {}
        for note in sorted(take, key=lambda n: (n["at"], 0 if "thread" not in n else 1)):
            tid = note.get("thread", note["id"])
            states.setdefault(tid, note)
            if note["id"] in present:
                continue
            record = {"v": 1, "kind": "note", "id": note["id"], "ws": ws, "from": note["from"], "to": note["to"], "text": note["text"],
                      "about": note["about"], "at": note["at"], "anchor": note["anchor"], "link": link_id}
            if "thread" in note:
                record["thread"] = note["thread"]
                if "re" in note:
                    record["re"] = note["re"]
            records.append(record)
        for tid, head in states.items():
            if head["state"] == "done" and head["doneBy"] is not None:
                records.append({"v": 1, "kind": "state", "note": tid, "thread": True, "state": "done", "by": head["doneBy"], "at": head["doneAt"]})
            target = wanted.get(tid)
            if target is not None and target != head["state"]:
                records.append({"v": 1, "kind": "state", "note": tid, "thread": True, "state": target, "by": me, "at": now})
        if records:
            append_locked(home, records)
        taken = set(n["id"] for n in take)
        rewrite_parked(home, taken, [])
    return {"restored": len([r for r in records if r["kind"] == "note"])}


# 邀请码：一次性、24 小时的临时钥匙，只能用来把被邀请的人自己的公钥登记上。
# ~/.orbita-shared/invites.json = {"invites": [{"v": 1, "id": <32 位十六进制>, "key": "ssh-ed25519 <本体>", "createdAt": ms, "expiresAt": ms,
#   "state": "open" | "tied" | "used" | "withdrawn" | "expired", "closedAt": ms（关上的才有）, "uses": [{"by": "<类型> <本体>", "at": ms, "added": 真假}],
#   "by" / "added"（在这台登记的那把钥、它是不是这一次才加进 authorized_keys 的）}]}，
#   在 invites.lock 下改（mutate_entries）。老助手不认 tied：整条丢掉、那一行删掉，等于关上（只会更严）。
#   锁的顺序恒为 invites.lock → authorized_keys 的 flock，没有反着拿的。不记谁发的邀请。
# authorized_keys 里临时钥那一行见 invite_line：restrict + 固定的一条命令。不管对方要什么，sshd 只跑这条命令；restrict 关掉端口转发、
#   pty、agent、X11 与 ~/.ssh/rc。命令里只有本助手生成的 id，没有对方给的字；行认的是命令里的 id（invite_line_id），不靠注释。
# 那条命令跑 bin/invite-enrol.py：建邀请的助手把自己原样拷过去，固定的文件名、不带哈希，发出邀请之后助手升级了、旧的 helper-<哈希>.py
#   不在了也照样能用。往后的助手都要认「--enrol <id>」与 v1 的记录。
# 用（--enrol）：stdin 是一行公钥。在 invites.lock 里：开着、没过期才往下走，一次改写 authorized_keys（补上这把、删掉临时钥那一行），
#   再记成 used。两个人拿同一份同时来，锁里后到的看到的已经是 used。到期由这边的钟判，不用 sshd 的 expiry-time
#   （老 sshd 不认这个选项，整行作废，而这边也确认不了装的 sshd 认不认）。
# 每次助手运行都顺手收拾（sweep_invites）：过期的记成 expired，不再开着的邀请那一行删掉，关上的记录过了到期再留 7 天丢掉。
# 团队的码是同一把临时钥装在每台上（各台各一条记录），可全队只许一个人用。电脑之间不通，只有成员的 Orbita 来回带：
#   team-put 带来 closedInvites（别的电脑上这把临时钥用过 / 撤回了的事实，按临时公钥认），回这台自己的。
#   别处用过了：这台的还开着就记成 tied——那一行留着，只认用掉它的那一把钥（那个人在这台上把加入走完，不算第二次）；别处撤回了：这台也撤回。
#   uses 是全队见过的每一次用（按钥去重，取最早的 at）。不止一次 = 两台在互相知道之前各被一个人用了：at 最早的（一样按钥的字面）留下，
#   别的、且当时是这一次才把钥加进 authorized_keys 的（added），从名册移除，同管理员移除一样随团队记录带到每台、钥匙删掉。
#   这台上那一次用输了：这台的记录改回 tied 到赢的那把、临时钥那一行装回来。输的人再拿码来问，登记命令回 used 并带 "taken": true——
#   客户端只把这个当作「被别人先用了」的证据（老助手只回 used，不带 taken）。
#   at 是各台自己的钟。没人连得上的那台在被连上或到期之前，那一份照旧开着。

INVITE_TTL_MS = 24 * 3600 * 1000
INVITE_KEEP_CLOSED_MS = 7 * 24 * 3600 * 1000
INVITE_FORMAT = 1
INVITE_ID_RE = re.compile(r"^[0-9a-f]{32}$")
ENROL_SCRIPT = "invite-enrol.py"
INVITE_LINE_ID_RE = re.compile(rb'^restrict,command="python3 \\"\$HOME/\.orbita-shared/bin/invite-enrol\.py\\" --enrol ([0-9a-f]{32})" ')
MAX_ENROL_STDIN = MAX_PUBLIC_KEY + 2
INVITE_LIVE_STATES = ("open", "tied")
MAX_INVITE_FACTS = 64
MAX_INVITE_USES = 16


def invite_line(invite_id, key):
    return 'restrict,command="python3 \\"$HOME/.orbita-shared/bin/' + ENROL_SCRIPT + '\\" --enrol ' + invite_id + '" ' + key + " orbita-invite-" + invite_id


def invite_line_id(line):
    match = INVITE_LINE_ID_RE.match(line.strip())
    return match.group(1).decode("ascii") if match is not None else None


def invite_key_of(entry):
    raw = entry.get("key") if isinstance(entry, dict) else None
    parsed = clean_public_key(raw) if isinstance(raw, str) else None
    return None if parsed is None else (parsed[0], parsed[1])


def invite_valid(entry):
    if not isinstance(entry, dict) or entry.get("v") != INVITE_FORMAT:
        return False
    invite_id = entry.get("id")
    return (isinstance(invite_id, str) and INVITE_ID_RE.match(invite_id) is not None and invite_key_of(entry) is not None
            and is_count(entry.get("expiresAt")) and entry.get("state") in ("open", "tied", "used", "withdrawn", "expired"))


def invite_is_open(entry, now):
    return invite_valid(entry) and entry["state"] == "open" and now < entry["expiresAt"]


def invite_is_live(entry, now):
    return invite_valid(entry) and entry["state"] in INVITE_LIVE_STATES and now < entry["expiresAt"]


def open_invites(entries, now):
    found = [{"id": entry["id"], "expiresAt": entry["expiresAt"]} for entry in entries if invite_is_open(entry, now)]
    return sorted(found, key=lambda item: (item["expiresAt"], item["id"]))


def invite_keys(entries):
    return set(key for key in (invite_key_of(entry) for entry in entries) if key is not None)


def settle_invites(entries, now):
    # 回 (新的记录, 还开着的 id)：到期的关上，不合格的与关上太久的丢掉
    kept = []
    for entry in entries:
        if not invite_valid(entry):
            continue
        if entry["state"] in INVITE_LIVE_STATES and not invite_is_live(entry, now):
            entry["state"] = "expired"
            entry["closedAt"] = now
        if entry["state"] not in INVITE_LIVE_STATES and now > entry["expiresAt"] + INVITE_KEEP_CLOSED_MS:
            continue
        kept.append(entry)
    return kept, set(entry["id"] for entry in kept if entry["state"] in INVITE_LIVE_STATES)


def stale_invite_line(open_ids):
    def drop(line):
        invite_id = invite_line_id(line)
        return invite_id is not None and invite_id not in open_ids
    return drop


def sweep_invites(home):
    # 不拿锁先看一眼有没有要收拾的（list 每几秒跑一次，不能每次都写文件）；有，再在锁里重算一遍
    if not os.path.exists(os.path.join(shared_dir(home), "invites.json")):
        return
    now = now_ms()
    raw = read_entries_raw(home, "invites")
    settled, open_ids = settle_invites([dict(entry) for entry in raw], now)
    try:
        lines = read_authorized_keys(home).splitlines(True)
    except OSError:
        lines = []
    stale = stale_invite_line(open_ids)
    if settled == raw and not any(stale(line) for line in lines):
        if open_ids:
            install_enrol_script(home)
        return

    def mutate(entries):
        later = now_ms()
        kept, still_open = settle_invites(entries, later)
        try:
            rewrite_authorized(home, stale_invite_line(still_open))
        except OSError:
            pass  # 删不掉这一次就留着：记录已经关上，那一行登记不了任何东西，下次再删
        return kept, None

    mutate_entries(home, "invites", mutate)


def install_enrol_script(home):
    with open(os.path.abspath(__file__), "rb") as handle:
        data = handle.read()
    target = os.path.join(shared_dir(home), "bin", ENROL_SCRIPT)
    ensure_dir0700(os.path.dirname(target))
    try:
        with open(target, "rb") as handle:
            if handle.read(len(data) + 1) == data:
                return
    except OSError:
        pass
    write_bytes_atomic(target, data, 0o600)


def invite_caller(home, args):
    # 同界面：管理员与「可以邀请」的人才发邀请（不是权限边界，防的是过期的界面）
    me = require_identity(home, args)
    mine = next((member for member in members_of(read_entries_raw(home, "people")) if member["id"] == me["id"]), None)
    if mine is None or not (mine["manager"] or mine["mayInvite"]):
        raise HelperError("not-allowed", "only managers and people allowed to invite can send invitations")
    return me


def require_invite_id(args):
    invite_id = args.get("inviteId")
    if not isinstance(invite_id, str) or INVITE_ID_RE.match(invite_id) is None:
        raise HelperError("invalid", "inviteId must be 32 lowercase hex characters")
    return invite_id


def cmd_invite_create(args):
    home = os.path.expanduser("~")
    invite_caller(home, args)
    parsed = clean_public_key(args.get("key"))
    if parsed is None or parsed[0] != "ssh-ed25519" or parsed[2] != parsed[0] + " " + parsed[1]:
        raise HelperError("invalid", "key must be a bare ssh-ed25519 public key")
    key_type, body, key = parsed
    try:
        install_enrol_script(home)
    except OSError as error:
        raise HelperError("failed", "cannot install " + ENROL_SCRIPT + ": " + str(error))
    invite_id = binascii.hexlify(os.urandom(16)).decode("ascii")

    def mutate(entries):
        now = now_ms()
        kept, _open_ids = settle_invites(entries, now)
        if (key_type, body) in invite_keys(kept):
            raise HelperError("invalid", "this key is already an invitation")
        try:
            added = append_authorized(home, key_type, body, invite_line(invite_id, key))
        except OSError as error:
            raise HelperError("failed", str(error))
        if not added:
            raise HelperError("invalid", "this key is already in authorized_keys")
        entry = {"v": INVITE_FORMAT, "id": invite_id, "key": key, "createdAt": now, "expiresAt": (now + INVITE_TTL_MS) // 1000 * 1000, "state": "open"}
        kept.append(entry)
        return kept, {"invite": {"id": invite_id, "expiresAt": entry["expiresAt"]}, "invites": open_invites(kept, now)}

    return mutate_entries(home, "invites", mutate)


def cmd_invite_withdraw(args):
    # 撤回过的、用过的、过期的再撤一次什么都不做；记录留着（记成 withdrawn），登录了还没登记的那一位据此听到「撤回了」
    home = os.path.expanduser("~")
    invite_caller(home, args)
    invite_id = require_invite_id(args)

    def mutate(entries):
        now = now_ms()
        kept, open_ids = settle_invites(entries, now)
        entry = next((item for item in kept if item["id"] == invite_id), None)
        if entry is not None and entry["state"] in INVITE_LIVE_STATES:
            try:
                rewrite_authorized(home, lambda line: invite_line_id(line) == invite_id)
            except OSError as error:
                raise HelperError("failed", str(error))
            entry["state"] = "withdrawn"
            entry["closedAt"] = now
        return kept, {"invites": open_invites(kept, now)}

    return mutate_entries(home, "invites", mutate)


def read_enrol_key(stream):
    # 恰好一行（末尾至多一个换行）、ASCII、不带选项、认得的类型、本体是合格的 base64 且结构对、备注只有安全字符、有长度上限
    raw = stream.read(MAX_ENROL_STDIN + 1)
    if len(raw) > MAX_ENROL_STDIN:
        raise HelperError("invalid", "stdin is too long for one public key")
    if raw.endswith(b"\n"):
        raw = raw[:-1]
    if b"\n" in raw or b"\r" in raw:
        raise HelperError("invalid", "send exactly one public key line")
    try:
        text = raw.decode("ascii")
    except UnicodeDecodeError:
        raise HelperError("invalid", "the public key must be ASCII")
    parsed = clean_public_key(text)
    if parsed is None:
        raise HelperError("invalid", "not a single OpenSSH public key line without options")
    return parsed


def cmd_enrol(invite_id, stream):
    if not isinstance(invite_id, str) or INVITE_ID_RE.match(invite_id) is None:
        raise HelperError("bad-invocation", "expected --enrol <invitation id>")
    key_type, body, line = read_enrol_key(stream)
    home = os.path.expanduser("~")

    def mutate(entries):
        now = now_ms()
        entry = next((item for item in entries if invite_valid(item) and item["id"] == invite_id), None)
        if entry is None:
            raise HelperError("not-found", "no such invitation")
        if entry["state"] == "used":
            raise HelperError("used", "this invitation has been used")
        if entry["state"] == "withdrawn":
            raise HelperError("withdrawn", "this invitation was withdrawn")
        if not invite_is_live(entry, now):
            raise HelperError("expired", "this invitation has expired")
        if entry["state"] == "tied" and invite_winner(entry) != key_type + " " + body:
            raise HelperError("used", "this invitation has been used by someone else", {"taken": True})
        # 赢的那位在别处加入之后又被移出了团队：同一份码不能把他的钥再装回来
        if entry["state"] == "tied" and key_type + " " + body in team_removed_keys(home):
            raise HelperError("used", "this invitation has been used")
        # 登记一把临时钥 = 让那份邀请消息永远能登录
        if (key_type, body) in invite_keys(entries):
            raise HelperError("invalid", "an invitation key cannot be enrolled")
        try:
            result = rewrite_authorized(home, lambda each: invite_line_id(each) == invite_id, add_line=line)
        except OSError as error:
            raise HelperError("failed", str(error))
        if result is None:
            raise HelperError("failed", "~/.ssh/authorized_keys is missing")
        # 关上的时刻取在钥写进去之后：撤 team 命令的（Undo）认「它开始之后登记的」，这里见到的它那一行一定早于这一刻
        closed = now_ms()
        entry["state"] = "used"
        entry["closedAt"] = closed
        entry["by"] = key_type + " " + body
        entry["added"] = result[2]
        entry["uses"] = invite_merge_uses(invite_uses_of(entry), [{"by": entry["by"], "at": now, "added": result[2]}])
        return entries, {"enrolled": True, "added": result[2]}

    return mutate_entries(home, "invites", mutate)


def invite_clean_key(value):
    parsed = clean_public_key(value) if isinstance(value, str) else None
    return None if parsed is None else parsed[0] + " " + parsed[1]


def invite_clean_uses(raw):
    out = []
    for item in raw[:MAX_INVITE_USES] if isinstance(raw, list) else []:
        by = invite_clean_key(item.get("by")) if isinstance(item, dict) else None
        if by is not None and is_count(item.get("at")):
            out.append({"by": by, "at": item["at"], "added": item.get("added") is True})
    return out


def invite_merge_uses(a, b):
    merged = {}
    for use in a + b:
        have = merged.get(use["by"])
        if have is None:
            merged[use["by"]] = dict(use)
        else:
            have["at"] = min(have["at"], use["at"])
            have["added"] = have["added"] or use["added"]
    return sorted(merged.values(), key=lambda use: (use["at"], use["by"]))[:MAX_INVITE_USES]


def invite_uses_of(entry):
    return invite_clean_uses(entry.get("uses"))


def invite_winner(entry):
    uses = invite_uses_of(entry)
    return uses[0]["by"] if uses else None


def invite_clean_facts(raw):
    facts = []
    for item in raw[:MAX_INVITE_FACTS] if isinstance(raw, list) else []:
        if not isinstance(item, dict) or item.get("state") not in ("used", "withdrawn") or not is_count(item.get("expiresAt")):
            continue
        key = invite_clean_key(item.get("key"))
        if key is not None:
            facts.append({"key": key, "state": item["state"], "expiresAt": item["expiresAt"], "uses": invite_clean_uses(item.get("uses"))})
    return facts


def invite_merge_facts(facts):
    merged = {}
    for fact in facts:
        have = merged.get(fact["key"])
        if have is None:
            merged[fact["key"]] = dict(fact, uses=list(fact["uses"]))
            continue
        have["state"] = "withdrawn" if "withdrawn" in (have["state"], fact["state"]) else "used"
        have["expiresAt"] = min(have["expiresAt"], fact["expiresAt"])
        have["uses"] = invite_merge_uses(have["uses"], fact["uses"])
    return sorted(merged.values(), key=lambda fact: (fact["expiresAt"], fact["key"]))[-MAX_INVITE_FACTS:]


def invite_facts_of(entries):
    facts = []
    for entry in entries:
        key = invite_key_of(entry)
        uses = invite_uses_of(entry)
        if key is None:
            continue
        if entry["state"] == "withdrawn":
            state = "withdrawn"
        elif entry["state"] in ("used", "tied") or uses:
            state = "used"
        else:
            continue
        facts.append({"key": key[0] + " " + key[1], "state": state, "expiresAt": entry["expiresAt"], "uses": uses})
    return facts


def invite_take_fact(entry, fact, now):
    before = (entry["state"], invite_uses_of(entry))
    uses = invite_merge_uses(before[1], fact["uses"])
    if uses:
        entry["uses"] = uses
    if entry["state"] in INVITE_LIVE_STATES:
        if fact["state"] == "withdrawn":
            entry["state"] = "withdrawn"
        elif uses:
            entry["state"] = "tied"
        else:
            entry["state"] = "used"
        if entry["state"] != before[0]:
            entry["closedAt"] = now
    return (entry["state"], invite_uses_of(entry)) != before


def invite_losers(facts):
    # 回 {输的钥: 赢的钥}
    losers = {}
    for fact in facts:
        uses = fact["uses"]
        for use in uses[1:]:
            if use["added"] and use["by"] != uses[0]["by"]:
                losers[use["by"]] = uses[0]["by"]
    return losers


def team_invite_exchange(home, incoming):
    # 回 (这台的事实, 输的钥 → 赢的钥, 输的钥里是这台的登记加进 authorized_keys 的)。没有要改的就不拿锁、不写文件（团队每次同步都来）。
    # 带来的事实只认这台发过的邀请（按临时钥对上）：对不上的谁都能编，不拿它移人
    if not os.path.exists(os.path.join(shared_dir(home), "invites.json")):
        return [], {}, set()

    def take(entries, now, apply):
        kept, _live = settle_invites(entries, now)
        changed = False
        for entry in kept:
            key = invite_key_of(entry)
            for fact in incoming:
                if key is not None and fact["key"] == key[0] + " " + key[1] and invite_take_fact(entry, fact, now):
                    changed = True
            # 这台上那一次用输了：临时钥那一行装回来、只认赢的那把，输的人再拿码来问，听到的是「被别人用了」（taken）
            winner = invite_winner(entry)
            if entry["state"] == "used" and isinstance(entry.get("by"), str) and winner not in (None, entry["by"]) and now < entry["expiresAt"]:
                if apply:
                    try:
                        append_authorized(home, key[0], key[1], invite_line(entry["id"], key[0] + " " + key[1]))
                    except (OSError, HelperError):
                        continue
                entry["state"] = "tied"
                changed = True
        return kept, changed

    try:
        raw = read_entries_raw(home, "invites")
    except HelperError as error:
        if error.code != "unreadable-file":
            raise
        # 读不出的 invites.json 原样留着，这台这一次不收也不报事实；它在的时候登记命令一样读不出，谁也登记不了，团队同步照常
        return [], {}, set()
    issued = set(key[0] + " " + key[1] for key in (invite_key_of(entry) for entry in raw if invite_valid(entry)) if key is not None)
    incoming = [fact for fact in incoming if fact["key"] in issued]
    preview, changed = take([dict(entry) for entry in raw], now_ms(), False)
    entries = preview
    if changed:
        def mutate(current):
            kept, _changed = take(current, now_ms(), True)
            try:
                rewrite_authorized(home, stale_invite_line(set(entry["id"] for entry in kept if entry["state"] in INVITE_LIVE_STATES)))
            except OSError:
                pass  # 记录已经关上，那一行登记不了别人；下次收拾再删
            return kept, kept

        entries = mutate_entries(home, "invites", mutate)
    local = invite_facts_of(entries)
    losers = invite_losers(invite_merge_facts(local + incoming))
    here = set(entry.get("by") for entry in entries if entry.get("added") is True and entry.get("by") in losers)
    return local, losers, here


def team_drop_invite_losers(record, losers):
    # 同一份码在两台上各被一个人用了：输的那位移出名册，同 team_absorb 里那样记进 removed，由团队记录带到每台。
    # 团队里最后一位管理员不经这条路移走
    lost = []
    for member in list(record["members"]):
        keys = set(member["keys"])
        if member["role"]["v"] == "manager" and not any(item["role"]["v"] == "manager" and item["id"] != member["id"] for item in record["members"]):
            continue
        if any(key in losers and losers[key] not in keys for key in keys):
            record["members"] = [item for item in record["members"] if item["id"] != member["id"]]
            record["removed"].append({"id": member["id"], "name": member["name"]["v"], "at": now_ms(), "by": "", "keys": list(member["keys"]),
                                      "pending": sorted(item["id"] for item in record["computers"])})
            lost.append(member["id"])
    if lost:
        team_stamp(record, None)
    return lost


def team_removed_keys(home):
    record = read_team(home)
    return set(key for item in (record or {}).get("removed", []) for key in item["keys"])


def team_drop_stray_keys(home, record, stray):
    # 输的那一位在这台登记了钥、却还没进名册（登记完没起名）：名册里没人能带走它，这里直接删
    wanted = set(key for member in record["members"] for key in member["keys"])
    doomed = set(tuple(key.split(" ", 1)) for key in stray if key not in wanted)
    if doomed:
        try:
            rewrite_authorized(home, lambda line: authorized_line_key(line) in doomed)
        except OSError:
            keys_unwritten()


# 「审查改动」：共享工作区主文件夹与附加文件夹的 git 状态、单个文件的改动，只读。
# 仓库是放它的人的，它的配置可以指定要跑的程序：git 只按参数数组起、不经 shell；不拿锁（--no-optional-locks），
# 不跑外部 diff / textconv / fsmonitor / 过滤器 / 钩子 / 分页器，不进子模块（那里是另一份配置），不问凭据。
# 每份输出有上限，整次调用有时限：超时说超时，不当成「没有改动」。
REVIEW_MAX_FILES = 500
REVIEW_LIST_MAX_BYTES = 4194304
# 与 shared/review.ts 的 REVIEW_DIFF_MAX_BYTES 同一个数：超过它的改动应用那边也不画
REVIEW_DIFF_MAX_BYTES = 1048576
REVIEW_COUNT_MAX_BYTES = 1048576
REVIEW_COUNT_BUDGET = 8388608
REVIEW_SNIFF_BYTES = 8000
REVIEW_TIME_MAX_MS = 20000
REVIEW_STDERR_MAX = 4096
REVIEW_GIT_CONFIG = [
    "-c", "core.fsmonitor=false",
    "-c", "core.hooksPath=/dev/null",
    "-c", "core.pager=cat",
    "-c", "core.quotepath=false",
    "-c", "core.untrackedCache=false",
    "-c", "diff.external=",
    "-c", "color.ui=false",
    "-c", "status.relativePaths=true",
    "-c", "credential.helper=",
]


class ReviewTimeout(Exception):
    pass


class ReviewNoGit(Exception):
    pass


def review_env():
    # 远端 shell 里带着的 GIT_DIR / GIT_EXTERNAL_DIFF / GIT_CONFIG_PARAMETERS 之类一律不带过去
    env = {}
    for key, value in os.environ.items():
        if key.startswith("GIT_") or key in ("PAGER", "LESS", "EDITOR", "VISUAL"):
            continue
        env[key] = value
    env["GIT_OPTIONAL_LOCKS"] = "0"
    env["GIT_TERMINAL_PROMPT"] = "0"
    env["GIT_LITERAL_PATHSPECS"] = "1"
    env["GIT_PAGER"] = "cat"
    env["PAGER"] = "cat"
    env["LC_ALL"] = "C"
    return env


def review_kill(proc):
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except OSError:
        pass
    try:
        proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        pass


def review_git(argv, cwd, deadline, limit, extra=()):
    if deadline - time.monotonic() <= 0:
        raise ReviewTimeout()
    command = ["git", "--no-pager", "--no-optional-locks"] + REVIEW_GIT_CONFIG + list(extra) + list(argv)
    try:
        proc = subprocess.Popen(command, cwd=cwd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=review_env(), close_fds=True, start_new_session=True)
    except FileNotFoundError as error:
        if error.filename not in (None, "git"):
            raise
        raise ReviewNoGit()
    out = bytearray()
    err = bytearray()
    out_fd = proc.stdout.fileno()
    err_fd = proc.stderr.fileno()
    pending = [out_fd, err_fd]
    truncated = False
    try:
        while pending:
            left = deadline - time.monotonic()
            if left <= 0:
                raise ReviewTimeout()
            ready, _, _ = select.select(pending, [], [], left)
            for fd in ready:
                chunk = os.read(fd, 65536)
                if not chunk:
                    pending.remove(fd)
                    continue
                if fd == out_fd:
                    if len(out) + len(chunk) > limit:
                        out.extend(chunk[:limit - len(out)])
                        truncated = True
                        pending = []
                        break
                    out.extend(chunk)
                elif len(err) < REVIEW_STDERR_MAX:
                    err.extend(chunk[:REVIEW_STDERR_MAX - len(err)])
        if truncated:
            review_kill(proc)
            return None, bytes(out), bytes(err), True
        try:
            code = proc.wait(timeout=max(0.05, deadline - time.monotonic()))
        except subprocess.TimeoutExpired:
            raise ReviewTimeout()
        return code, bytes(out), bytes(err), False
    finally:
        if proc.poll() is None:
            review_kill(proc)
        proc.stdout.close()
        proc.stderr.close()


def review_message(err):
    text = err.decode("utf-8", "replace").strip()
    return text.splitlines()[0][:300] if text else ""


def review_failed(code, err):
    message = review_message(err)
    if "dubious ownership" in message or "safe.directory" in message:
        return {"kind": "error", "code": "unsafe", "message": message}
    if "nknown option" in message:
        return {"kind": "error", "code": "old-git", "message": message}
    return {"kind": "error", "code": "failed", "message": message or ("git exited with code " + str(code))}


def review_filter_overrides(cwd, deadline):
    # 过滤器（clean / smudge / process，git-lfs 也是一种）在 status / diff 比内容时会被跑：把这个仓库配置里点名的每一个都改成空
    code, out, err, truncated = review_git(["config", "--null", "--name-only", "--get-regexp", "^filter\\."], cwd, deadline, 65536)
    if truncated:
        raise HelperError("failed", "too many filter drivers in this repository's configuration")
    if code not in (0, 1):
        return None, review_failed(code, err)
    names = set()
    for raw in out.split(b"\0"):
        key = raw.decode("utf-8", "surrogateescape").strip()
        if not key.startswith("filter.") or key.count(".") < 2:
            continue
        name = key[len("filter."):key.rindex(".")]
        if "=" in name or "\n" in name:
            return None, {"kind": "error", "code": "failed", "message": "a filter driver name this panel cannot neutralise"}
        names.add(name)
    extra = []
    for name in sorted(names):
        for field in ("clean", "smudge", "process"):
            extra += ["-c", "filter." + name + "." + field + "="]
        extra += ["-c", "filter." + name + ".required=false"]
    return extra, None


def review_prepare(real, deadline):
    code, out, err, _truncated = review_git(["rev-parse", "--is-inside-work-tree", "--show-prefix"], real, deadline, 65536)
    lines = out.split(b"\n")
    if code != 0 or lines[0].strip() != b"true":
        failed = review_failed(code, err)
        if failed["code"] in ("unsafe", "old-git"):
            return None, failed
        return None, {"kind": "not-repo"}
    prefix = review_decode(lines[1]) if len(lines) > 1 else ""
    extra, failed = review_filter_overrides(real, deadline)
    if failed is not None:
        return None, failed
    code, _out, _err, _truncated = review_git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], real, deadline, 4096, extra)
    if code == 0:
        return {"base": "HEAD", "extra": extra, "prefix": prefix}, None
    # 还没有提交：对着空树比（--stdin 读空输入，不写对象、不碰过滤器；sha1 / sha256 仓库各得各的空树）
    code, out, err, _truncated = review_git(["hash-object", "-t", "tree", "--stdin"], real, deadline, 4096, extra)
    if code != 0:
        return None, review_failed(code, err)
    return {"base": out.strip().decode("ascii", "replace"), "extra": extra, "prefix": prefix}, None


def review_decode(raw):
    return raw.decode("utf-8", "surrogateescape")


def review_parse_status(data, prefix):
    # porcelain 的路径总是相对仓库根（不看 status.relativePaths），换成相对这个文件夹；不在它里面的不要
    def local(raw):
        path = review_decode(raw)
        return path[len(prefix):] if path.startswith(prefix) else None

    entries = []
    parts = data.split(b"\0")
    index = 0
    while index < len(parts):
        record = parts[index]
        index += 1
        if not record:
            continue
        tag = record[:1]
        if tag == b"1":
            fields = record.split(b" ", 8)
            if len(fields) < 9:
                continue
            entries.append({"type": "1", "xy": fields[1].decode("ascii", "replace"), "path": local(fields[8])})
        elif tag == b"2":
            fields = record.split(b" ", 9)
            if len(fields) < 10 or index >= len(parts):
                continue
            origin = parts[index]
            index += 1
            entry = {"type": "2", "xy": fields[1].decode("ascii", "replace"), "path": local(fields[9])}
            if local(origin):
                entry["from"] = local(origin)
            entries.append(entry)
        elif tag == b"u":
            fields = record.split(b" ", 10)
            if len(fields) < 11:
                continue
            entries.append({"type": "u", "xy": fields[1].decode("ascii", "replace"), "path": local(fields[10])})
        elif tag == b"?" and len(record) > 2:
            entries.append({"type": "?", "xy": "??", "path": local(record[2:])})
    return [entry for entry in entries if entry["path"]]


def review_parse_numstat(data):
    # numstat -z 的改名记录是「增\t删\t」后跟原路径与新路径两段（各以 NUL 结尾）
    stats = {}
    parts = data.split(b"\0")
    index = 0
    while index < len(parts):
        record = parts[index]
        index += 1
        if not record:
            continue
        fields = record.split(b"\t", 2)
        if len(fields) != 3:
            continue
        added, removed, path = fields
        if path == b"":
            if index + 1 >= len(parts):
                break
            path = parts[index + 1]
            index += 2
        binary = added == b"-" or removed == b"-"
        try:
            counts = (0, 0) if binary else (int(added), int(removed))
        except ValueError:
            continue
        stats[review_decode(path)] = {"added": counts[0], "removed": counts[1], "binary": binary}
    return stats


def review_sniff(fd):
    head = os.pread(fd, REVIEW_SNIFF_BYTES, 0)
    return b"\0" in head


def review_untracked_stat(real, path, budget):
    full = os.path.join(real, path)
    try:
        st = os.lstat(full)
    except OSError:
        return {"added": 0, "removed": 0, "binary": False, "linesUnknown": True}
    if stat.S_ISLNK(st.st_mode):
        try:
            target = os.readlink(full)
        except OSError:
            target = ""
        return {"added": 0, "removed": 0, "binary": False, "symlink": target[:300]}
    fd, _problem = open_regular(full)
    if fd is None:
        return {"added": 0, "removed": 0, "binary": False, "linesUnknown": True}
    try:
        size = os.fstat(fd).st_size
        if size > REVIEW_COUNT_MAX_BYTES or size > budget[0]:
            return {"added": 0, "removed": 0, "binary": review_sniff(fd), "linesUnknown": True}
        data = os.pread(fd, size, 0)
        budget[0] -= len(data)
    except OSError:
        return {"added": 0, "removed": 0, "binary": False, "linesUnknown": True}
    finally:
        os.close(fd)
    if b"\0" in data[:REVIEW_SNIFF_BYTES]:
        return {"added": 0, "removed": 0, "binary": True}
    lines = data.count(b"\n") + (1 if data and not data.endswith(b"\n") else 0)
    return {"added": lines, "removed": 0, "binary": False}


def review_folder_state(directory, deadline, budget):
    real = os.path.realpath(directory)
    if attached_problem(real) is not None:
        return {"kind": "missing"}
    repo, failed = review_prepare(real, deadline)
    if failed is not None:
        return failed
    base = repo["base"]
    extra = repo["extra"]
    code, out, err, truncated = review_git(["status", "--porcelain=v2", "-z", "--untracked-files=all", "--ignore-submodules=all", "--", "."], real, deadline, REVIEW_LIST_MAX_BYTES, extra)
    if not truncated and code != 0:
        return review_failed(code, err)
    if truncated:
        out = out[:out.rfind(b"\0") + 1]
    entries = review_parse_status(out, repo["prefix"])
    total = len(entries)
    entries = entries[:REVIEW_MAX_FILES]
    code, numstat, err, numstat_cut = review_git(["diff", base, "--numstat", "-z", "-M", "--relative", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", "--no-color", "--", "."], real, deadline, REVIEW_LIST_MAX_BYTES, extra)
    if not numstat_cut and code != 0:
        return review_failed(code, err)
    stats = review_parse_numstat(numstat[:numstat.rfind(b"\0") + 1] if numstat_cut else numstat)
    files = []
    for entry in entries:
        if entry["type"] == "?":
            entry.update(review_untracked_stat(real, entry["path"], budget))
        else:
            found = stats.get(entry["path"])
            if found is None:
                entry.update({"added": 0, "removed": 0, "binary": False, "linesUnknown": True})
            else:
                entry.update(found)
        files.append(entry)
    return {"kind": "ok", "files": files, "total": total, "truncated": truncated or total > len(files)}


def review_workspace(args):
    directory = args.get("dir")
    if not isinstance(directory, str) or not os.path.isabs(directory):
        raise HelperError("invalid", "dir must be an absolute path")
    entry = next((item for item in read_workspaces(os.path.expanduser("~")) if item["dir"] == directory), None)
    if entry is None:
        raise HelperError("unknown-workspace", "not a registered workspace")
    return entry


def review_deadline(args):
    raw = args.get("timeoutMs")
    budget = raw if isinstance(raw, int) and not isinstance(raw, bool) and 0 < raw <= REVIEW_TIME_MAX_MS else REVIEW_TIME_MAX_MS
    return time.monotonic() + budget / 1000.0


def cmd_review_state(args):
    workspace = review_workspace(args)
    deadline = review_deadline(args)
    budget = [REVIEW_COUNT_BUDGET]
    folders = [(workspace["dir"], True)] + [(item["dir"], False) for item in workspace["attached"]]
    out = []
    for directory, main in folders:
        try:
            state = review_folder_state(directory, deadline, budget)
        except ReviewNoGit:
            state = {"kind": "no-git"}
        except ReviewTimeout:
            state = {"kind": "timeout"}
        except OSError as error:
            state = {"kind": "error", "code": "failed", "message": type(error).__name__ + ": " + str(error)[:200]}
        out.append({"dir": directory, "main": main, "state": state})
    return {"folders": out, "maxFiles": REVIEW_MAX_FILES, "timeLimitMs": REVIEW_TIME_MAX_MS}


def review_relative(raw):
    if not isinstance(raw, str) or raw == "" or "\0" in raw or os.path.isabs(raw):
        raise HelperError("invalid", "path must be relative to the folder")
    norm = os.path.normpath(raw)
    if norm in (".", "..") or norm.startswith("../"):
        raise HelperError("forbidden", "path is outside the folder")
    return norm


def review_inside(real, path):
    parent = os.path.realpath(os.path.join(real, os.path.dirname(path)))
    if not inside(parent, real):
        raise HelperError("forbidden", "path resolves outside the folder")


def review_untracked_patch(real, path):
    full = os.path.join(real, path)
    try:
        st = os.lstat(full)
    except OSError:
        return {"diff": None, "binary": False}
    if stat.S_ISLNK(st.st_mode):
        try:
            target = os.readlink(full)
        except OSError:
            target = ""
        return {"diff": None, "binary": False, "symlink": target[:300]}
    fd, _problem = open_regular(full)
    if fd is None:
        return {"diff": None, "binary": False}
    try:
        size = os.fstat(fd).st_size
        if size > REVIEW_DIFF_MAX_BYTES:
            return {"diff": None, "binary": True} if review_sniff(fd) else {"diff": None, "binary": False, "tooLarge": True}
        data = os.pread(fd, size, 0)
    finally:
        os.close(fd)
    if b"\0" in data[:REVIEW_SNIFF_BYTES]:
        return {"diff": None, "binary": True}
    text = data.decode("utf-8", "replace")
    lines = text.split("\n")
    ends_open = text != "" and not text.endswith("\n")
    if text.endswith("\n"):
        lines.pop()
    shown = path.replace("\n", " ")
    head = ["diff --git a/" + shown + " b/" + shown, "new file mode 100644", "--- /dev/null", "+++ b/" + shown]
    if text == "":
        return {"diff": "\n".join(head) + "\n", "binary": False}
    body = ["@@ -0,0 +1," + str(len(lines)) + " @@"] + ["+" + line for line in lines]
    if ends_open:
        body.append("\\ No newline at end of file")
    return {"diff": "\n".join(head + body) + "\n", "binary": False}


def cmd_review_diff(args):
    workspace = review_workspace(args)
    folder = args.get("folder")
    if folder not in [workspace["dir"]] + [item["dir"] for item in workspace["attached"]]:
        raise HelperError("forbidden", "folder is neither this workspace's main folder nor one of its attached folders")
    path = review_relative(args.get("path"))
    origin = review_relative(args.get("from")) if args.get("from") is not None else None
    real = os.path.realpath(folder)
    if attached_problem(real) is not None:
        raise HelperError("not-found", "folder is gone")
    review_inside(real, path)
    if origin is not None:
        review_inside(real, origin)
    deadline = review_deadline(args)
    try:
        repo, failed = review_prepare(real, deadline)
        if failed is not None:
            return {"diff": None, "binary": False, "failed": failed}
        base = repo["base"]
        extra = repo["extra"]
        pathspec = ([origin] if origin is not None else []) + [path]
        code, out, err, truncated = review_git(["diff", base, "-M", "--relative", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", "--no-color", "--src-prefix=a/", "--dst-prefix=b/", "--"] + pathspec, real, deadline, REVIEW_DIFF_MAX_BYTES, extra)
        if truncated:
            return {"diff": None, "binary": False, "tooLarge": True}
        if code != 0:
            return {"diff": None, "binary": False, "failed": review_failed(code, err)}
        if out.strip() == b"":
            code, listed, err, _truncated = review_git(["ls-files", "-z", "--", path], real, deadline, 4096, extra)
            if code != 0:
                return {"diff": None, "binary": False, "failed": review_failed(code, err)}
            if listed == b"":
                return review_untracked_patch(real, path)
            return {"diff": None, "binary": False}
    except ReviewNoGit:
        return {"diff": None, "binary": False, "failed": {"kind": "no-git"}}
    except ReviewTimeout:
        return {"diff": None, "binary": False, "failed": {"kind": "timeout"}}
    head = out.split(b"\n@@", 1)[0]
    if b"\nBinary files " in b"\n" + head or b"\nGIT binary patch" in b"\n" + head:
        return {"diff": None, "binary": True}
    return {"diff": out.decode("utf-8", "replace"), "binary": False}


# ~/.orbita-shared/team.json：这个账号装着的团队（一个账号至多一个）。每台电脑上一份，合并只在这里做：
# {"v": 1, "id": "tm-<16 hex>", "self": "pc-<12 hex>"（这个账号是团队的哪台电脑）, "name": <戳>,
#  "members": [{"id", "createdAt", "keys": ["<类型> <本体>"], "name": <戳>, "role": <戳>, "picture": <戳>}],
#  "removed": [{"id", "name", "at", "by", "keys", "pending": ["pc-…"]}],
#  "computers": [{"id", "addedAt", "name": <戳>, "account": <戳>, "addresses": <戳>, "fingerprints": <戳>}],
#  "dropped": [{"id", "at"}], "clock": {"pc-…": n}, "conflicts": [...], "projected": {...}}
# 戳 = {"v": 值, "c": 写它的电脑, "n": 那台的第几次改动, "t": 那台的钟}。每台电脑只给自己的计数加一；clock 是见过的每台的最大计数。
# 合并一项：对方见过我这个戳（clock[c] >= n）而我没见过它的 → 它的新；都没见过对方的 → 分开时各改了一次：
#   t 大的留下（一样就按 c、n），另一次记进 conflicts（不悄悄丢）。钥匙只增不减（并集），移除了的人永远不回来：
#   removed 里的 id 不进 members（名册里谁还列着他都不算），也不能再起名（removed.json，老助手也认）。
# 名册仍是 people.json（老助手、老客户端、route-set 等只读它）：每次在锁里先把 people.json 里别人（老命令）改过的吸收进来
#   （和 projected——上次写进 people.json 的样子——比，不一样的就是这台上的新改动），合并，再把团队记录写回 people.json。
# authorized_keys 只动团队记录里认得的钥：成员的钥缺了补上；移除了的人的钥（且没有还在的成员在用）删掉；别的行一律不碰。
#   这台删干净了才把自己从那条移除的 pending 里去掉。

TEAM_FORMAT = 1
TEAM_ID_RE = re.compile(r"^tm-[0-9a-f]{16}\Z")
TEAM_PC_RE = re.compile(r"^pc-[0-9a-f]{12}\Z")
TEAM_ROLES = ("manager", "inviter", "member")
MAX_TEAM_NAME = 40
MAX_TEAM_COMPUTERS = 32
MAX_TEAM_REMOVED = 500
MAX_TEAM_CONFLICTS = 20
MAX_TEAM_ADDRESSES = 8
MAX_TEAM_FINGERPRINTS = 8
MAX_TEAM_MEMBERS = 500
TEAM_FINGERPRINT_RE = re.compile(r"^SHA256:[A-Za-z0-9+/]{43}\Z")


def team_path(home):
    return os.path.join(shared_dir(home), "team.json")


def team_new_id(prefix, nbytes):
    return prefix + binascii.hexlify(os.urandom(nbytes)).decode("ascii")


def team_clean_name(value):
    name = clean_person_name(value)
    return name if name is not None and len(name) <= MAX_TEAM_NAME else None


def team_new_name(value):
    name = team_clean_name(value)
    return None if name is None or name_refused(name) else name


def team_clean_keys(raw):
    keys = []
    for item in raw if isinstance(raw, list) else []:
        parsed = clean_public_key(item) if isinstance(item, str) else None
        if parsed is not None:
            line = parsed[0] + " " + parsed[1]
            if line not in keys:
                keys.append(line)
    return sorted(keys)[:MAX_PERSON_KEYS]


def team_clean_value(field, value):
    if field == "name":
        return team_clean_name(value)
    if field == "role":
        return value if value in TEAM_ROLES else None
    if field == "picture":
        if value is None:
            return ("none",)
        return value if isinstance(value, str) and PICTURE_MARK_RE.match(value) is not None else None
    if field == "account":
        if value is None:
            return ("none",)
        return value if isinstance(value, str) and LOGIN_NAME_RE.match(value) is not None else None
    if field == "addresses":
        if not isinstance(value, list):
            return None
        out = []
        for item in value[:MAX_TEAM_ADDRESSES]:
            if isinstance(item, str) and is_ssh_address(item) and item not in out:
                out.append(item)
        return out
    if field == "fingerprints":
        if not isinstance(value, list):
            return None
        return [item for item in value[:MAX_TEAM_FINGERPRINTS] if isinstance(item, str) and TEAM_FINGERPRINT_RE.match(item) is not None]
    return None


def team_clean_stamp(field, raw):
    if not isinstance(raw, dict):
        return None
    value = team_clean_value(field, raw.get("v"))
    if value is None:
        return None
    writer = raw.get("c")
    if not isinstance(writer, str) or TEAM_PC_RE.match(writer) is None or not is_count(raw.get("n")) or raw.get("n") < 1 or not is_count(raw.get("t")):
        return None
    return {"v": None if value == ("none",) else value, "c": writer, "n": raw["n"], "t": raw["t"]}


def team_clean_record(raw):
    # 过了 ssh 边界或读自磁盘：不合格的条目丢掉，骨架不对是 None
    if not isinstance(raw, dict) or raw.get("v") != TEAM_FORMAT:
        return None
    team_id = raw.get("id")
    name = team_clean_stamp("name", raw.get("name"))
    if not isinstance(team_id, str) or TEAM_ID_RE.match(team_id) is None or name is None:
        return None
    clock = {}
    raw_clock = raw.get("clock")
    for writer, count in (raw_clock.items() if isinstance(raw_clock, dict) else []):
        if isinstance(writer, str) and TEAM_PC_RE.match(writer) is not None and is_count(count):
            clock[writer] = count
    removed = []
    gone = set()
    for item in raw.get("removed") if isinstance(raw.get("removed"), list) else []:
        if not isinstance(item, dict) or not isinstance(item.get("id"), str) or PERSON_ID_RE.match(item["id"]) is None or item["id"] in gone:
            continue
        gone.add(item["id"])
        pending = [each for each in item.get("pending", []) if isinstance(each, str) and TEAM_PC_RE.match(each) is not None] if isinstance(item.get("pending"), list) else []
        by = item.get("by")
        removed.append({
            "id": item["id"],
            "name": team_clean_name(item.get("name")) or "?",
            "at": item["at"] if is_count(item.get("at")) else 0,
            "by": by if isinstance(by, str) and PERSON_ID_RE.match(by) is not None else "",
            "keys": team_clean_keys(item.get("keys")),
            "pending": sorted(set(pending)),
        })
        unkeyed = [each for each in item.get("unkeyed", []) if isinstance(each, str) and TEAM_PC_RE.match(each) is not None] if isinstance(item.get("unkeyed"), list) else []
        if unkeyed:
            removed[-1]["unkeyed"] = sorted(set(unkeyed))[:MAX_TEAM_COMPUTERS]
    members = []
    seen = set()
    for item in raw.get("members") if isinstance(raw.get("members"), list) else []:
        if not isinstance(item, dict) or not isinstance(item.get("id"), str) or PERSON_ID_RE.match(item["id"]) is None:
            continue
        if item["id"] in seen or item["id"] in gone:
            continue
        stamps = dict((field, team_clean_stamp(field, item.get(field))) for field in ("name", "role", "picture"))
        if stamps["name"] is None or stamps["role"] is None:
            continue
        seen.add(item["id"])
        member = {"id": item["id"], "createdAt": item["createdAt"] if is_count(item.get("createdAt")) else 0, "keys": team_clean_keys(item.get("keys"))}
        member.update((field, stamp) for field, stamp in stamps.items() if stamp is not None)
        members.append(member)
        if len(members) >= MAX_TEAM_MEMBERS:
            break
    dropped = []
    dropped_ids = set()
    for item in raw.get("dropped") if isinstance(raw.get("dropped"), list) else []:
        if isinstance(item, dict) and isinstance(item.get("id"), str) and TEAM_PC_RE.match(item["id"]) is not None and item["id"] not in dropped_ids:
            dropped_ids.add(item["id"])
            dropped.append({"id": item["id"], "at": item["at"] if is_count(item.get("at")) else 0})
    computers = []
    for item in raw.get("computers") if isinstance(raw.get("computers"), list) else []:
        if not isinstance(item, dict) or not isinstance(item.get("id"), str) or TEAM_PC_RE.match(item["id"]) is None:
            continue
        if item["id"] in dropped_ids or any(each["id"] == item["id"] for each in computers):
            continue
        stamps = dict((field, team_clean_stamp(field, item.get(field))) for field in ("name", "account", "addresses", "fingerprints"))
        if stamps["name"] is None:
            continue
        computer = {"id": item["id"], "addedAt": item["addedAt"] if is_count(item.get("addedAt")) else 0}
        computer.update((field, stamp) for field, stamp in stamps.items() if stamp is not None)
        computers.append(computer)
        if len(computers) >= MAX_TEAM_COMPUTERS:
            break
    conflicts = []
    for item in raw.get("conflicts") if isinstance(raw.get("conflicts"), list) else []:
        if not isinstance(item, dict) or item.get("field") not in ("name", "role", "picture", "team-name") or not is_count(item.get("at")):
            continue
        person = item.get("person")
        conflicts.append({
            "person": person if isinstance(person, str) and PERSON_ID_RE.match(person) is not None else None,
            "field": item["field"],
            "kept": clean_str(item.get("kept"), 80),
            "lost": clean_str(item.get("lost"), 80),
            "at": item["at"],
        })
    record = {"v": TEAM_FORMAT, "id": team_id, "name": name, "members": members, "removed": removed[-MAX_TEAM_REMOVED:],
              "computers": computers, "dropped": dropped, "clock": clock, "conflicts": conflicts[-MAX_TEAM_CONFLICTS:]}
    self_id = raw.get("self")
    if isinstance(self_id, str) and TEAM_PC_RE.match(self_id) is not None:
        record["self"] = self_id
    projected = raw.get("projected")
    if isinstance(projected, dict):
        record["projected"] = dict((pid, view) for pid, view in projected.items() if isinstance(pid, str) and PERSON_ID_RE.match(pid) is not None and isinstance(view, dict))
    return record


def read_team(home):
    # 不在 = 还没有团队；在却读不出、或不是这一版认得的团队记录（可能是更新的 Orbita 写的）：失败，不另起一个团队盖掉它
    raw = read_json_strict(team_path(home), "team.json")
    if raw is None:
        return None
    record = team_clean_record(raw)
    if record is None:
        raise unreadable_file("team.json")
    return record


def team_stamp(record, value):
    writer = record["self"]
    record["clock"][writer] = record["clock"].get(writer, 0) + 1
    return {"v": value, "c": writer, "n": record["clock"][writer], "t": now_ms()}


def team_known(stamp, clock):
    return clock.get(stamp["c"], 0) >= stamp["n"]


def team_value_text(value):
    if isinstance(value, list):
        return ", ".join(value)
    return "" if value is None else str(value)


def team_pick(a, b, clock_a, clock_b, conflicts, person, field):
    # a 是这边的、b 是对方的；都可能是 None（那一边没有这一项）
    if a is None or b is None:
        return a if b is None else b
    if a["c"] == b["c"] and a["n"] == b["n"]:
        return a
    a_seen = team_known(a, clock_b)
    b_seen = team_known(b, clock_a)
    if a_seen and not b_seen:
        return b
    if b_seen and not a_seen:
        return a
    winner, loser = (a, b) if (a["t"], a["c"], a["n"]) >= (b["t"], b["c"], b["n"]) else (b, a)
    if winner["v"] != loser["v"] and field in ("name", "role", "picture", "team-name"):
        note = {"person": person, "field": field, "kept": team_value_text(winner["v"])[:80], "lost": team_value_text(loser["v"])[:80], "at": winner["t"]}
        if note not in conflicts:
            conflicts.append(note)
    return winner


def team_merge(mine, theirs):
    # mine 是这台的（有 self 与 projected），theirs 是带来的；回新的一份，两边的改动都在
    clock_a = mine["clock"]
    clock_b = theirs["clock"]
    conflicts = list(mine["conflicts"])
    for note in theirs["conflicts"]:
        if note not in conflicts:
            conflicts.append(note)
    removed = {}
    for item in mine["removed"] + theirs["removed"]:
        have = removed.get(item["id"])
        if have is None:
            removed[item["id"]] = dict(item, keys=list(item["keys"]), pending=list(item["pending"]))
            continue
        have["keys"] = team_clean_keys(have["keys"] + item["keys"])
        have["pending"] = sorted(set(have["pending"]) & set(item["pending"]))
        unkeyed = set(have.get("unkeyed", [])) | set(item.get("unkeyed", []))
        if unkeyed:
            have["unkeyed"] = sorted(unkeyed)[:MAX_TEAM_COMPUTERS]
        have["at"] = min(have["at"], item["at"]) if have["at"] and item["at"] else max(have["at"], item["at"])
        if not have["by"]:
            have["by"] = item["by"]
    members = []
    theirs_members = dict((item["id"], item) for item in theirs["members"])
    order = [item["id"] for item in mine["members"]] + [item["id"] for item in theirs["members"] if item["id"] not in set(each["id"] for each in mine["members"])]
    mine_members = dict((item["id"], item) for item in mine["members"])
    for pid in order:
        a = mine_members.get(pid)
        b = theirs_members.get(pid)
        if pid in removed:
            # 别的电脑记下的移除可能没带钥（keys 为空）：这台名册里记着他的钥一并算进去，team_apply_keys 才删得到
            removed[pid]["keys"] = team_clean_keys(removed[pid]["keys"] + (a or {}).get("keys", []) + (b or {}).get("keys", []))
            continue
        if a is None or b is None:
            members.append(dict(a or b))
            continue
        merged = {"id": pid, "createdAt": min(x for x in (a["createdAt"], b["createdAt"]) if x) if (a["createdAt"] or b["createdAt"]) else 0,
                  "keys": team_clean_keys(a["keys"] + b["keys"])}
        for field in ("name", "role", "picture"):
            stamp = team_pick(a.get(field), b.get(field), clock_a, clock_b, conflicts, pid, field)
            if stamp is not None:
                merged[field] = stamp
        members.append(merged)
    dropped = dict((item["id"], item) for item in mine["dropped"])
    for item in theirs["dropped"]:
        dropped.setdefault(item["id"], item)
    computers = []
    theirs_computers = dict((item["id"], item) for item in theirs["computers"])
    mine_ids = set(item["id"] for item in mine["computers"])
    for item in mine["computers"] + [each for each in theirs["computers"] if each["id"] not in mine_ids]:
        if item["id"] in dropped:
            continue
        other = theirs_computers.get(item["id"]) if item["id"] in mine_ids else None
        if other is None:
            computers.append(dict(item))
            continue
        merged = {"id": item["id"], "addedAt": min(item["addedAt"], other["addedAt"]) if item["addedAt"] and other["addedAt"] else max(item["addedAt"], other["addedAt"])}
        for field in ("name", "account", "addresses", "fingerprints"):
            stamp = team_pick(item.get(field), other.get(field), clock_a, clock_b, conflicts, None, field)
            if stamp is not None:
                merged[field] = stamp
        computers.append(merged)
    for item in removed.values():
        item["pending"] = [each for each in item["pending"] if each not in dropped]
    clock = dict(clock_a)
    for writer, count in clock_b.items():
        clock[writer] = max(clock.get(writer, 0), count)
    record = {
        "v": TEAM_FORMAT,
        "id": mine["id"],
        "name": team_pick(mine["name"], theirs["name"], clock_a, clock_b, conflicts, None, "team-name"),
        "members": members,
        "removed": sorted(removed.values(), key=lambda item: (item["at"], item["id"]))[-MAX_TEAM_REMOVED:],
        "computers": computers,
        "dropped": sorted(dropped.values(), key=lambda item: (item["at"], item["id"])),
        "clock": clock,
        "conflicts": sorted(conflicts, key=lambda item: item["at"])[-MAX_TEAM_CONFLICTS:],
    }
    if "self" in mine:
        record["self"] = mine["self"]
    if "projected" in mine:
        record["projected"] = mine["projected"]
    return record


def team_ensure_manager(record):
    # 分开时两台各撤了一位管理员：合起来一个都不剩就按起名先后补上最早的那位（记进 conflicts）
    if not record["members"] or any(item["role"]["v"] == "manager" for item in record["members"]):
        return
    first = min(record["members"], key=lambda item: (item["createdAt"] or 1 << 62, item["id"]))
    lost = first["role"]["v"]
    first["role"] = team_stamp(record, "manager")
    record["conflicts"] = (record["conflicts"] + [{"person": first["id"], "field": "role", "kept": "manager", "lost": lost, "at": first["role"]["t"]}])[-MAX_TEAM_CONFLICTS:]


def team_role_of(entry):
    if entry.get("manager") is True:
        return "manager"
    return "inviter" if entry.get("invite") is True else "member"


def team_entry_view(entry):
    mark = entry.get("picture")
    return {
        "name": clean_person_name(entry.get("name")),
        "role": team_role_of(entry),
        "picture": mark if isinstance(mark, str) and PICTURE_MARK_RE.match(mark) is not None else None,
    }


def team_self_facts(home):
    lines = read_lines(home)
    addresses = []
    for line in lines:
        if line["address"] not in addresses:
            addresses.append(line["address"])
    try:
        fingerprints = [item["fingerprint"] for item in cmd_host_keys({})["keys"]]
    except Exception:
        fingerprints = []
    account = login_name()
    return {"account": account if LOGIN_NAME_RE.match(account or "") is not None else None, "addresses": addresses[:MAX_TEAM_ADDRESSES], "fingerprints": fingerprints[:MAX_TEAM_FINGERPRINTS]}


def team_refresh_self(home, record, address=None):
    # 这台自己报：账号、记着的线路地址（在前）、主机指纹。客户端连它用的地址（address）没记过就补在后面
    mine = next((item for item in record["computers"] if item["id"] == record["self"]), None)
    if mine is None:
        return
    facts = team_self_facts(home)
    known = list((mine.get("addresses") or {}).get("v") or [])
    if isinstance(address, str) and is_ssh_address(address) and address not in known:
        known.append(address)
    facts["addresses"] = (facts["addresses"] + [item for item in known if item not in facts["addresses"]])[:MAX_TEAM_ADDRESSES]
    if not facts["addresses"]:
        facts.pop("addresses")
    for field, value in facts.items():
        current = mine.get(field)
        if current is None or current["v"] != value:
            mine[field] = team_stamp(record, value)


def team_migrate(home, entries, seed_name):
    # 升级前的名册：这个账号就是一个只有这一台的团队，团队名取这台的名字。在名册的锁里做：第一个来的定团队 id，之后的都读它
    valid = roster_valid(entries)
    if not valid:
        return None
    self_id = team_new_id("pc-", 6)
    record = {"v": TEAM_FORMAT, "id": team_new_id("tm-", 8), "self": self_id, "members": [], "removed": [], "computers": [],
              "dropped": [], "clock": {}, "conflicts": [], "projected": {}}
    name = team_new_name(seed_name) or team_new_name(platform.node().split(".")[0]) or "Orbita"
    record["name"] = team_stamp(record, name)
    record["computers"].append({"id": self_id, "addedAt": now_ms(), "name": team_stamp(record, name)})
    has_manager = any(entry.get("manager") is True for entry in valid)
    first = first_manager(valid)
    for entry in valid:
        view = team_entry_view(entry)
        role = view["role"] if has_manager else ("manager" if entry is first else view["role"])
        created = entry.get("createdAt")
        record["members"].append({
            "id": entry["id"], "createdAt": created if is_count(created) else 0,
            "keys": team_clean_keys([key_type + " " + body for key_type, body in entry_keys(entry)]),
            "name": team_stamp(record, view["name"]), "role": team_stamp(record, role), "picture": team_stamp(record, view["picture"]),
        })
    for former in read_entries_raw(home, "removed"):
        pid = former.get("id")
        if isinstance(pid, str) and PERSON_ID_RE.match(pid) is not None and not any(item["id"] == pid for item in record["members"]):
            record["removed"].append({"id": pid, "name": team_clean_name(former.get("name")) or "?", "at": former.get("removedAt") if is_count(former.get("removedAt")) else 0,
                                      "by": "", "keys": [], "pending": []})
    return record


def team_absorb(home, record, entries):
    # people.json 里老命令（name-set、mark-set、person-remove、picture-*）留下的改动记成这台的改动
    projected = record.get("projected", {})
    members = dict((item["id"], item) for item in record["members"])
    gone = set(item["id"] for item in record["removed"])
    valid = roster_valid(entries)
    present = set()
    for entry in valid:
        pid = entry["id"]
        if pid in gone:
            continue
        present.add(pid)
        view = team_entry_view(entry)
        keys = team_clean_keys([key_type + " " + body for key_type, body in entry_keys(entry)])
        member = members.get(pid)
        if member is None:
            created = entry.get("createdAt")
            member = {"id": pid, "createdAt": created if is_count(created) else now_ms(), "keys": keys,
                      "name": team_stamp(record, view["name"]), "role": team_stamp(record, view["role"]), "picture": team_stamp(record, view["picture"])}
            record["members"].append(member)
            members[pid] = member
            continue
        member["keys"] = team_clean_keys(member["keys"] + keys)
        before = projected.get(pid)
        for field in ("name", "role", "picture"):
            base = before.get(field) if isinstance(before, dict) and field in before else (member.get(field) or {}).get("v")
            if view[field] != base and (member.get(field) is None or member[field]["v"] != view[field]):
                member[field] = team_stamp(record, view[field])
    former = read_former(home)
    for pid in list(members):
        if pid in present or pid not in projected or pid not in former:
            continue
        member = members.pop(pid)
        record["members"] = [item for item in record["members"] if item["id"] != pid]
        record["removed"].append({"id": pid, "name": member["name"]["v"], "at": now_ms(), "by": "", "keys": member["keys"],
                                  "pending": [item["id"] for item in record["computers"] if item["id"] != record["self"]]})
        team_stamp(record, None)


def team_project(home, record, entries):
    # 团队记录 → people.json：已有条目里不认识的键（线路报告等）原样留着；移除了的人记进 removed.json
    by_id = dict((entry.get("id"), entry) for entry in entries if isinstance(entry, dict))
    gone = dict((item["id"], item) for item in record["removed"])
    out = []
    projected = {}
    pictures = picture_marks(entries)
    for member in record["members"]:
        entry = by_id.get(member["id"])
        entry = dict(entry) if entry is not None else {"id": member["id"], "createdAt": member["createdAt"] or now_ms()}
        entry["name"] = member["name"]["v"]
        entry["updatedAt"] = max(entry.get("updatedAt", 0) if is_count(entry.get("updatedAt")) else 0, member["name"]["t"])
        role = member["role"]["v"]
        for mark, wanted in (("manager", role == "manager"), ("invite", role == "inviter")):
            if wanted:
                entry[mark] = True
            elif mark in entry:
                del entry[mark]
        if member["keys"]:
            entry["keys"] = list(member["keys"])
        mark = (member.get("picture") or {}).get("v")
        here = pictures.get(member["id"])
        if mark is not None and mark == here:
            entry["picture"] = mark
        elif mark is None and "picture" in entry:
            del entry["picture"]
            drop_picture_file(home, member["id"])
        projected[member["id"]] = {"name": entry["name"], "role": role, "picture": entry.get("picture")}
        out.append(entry)
    record["projected"] = projected
    if gone:
        def remember(former):
            have = set(item.get("id") for item in former)
            for item in gone.values():
                if item["id"] not in have:
                    former.append({"id": item["id"], "name": item["name"], "removedAt": item["at"] or now_ms()})
            return former[-MAX_FORMER:], None

        mutate_entries(home, "removed", remember)
        for pid in gone:
            if pid in by_id:
                drop_picture_file(home, pid)
    return out


def team_apply_keys(home, record, spared=frozenset()):
    # 回 (这台改成了没有, authorized_keys 里见到的被移除者的钥，删了的和因为别人也在用而留下的都算)。只动团队记录里认得的钥
    wanted = set()
    for member in record["members"]:
        for line in member["keys"]:
            parsed = clean_public_key(line)
            if parsed is not None:
                wanted.add((parsed[0], parsed[1]))
    doomed = set()
    for item in record["removed"]:
        for line in item["keys"]:
            parsed = clean_public_key(line)
            if parsed is not None:
                doomed.add((parsed[0], parsed[1]))
    theirs = set(doomed)
    doomed -= wanted | set(spared)
    seen = set()

    def drop(line):
        key = authorized_line_key(line)
        if key in theirs:
            seen.add(key)
        return key in doomed

    try:
        if theirs:
            rewrite_authorized(home, drop)
        for key_type, body in sorted(wanted):
            append_authorized(home, key_type, body, key_type + " " + body + " orbita-team-" + record["id"][3:])
    except (OSError, HelperError):
        keys_unwritten()
        return False, seen
    return True, seen


def keys_unwritten():
    # 在 team_locked 里：authorized_keys 该改没改成。名册与团队记录照写（别的电脑照样收到这次改动），回执带 halfChanged 点名它
    if UNDO is not None:
        UNDO.keys_unwritten = True


def team_finish(home, record, entries, spared=frozenset()):
    team_ensure_manager(record)
    new_entries = team_project(home, record, entries)
    applied, seen = team_apply_keys(home, record, spared)
    if applied:
        for item in record["removed"]:
            if record["self"] in item["pending"]:
                item["pending"] = [each for each in item["pending"] if each != record["self"]]
                # 这台上一把对方的钥匙都不在（没记过、或已经被删）：对方手里要是另有能连上的钥匙，照样连得上
                theirs = set((parsed[0], parsed[1]) for parsed in (clean_public_key(line) for line in item["keys"]) if parsed is not None)
                if not theirs & seen:
                    item["unkeyed"] = sorted(set(item.get("unkeyed", [])) | {record["self"]})
    record["removed"] = record["removed"][-MAX_TEAM_REMOVED:]
    return new_entries


def team_locked(home, change):
    # 名册那把锁（people.lock）：people.json 与 team.json 一起改。change(record, entries) 回 (新 record 或 None, 新 entries 或 None, 结果)。
    # change 还会改 invites.json、removed.json 与 authorized_keys。中途哪一步失败：只撤这一次真改过的（Undo），
    # 别的进程在这期间做成的登记、邀请、加钥一概不动；一样都没改过的什么都不撤；撤不完整的在回执里点名
    global UNDO
    ensure_dir0700(shared_dir(home))
    with locked_file(os.path.join(shared_dir(home), "people.lock")) as lock:
        undo = UNDO = Undo(home)
        box = []

        def mutate(entries):
            record, new_entries, result = change(read_team(home), entries)
            box.append((record, result))
            return new_entries, None

        try:
            rewrite_entries(os.path.join(shared_dir(home), "people.json"), "people", "people.json", mutate, understood=person_entry_ok)
            record, result = box[0]
            if record is not None:
                write_shared_json(team_path(home), record)
        except BaseException as error:
            UNDO = None
            left = undo.revert()
            if left:
                code = error.code if isinstance(error, HelperError) else "internal"
                said = error.message if isinstance(error, HelperError) else type(error).__name__ + ": " + str(error)
                raise HelperError(code, "left half-changed: " + ", ".join(left) + " (" + said + ")")
            raise
        UNDO = None
        undo.commit()
        fcntl.flock(lock.fileno(), fcntl.LOCK_UN)
    if undo.keys_unwritten and isinstance(result, dict):
        result["halfChanged"] = ["~/.ssh/authorized_keys"]
    return result


def shown_path(home, path):
    top = home.rstrip("/") + "/"
    return "~/" + path[len(top):] if path.startswith(top) else path


def line_text(line):
    return line.rstrip(b"\r\n")


def invites_unreadable_as(home):
    # invites.json 读得出：None。读不出：那一项的 lstat（设备、inode、ctime），好过又坏（换过、写过）就对不上
    try:
        read_entries_raw(home, "invites")
        return None
    except HelperError:
        pass
    try:
        info = os.lstat(os.path.join(shared_dir(home), "invites.json"))
    except OSError as error:
        return ("lstat", error.errno)
    return (info.st_dev, info.st_ino, info.st_ctime_ns)


class Undo:
    # 一次 team_locked 里真改过的：条目文件按条（id）、authorized_keys 按行（team.json 是最后一笔，不记）。
    # 撤回时每一处都核对「现在还是这一次写下的样子」才换回，别人后来改过的留着
    def __init__(self, home):
        self.home = home
        self.steps = []
        self.later = []
        self.keys_unwritten = False
        self.started = now_ms()
        # 开始时 invites.json 就读不出、撤回时那一项还是原样：登记命令同样读不出、登记不了，撤回时不用它也知道这期间没人登记
        self.invites_broken = invites_unreadable_as(home)

    def commit(self):
        for action in self.later:
            action()

    def revert(self):
        left = []
        invites = os.path.join(shared_dir(self.home), "invites.json")
        for step in reversed(self.steps):
            try:
                if step["kind"] == "entries" and step["path"] != invites:
                    if step["lock"] is None:
                        self.revert_entries(step)
                    else:
                        with locked_file(step["lock"]):
                            self.revert_entries(step)
            except (OSError, HelperError):
                left.append(shown_path(self.home, step["path"]))
        own = [step for step in self.steps if step["kind"] == "entries" and step["path"] == invites]
        keys = [step for step in self.steps if step["kind"] == "keys"]
        if own or keys:
            try:
                with locked_file(os.path.join(shared_dir(self.home), "invites.lock")):
                    for step in reversed(own):
                        try:
                            self.revert_entries(step)
                        except (OSError, HelperError):
                            left.append(shown_path(self.home, invites))
                    if keys:
                        try:
                            if self.revert_keys(keys):
                                left += [shown_path(self.home, invites), "~/.ssh/authorized_keys"]
                        except (OSError, HelperError):
                            left.append("~/.ssh/authorized_keys")
            except OSError:
                left.append(shown_path(self.home, invites))
                if keys:
                    left.append("~/.ssh/authorized_keys")
        return sorted(set(left))

    def revert_entries(self, step):
        path = step["path"]
        raw = read_entries_at(path, step["key"], step["shown"], step["code"], step["version"])
        if raw is None:
            return
        current = [entry for entry in raw[step["key"]] if step["understood"](entry)]
        foreign = [entry for entry in raw[step["key"]] if not step["understood"](entry)]
        out = undo_entries(current, step["before"], step["after"])
        if out == current:
            return
        whole = dict(raw)
        whole[step["key"]] = out + foreign
        if not step["existed"] and not out and not foreign and set(whole.keys()) <= {step["key"], "v"}:
            os.unlink(path)
            return
        write_json_file(path, whole, step["indent"])

    def revert_keys(self, steps):
        added = []
        removed = []
        for step in steps:
            for line, prev, kept_prev in step["removed"]:
                text = line_text(line)
                if text in added:
                    added.remove(text)
                else:
                    removed.append((line, prev, kept_prev))
            for line in step["added"]:
                text = line_text(line)
                match = next((item for item in removed if line_text(item[0]) == text), None)
                if match is not None:
                    removed.remove(match)
                else:
                    added.append(text)
        # 回 True = 撤是撤了，却没法核对这期间有没有人登记（invites.json 是中途才读不出的）
        if not added and not removed:
            return False
        # 这一次加的行都撤掉，只留一种：这一次进行当中，登记命令拿邀请登记了同一把钥（钥已经在，它不再加一行）。
        # 早先登记过、后来又被移出的钥不算。invites.json 读不出就核对不了：照样撤（不留没人认的登录行），中途才读不出的报出来
        try:
            entries = read_entries_raw(self.home, "invites")
            unsure = False
        except HelperError:
            entries = []
            unsure = self.invites_broken is None or invites_unreadable_as(self.home) != self.invites_broken
        now = now_ms()
        live = set(entry["id"] for entry in entries if invite_is_live(entry, now))
        took = set(invite_clean_key(entry["by"]) for entry in entries
                   if invite_valid(entry) and entry["state"] == "used" and isinstance(entry.get("by"), str)
                   and is_count(entry.get("closedAt")) and entry["closedAt"] >= self.started)
        doomed = {}
        for text in added:
            key = authorized_line_key(text)
            if key is None or key[0] + " " + key[1] not in took:
                doomed[text] = doomed.get(text, 0) + 1

        def drop(line):
            text = line_text(line)
            if doomed.get(text, 0) > 0:
                doomed[text] -= 1
                return True
            return False

        def put_back(kept):
            for line, prev, kept_prev in removed:
                invite_id = invite_line_id(line)
                if invite_id is not None and invite_id not in live:
                    continue
                key = authorized_line_key(line)
                if key is not None and any(authorized_line_key(each) == key for each in kept):
                    continue
                at = None
                for anchor in (prev, kept_prev):
                    if anchor is None:
                        at = 0
                        break
                    found = next((index for index, each in enumerate(kept) if line_text(each) == line_text(anchor)), None)
                    if found is not None:
                        at = found + 1
                        break
                if at is None:
                    at = len(kept)
                if at > 0 and not kept[at - 1].endswith(b"\n"):
                    kept[at - 1] = kept[at - 1] + b"\n"
                kept.insert(at, line if line.endswith(b"\n") or at == len(kept) else line + b"\n")
            return kept

        rewrite_authorized(self.home, drop, edit=put_back)
        return unsure and len(added) > 0


def entry_identity(entry):
    if isinstance(entry, dict) and isinstance(entry.get("id"), str):
        return ("id", entry["id"])
    return ("json", json.dumps(entry, sort_keys=True))


def undo_entries(current, before, after):
    # 这一次加的（现在还是加时的样子）拿掉、改的（现在还是改后的样子）换回、删的（没人再加回来）放回原处；别的原样
    was = dict((entry_identity(entry), entry) for entry in before)
    now = dict((entry_identity(entry), entry) for entry in after)
    out = []
    for entry in current:
        key = entry_identity(entry)
        if key in now and entry == now[key]:
            if key not in was:
                continue
            if was[key] != now[key]:
                out.append(json_copy(was[key]))
                continue
        out.append(entry)
    order = [entry_identity(entry) for entry in before]
    for index, entry in enumerate(before):
        key = order[index]
        if key in now or any(entry_identity(each) == key for each in out):
            continue
        at = 0
        for back in range(index - 1, -1, -1):
            found = next((spot for spot, each in enumerate(out) if entry_identity(each) == order[back]), None)
            if found is not None:
                at = found + 1
                break
        out.insert(at, json_copy(entry))
    return out


def team_holding(record, entries):
    if record is not None:
        return {"kind": "team", "teamId": record["id"], "name": record["name"]["v"], "members": len(record["members"])}
    count = len(roster_valid(entries))
    return {"kind": "legacy", "members": count} if count > 0 else {"kind": "empty"}


def team_out(record, identity_id):
    view = dict((key, value) for key, value in record.items() if key != "projected")
    member = next((item for item in record["members"] if item["id"] == identity_id), None) if identity_id else None
    return {
        "team": view,
        "self": record["self"],
        "me": None if member is None else {"id": member["id"], "name": member["name"]["v"]},
        "removed": bool(identity_id) and any(item["id"] == identity_id for item in record["removed"]),
    }


def team_identity(args):
    identity_id = args.get("identityId")
    if identity_id is None:
        return None
    if not isinstance(identity_id, str) or PERSON_ID_RE.match(identity_id) is None:
        raise HelperError("invalid", "identityId must be 32 lowercase hex characters")
    return identity_id


def team_record_keys(home, record, identity_id, args):
    member = next((item for item in record["members"] if item["id"] == identity_id), None) if identity_id else None
    if member is None:
        return set()
    keys = reported_keys(home, args)
    member["keys"] = team_clean_keys(member["keys"] + [key_type + " " + body for key_type, body in keys])
    return keys


def cmd_team_get(args):
    # 有名册没团队记录的（升级前）就地迁移；新建的空账号什么都不写，回 holding = empty
    home = os.path.expanduser("~")
    identity_id = team_identity(args)
    seed_name = args.get("seedName")

    def change(record, entries):
        if record is None or "self" not in record:
            record = team_migrate(home, entries, seed_name)
            if record is None:
                return None, None, {"holding": team_holding(None, entries), "team": None}
        else:
            team_absorb(home, record, entries)
        team_refresh_self(home, record, args.get("address"))
        spared = team_record_keys(home, record, identity_id, args)
        new_entries = team_finish(home, record, entries, spared)
        out = team_out(record, identity_id)
        out["holding"] = team_holding(record, entries)
        return record, new_entries, out

    return team_locked(home, change)


def team_require_member(record, identity_id, manager=False):
    if identity_id and any(item["id"] == identity_id for item in record["removed"]):
        raise HelperError("removed", "you were removed from this team")
    member = next((item for item in record["members"] if item["id"] == identity_id), None) if identity_id else None
    if member is None:
        raise HelperError("no-identity", "you are not a member of this team")
    if manager and member["role"]["v"] != "manager":
        raise HelperError("not-manager", "you are no longer a manager of this team")
    return member


def cmd_team_put(args):
    # 带来一份团队记录：合并、写回、按它改名册与 authorized_keys。join 只用在把这个账号加进团队的那一次
    home = os.path.expanduser("~")
    identity_id = team_identity(args)
    incoming = team_clean_record(args.get("team"))
    if incoming is None:
        raise HelperError("invalid", "team is not a valid team record")
    join = args.get("join")
    if join is not None:
        computer_id = join.get("computerId") if isinstance(join, dict) else None
        computer_name = team_new_name(join.get("name")) if isinstance(join, dict) else None
        if not isinstance(computer_id, str) or TEAM_PC_RE.match(computer_id) is None or computer_name is None:
            raise HelperError("invalid", "join needs computerId and name")
    closed = invite_clean_facts(args.get("closedInvites"))
    exchanged = []

    def change(record, entries):
        if record is None or "self" not in record:
            if team_holding(None, entries)["kind"] == "legacy":
                record = team_migrate(home, entries, None)
            elif join is None:
                raise HelperError("no-team", "this account holds no team")
        if record is not None and record["id"] != incoming["id"]:
            raise HelperError("other-team", "this account already holds another team: " + record["name"]["v"])
        if record is None:
            if any(item["id"] == computer_id for item in incoming["dropped"]):
                raise HelperError("invalid", "that computer was removed from the team")
            team_require_member(incoming, identity_id, manager=True)
            record = dict(incoming, self=computer_id, projected={}, conflicts=list(incoming["conflicts"]))
            record["computers"] = [item for item in incoming["computers"] if item["id"] != computer_id] + [{"id": computer_id, "addedAt": now_ms(), "name": None}]
            record["computers"][-1]["name"] = team_stamp(record, computer_name)
        else:
            team_absorb(home, record, entries)
            if record["self"] in set(item["id"] for item in incoming["dropped"]):
                raise HelperError("dropped", "this computer was removed from the team")
            record = team_merge(record, incoming)
        # 邀请的事实在这些检查都过了之后才动：失败的一次什么都不改
        team_require_member(record, identity_id)
        facts, losers, stray = team_invite_exchange(home, closed)
        exchanged.append(facts)
        lost = team_drop_invite_losers(record, losers)
        if identity_id in lost:
            new_entries = team_finish(home, record, entries)
            team_drop_stray_keys(home, record, stray)
            return record, new_entries, None
        team_refresh_self(home, record, args.get("address"))
        spared = team_record_keys(home, record, identity_id, args)
        new_entries = team_finish(home, record, entries, spared)
        # 在 team_finish 之后：移出名册的那位的钥由 team_apply_keys 删、记下这台见过它（不会误记成 unkeyed），这里只收不在名册里的
        team_drop_stray_keys(home, record, stray)
        return record, new_entries, team_out(record, identity_id)

    out = team_locked(home, change)
    if out is None:
        raise HelperError("removed", "someone else used this invitation first")
    out["closedInvites"] = exchanged[-1]
    return out


def cmd_team_edit(args):
    # 只有管理员：改团队名、改角色、移除一个人、把一台电脑移出团队。在这台上盖戳，之后由客户端带到别的电脑
    home = os.path.expanduser("~")
    identity_id = team_identity(args)
    edit = args.get("edit")
    if not isinstance(edit, dict) or edit.get("kind") not in ("rename", "role", "remove", "drop"):
        raise HelperError("invalid", "edit.kind must be rename, role, remove or drop")
    kind = edit["kind"]

    def change(record, entries):
        if record is None or "self" not in record:
            raise HelperError("no-team", "this account holds no team")
        team_absorb(home, record, entries)
        caller = team_require_member(record, identity_id, manager=True)
        managers = [item for item in record["members"] if item["role"]["v"] == "manager"]
        if kind == "rename":
            name = team_new_name(edit.get("name"))
            if name is None:
                raise HelperError("invalid", "team name must be 1-40 visible characters")
            record["name"] = team_stamp(record, name)
        elif kind in ("role", "remove"):
            target = next((item for item in record["members"] if item["id"] == edit.get("personId")), None)
            if target is None:
                raise HelperError("not-found", "that person is no longer in this team")
            if kind == "role":
                role = edit.get("role")
                if role not in TEAM_ROLES:
                    raise HelperError("invalid", "role must be manager, inviter or member")
                if target["role"]["v"] == "manager" and role != "manager" and len(managers) <= 1:
                    raise HelperError("last-manager", "a team needs at least one manager")
                if target["role"]["v"] != role:
                    target["role"] = team_stamp(record, role)
            else:
                if target["id"] == caller["id"]:
                    raise HelperError("self", "you cannot remove yourself")
                if target["role"]["v"] == "manager" and len(managers) <= 1:
                    raise HelperError("last-manager", "a team needs at least one manager")
                record["members"] = [item for item in record["members"] if item["id"] != target["id"]]
                record["removed"].append({"id": target["id"], "name": target["name"]["v"], "at": now_ms(), "by": caller["id"], "keys": list(target["keys"]),
                                          "pending": sorted(item["id"] for item in record["computers"])})
                team_stamp(record, None)
        else:
            computer_id = edit.get("computerId")
            if not any(item["id"] == computer_id for item in record["computers"]):
                raise HelperError("not-found", "that computer is not in this team")
            if computer_id == record["self"]:
                raise HelperError("invalid", "remove this computer from another computer of the team")
            record["computers"] = [item for item in record["computers"] if item["id"] != computer_id]
            record["dropped"].append({"id": computer_id, "at": now_ms()})
            for item in record["removed"]:
                item["pending"] = [each for each in item["pending"] if each != computer_id]
            team_stamp(record, None)
        spared = team_record_keys(home, record, identity_id, args)
        new_entries = team_finish(home, record, entries, spared)
        return record, new_entries, team_out(record, identity_id)

    return team_locked(home, change)


# 用自己的模型跑的会话（契约在客户端 src/shared/remote-agent.ts）：Orbita 的回合引擎打成的执行器在这里跑，密钥随每一轮经 stdin 来、
# 只进那一轮执行器的内存，这里从不把它写进文件、命令行或环境。
#
#   runner/orbita-runner-v<版本>-<系统>-<处理器>-<sha16>     执行器（核对过 sha256 才改成这个名字，0700）
#   runner/<名字>.gz.part                                   上传到一半的压缩包（只追加，断了从它的长度续传）
#   runner/<名字>.lock                                      上传与收尾都持它（flock）：两个人同时传同一份不互相踩
#   agent/<sid>/session.json   {sessionId, dir, title, createdAt, by, agent:{provider:{id,name,kind?}, modelId, thinkingLevel}}
#                              agent 每一轮改写成这一轮用的（老助手写的只有第一轮的服务与型号、没有 thinkingLevel）
#   agent/<sid>/log.jsonl      头一行 {"orbita":"session-jsonl","version":1}，之后每行一条 Orbita 的记录，只追加
#   agent/<sid>/last.json      最近一轮的结局 {turnId, ok, at}
#   agent/<sid>/pi/            pi 自己的本子；agent/<sid>/attachments/
#   runs/<sid>/<回合>.json      不含密钥的回合信息（给包装进程记账用）；.pid / .started / .ndjson / .log 同 Claude Code 的回合
#
# 引擎在第一句定下：agent/<sid>/ 在就是 Orbita 的会话，start（Claude Code）对它拒；Claude Code 用过的 id 这里拒。

RUNNER_NAME_RE = re.compile(r"^orbita-runner-v([1-9][0-9]{0,5})-(linux|darwin)-(x64|arm64)-([0-9a-f]{16})$")
AGENT_LOG_HEADER = {"orbita": "session-jsonl", "version": 1}
RUNNER_MAX_GZ = 512 * 1024 * 1024
RUNNER_PIPE_DEADLINE_SEC = 10
RUNNER_SIBLINGS_KEPT = 2
RUNNER_SIBLING_IDLE_SEC = 14 * 24 * 3600
AGENT_PROVIDER_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$")
AGENT_MODEL_RE = re.compile(r"^[^\s\x00-\x1f]{1,160}$")
AGENT_THINKING = ("off", "minimal", "low", "medium", "high", "xhigh", "max")
AGENT_WRITE_TOOLS = ("write", "edit")


def runner_dir(home):
    return os.path.join(shared_dir(home), "runner")


def agent_dir(home, sid):
    return os.path.join(shared_dir(home), "agent", sid)


def require_runner_name(args):
    name = args.get("name")
    if not isinstance(name, str) or RUNNER_NAME_RE.match(name) is None:
        raise HelperError("invalid", "runner name is malformed")
    return name


def runner_lock(home, name, shared=False):
    ensure_dir0700(runner_dir(home))
    fd = os.open(os.path.join(runner_dir(home), name + ".lock"), os.O_RDWR | os.O_CREAT, 0o600)
    fcntl.flock(fd, fcntl.LOCK_SH if shared else fcntl.LOCK_EX)
    return fd


def runner_ready(home, name):
    path = os.path.join(runner_dir(home), name)
    return os.path.isfile(path) and os.access(path, os.X_OK)


def part_size(home, name):
    try:
        return os.path.getsize(os.path.join(runner_dir(home), name + ".gz.part"))
    except OSError:
        return 0


def cmd_runner_state(args):
    home = os.path.expanduser("~")
    out = {"system": platform.system(), "machine": platform.machine()}
    if args.get("name") is not None:
        name = require_runner_name(args)
        out["installed"] = runner_ready(home, name)
        out["partBytes"] = 0 if out["installed"] else part_size(home, name)
    return out


def cmd_runner_put(args, body):
    name = require_runner_name(args)
    offset = args.get("offset")
    total = args.get("total")
    if not is_count(offset) or not is_count(total) or total > RUNNER_MAX_GZ:
        raise HelperError("invalid", "offset and total must be non-negative integers")
    try:
        chunk = base64.b64decode(body.strip(), validate=True)
    except (binascii.Error, ValueError):
        raise HelperError("invalid", "body is not base64")
    home = os.path.expanduser("~")
    lock = runner_lock(home, name)
    try:
        if runner_ready(home, name):
            return {"installed": True, "partBytes": 0}
        path = os.path.join(runner_dir(home), name + ".gz.part")
        size = part_size(home, name)
        if size > total:
            os.unlink(path)
            size = 0
        # 只接在现有长度之后：别人刚传了这一段、或上一次的回执没回到客户端，都回现有长度让客户端从那里续
        if offset != size or offset + len(chunk) > total:
            return {"installed": False, "partBytes": size}
        fd = open_record(path, os.O_WRONLY | os.O_APPEND, "runner/" + name + ".gz.part")
        try:
            write_all(fd, chunk)
            os.fsync(fd)
        finally:
            os.close(fd)
        return {"installed": False, "partBytes": size + len(chunk)}
    finally:
        os.close(lock)


def file_sha256(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        while True:
            block = handle.read(1048576)
            if not block:
                break
            digest.update(block)
    return digest.hexdigest()


def live_runner_names(home):
    # None = runs/（或其中一条）列不出：不知道哪些执行器在用，收尾一份都不删
    names = set()
    runs = os.path.join(shared_dir(home), "runs")
    try:
        sids = names_in(runs, "runs/")
        listed = [(sid, names_in(os.path.join(runs, sid), "runs/" + sid + "/")) for sid in sids if not plain_file(os.path.join(runs, sid))]
    except HelperError:
        return None
    for sid, entries in listed:
        rdir = os.path.join(runs, sid)
        for entry in entries:
            path = os.path.join(rdir, entry)
            try:
                if entry.endswith(".pid"):
                    with open(path, "r", encoding="utf-8") as handle:
                        info = json.load(handle)
                    if pid_alive(int(info.get("pid"))) and isinstance(info.get("runner"), str):
                        names.add(info["runner"])
                elif entry.endswith(".json") and time.time() - os.path.getmtime(path) < 60:
                    # 刚起、还没写下 pid 的回合也算在用：不然收尾删旧份可能删在它启动之前
                    with open(path, "r", encoding="utf-8") as handle:
                        info = json.load(handle)
                    if isinstance(info.get("runner"), str):
                        names.add(info["runner"])
            except (OSError, ValueError, TypeError, AttributeError):
                continue
    return names


def runner_used_at(home, name):
    # 执行器的 mtime = 最近一次有回合用它起步（agent-start 每次都摸一下），没摸过的是装上的时刻
    try:
        return os.stat(os.path.join(runner_dir(home), name)).st_mtime
    except OSError:
        return 0


def prune_doomed(home, mine):
    own = RUNNER_NAME_RE.match(mine)
    if own is None:
        return []
    live = live_runner_names(home)
    if live is None:
        return []
    try:
        entries = os.listdir(runner_dir(home))
    except OSError:
        return []
    doomed = []
    siblings = []
    for entry in entries:
        match = RUNNER_NAME_RE.match(entry)
        if match is None or entry == mine or entry in live:
            continue
        version = int(match.group(1))
        if version < int(own.group(1)):
            doomed.append(entry)
        elif version == int(own.group(1)):
            siblings.append(entry)
    # 同一版本、内容不同的是别的构建（另一位队友的应用）：最近用过的留着，它们的人下一轮就不用重传整份
    now = time.time()
    siblings.sort(key=lambda entry: runner_used_at(home, entry), reverse=True)
    for index, entry in enumerate(siblings):
        if index >= RUNNER_SIBLINGS_KEPT or now - runner_used_at(home, entry) > RUNNER_SIBLING_IDLE_SEC:
            doomed.append(entry)
    return doomed


def prune_runners(home, mine):
    # 没有回合在用、版本低于我的别的份删；同一版本的别的份按 prune_doomed 留几份；更新的应用传的留着
    removed = []
    for entry in prune_doomed(home, mine):
        lock = runner_lock(home, entry)
        try:
            # 拿到锁再看一遍：刚起步的回合在 agent-start 里持着它的共享锁，放开时 run-info 已经在了
            live = live_runner_names(home)
            if live is None or entry in live or entry not in prune_doomed(home, mine):
                continue
            for suffix in ("", ".gz.part", ".tmp"):
                try:
                    os.unlink(os.path.join(runner_dir(home), entry + suffix))
                except OSError:
                    pass
            removed.append(entry)
        finally:
            os.close(lock)
    return removed


def cmd_runner_commit(args):
    name = require_runner_name(args)
    sha = args.get("sha256")
    gz_sha = args.get("gzSha256")
    total = args.get("total")
    if not isinstance(sha, str) or SHA256_RE.match(sha) is None or not isinstance(gz_sha, str) or SHA256_RE.match(gz_sha) is None:
        raise HelperError("invalid", "sha256 is malformed")
    if not sha.startswith(RUNNER_NAME_RE.match(name).group(4)) or not is_count(total):
        raise HelperError("invalid", "sha256 does not match the runner name")
    home = os.path.expanduser("~")
    lock = runner_lock(home, name)
    try:
        final = os.path.join(runner_dir(home), name)
        if not runner_ready(home, name):
            part = final + ".gz.part"
            if part_size(home, name) != total:
                raise HelperError("incomplete", "the upload is not complete yet")
            if file_sha256(part) != gz_sha:
                os.unlink(part)
                raise HelperError("checksum", "the uploaded file does not match its sha256; it was removed")
            temp = final + ".tmp"
            import gzip
            fd = open_record(temp, os.O_WRONLY | os.O_TRUNC, "runner/" + name + ".tmp")
            try:
                with gzip.open(part, "rb") as source, os.fdopen(fd, "wb") as target:
                    shutil.copyfileobj(source, target, 1048576)
                    target.flush()
                    os.fsync(target.fileno())
            except (OSError, EOFError) as error:
                try:
                    os.unlink(temp)
                except OSError:
                    pass
                os.unlink(part)
                raise HelperError("checksum", "the uploaded file could not be unpacked: " + str(error)[:120])
            if file_sha256(temp) != sha:
                os.unlink(temp)
                os.unlink(part)
                raise HelperError("checksum", "the unpacked runner does not match its sha256; it was removed")
            os.chmod(temp, 0o700)
            os.replace(temp, final)
            os.unlink(part)
    finally:
        os.close(lock)
    return {"installed": True, "removed": prune_runners(home, name)}


def agent_session_info(home, sid):
    try:
        with open(os.path.join(agent_dir(home, sid), "session.json"), "r", encoding="utf-8") as handle:
            info = json.load(handle)
    except (OSError, ValueError):
        return None
    if not isinstance(info, dict) or not isinstance(info.get("dir"), str) or not info["dir"].startswith("/"):
        return None
    return info


def agent_session_file(home, sid, registered_dirs):
    # find_session_file 的第一站：这条是 Orbita 的会话就回它的转录与工作目录
    if not is_uuid(sid):
        return None
    found = agent_session_seen(home, sid)
    if found is None:
        return None
    info, log = found
    return log, info["dir"]


def agent_session_seen(home, sid):
    # 是 Orbita 自己的会话：回 (session.json 的内容, 日志路径)；不是（session.json 或日志不在）：None。
    # session.json 或日志在却读不出（agent/ 是悬空软链）：拒并点名（agent/ 本身列不出就点它），不当成不是
    info = agent_session_info(home, sid)
    log = os.path.join(agent_dir(home, sid), "log.jsonl")
    if info is None:
        if absent(os.path.join(agent_dir(home, sid), "session.json")):
            return None
        agent_names(home)
        raise unreadable_file("agent/" + sid + "/session.json")
    if not os.path.isfile(log):
        if absent(log):
            return None
        raise unreadable_file("agent/" + sid + "/log.jsonl")
    return info, log


def agent_names(home):
    return names_in(os.path.join(shared_dir(home), "agent"), "agent/")


def agent_list(home, now, authors, dirs, agent_sids=frozenset()):
    # agent/ 列不出：这里回空，cmd_list 另说出来（unreadableMore、subsUnreadable 里的 "agent/"）
    try:
        names = sorted(agent_names(home))
    except HelperError:
        return []
    out = []
    for sid in names:
        if not is_uuid(sid):
            continue
        info = agent_session_info(home, sid)
        if info is None:
            continue
        workspace = workspace_of(info["dir"], dirs)
        if workspace is None:
            continue
        try:
            mtime = os.stat(os.path.join(agent_dir(home, sid), "log.jsonl")).st_mtime
        except OSError:
            continue
        last = read_small_json(os.path.join(agent_dir(home, sid), "last.json"))[0] or {}
        if live_turn(home, sid) is not None:
            state = "running"
        elif last.get("ok") is False:
            state = "failed"
        elif last.get("turnId"):
            state = "waiting"
        else:
            state = "idle"
        item = {
            "id": sid, "dir": workspace, "title": clean_str(info.get("title"), MAX_TITLE) or "Untitled", "state": state,
            "lastActiveAt": int(mtime * 1000), "author": authors.get(sid),
        }
        agent = info.get("agent")
        if isinstance(agent, dict):
            item["agent"] = agent
        if sid in agent_sids:
            item["byAgent"] = True
        out.append(item)
    return out


def is_agent_log(path):
    try:
        with open(path, "rb") as handle:
            first = handle.readline(256)
    except OSError:
        return False
    return first.startswith(b'{"orbita":')


def agent_written_paths(path, cwd):
    paths = []
    seen = set()
    scanned = 0
    with open(path, "rb") as handle:
        for line in handle:
            scanned += len(line)
            if scanned > SESSION_FILES_SCAN_MAX:
                break
            if b'"toolCall"' not in line:
                continue
            try:
                obj = json.loads(line.decode("utf-8", "replace"))
            except ValueError:
                continue
            content = obj.get("content") if isinstance(obj, dict) and obj.get("role") == "assistant" else None
            for block in content if isinstance(content, list) else []:
                if not isinstance(block, dict) or block.get("type") != "toolCall" or block.get("toolName") not in AGENT_WRITE_TOOLS:
                    continue
                tool_input = block.get("input")
                target = tool_input.get("path") if isinstance(tool_input, dict) else None
                if not isinstance(target, str) or not target:
                    continue
                if not target.startswith("/") and cwd:
                    target = os.path.join(cwd, target)
                if target not in seen:
                    seen.add(target)
                    paths.append(target)
    return paths


def clean_agent_provider(raw):
    # 执行器要的那些照原样交过去；这里只核形状，不记、不写
    if not isinstance(raw, dict):
        raise HelperError("invalid", "provider is missing")
    if not isinstance(raw.get("id"), str) or AGENT_PROVIDER_ID_RE.match(raw["id"]) is None:
        raise HelperError("invalid", "provider id is malformed")
    for key in ("api", "baseUrl"):
        if not isinstance(raw.get(key), str) or not raw[key]:
            raise HelperError("invalid", "provider " + key + " is missing")
    if not isinstance(raw.get("apiKey"), str):
        raise HelperError("invalid", "provider apiKey is missing")
    if not isinstance(raw.get("models"), list):
        raise HelperError("invalid", "provider models are missing")
    return raw


def clean_agent_label(raw):
    if not isinstance(raw, dict):
        raise HelperError("invalid", "label is missing")
    name = clean_str(raw.get("name"), 80)
    if not name:
        raise HelperError("invalid", "label name is empty")
    label = {"name": name}
    kind = clean_str(raw.get("kind"), 80)
    if kind:
        label["kind"] = kind
    return label


def newest_pi_book(pi_dir):
    try:
        names = [name for name in os.listdir(pi_dir) if name.endswith(".jsonl")]
    except OSError:
        return None
    if not names:
        return None
    names.sort(key=lambda name: os.path.getmtime(os.path.join(pi_dir, name)))
    return os.path.join(pi_dir, names[-1])


def write_to_pipe(fd, data, deadline):
    while data:
        left = deadline - time.time()
        if left <= 0:
            raise HelperError("start-failed", "the runner did not take its turn input in time")
        _r, ready, _x = select.select([], [fd], [], left)
        if not ready:
            continue
        written = os.write(fd, data[:65536])
        data = data[written:]


def cmd_agent_start(args):
    directory = clean_str(args.get("dir"), 512)
    sid = args.get("sessionId")
    prompt = args.get("prompt")
    if not directory.startswith("/"):
        raise HelperError("invalid", "dir must be an absolute path")
    if not is_uuid(sid):
        raise HelperError("invalid", "sessionId must be a UUID")
    if not isinstance(prompt, str) or not prompt.strip() or len(prompt) > MAX_PROMPT:
        raise HelperError("invalid", "prompt is empty or over 64KB")
    runner = require_runner_name({"name": args.get("runner")})
    model_id = args.get("modelId")
    thinking = args.get("thinkingLevel")
    if not isinstance(model_id, str) or AGENT_MODEL_RE.match(model_id) is None:
        raise HelperError("invalid", "modelId is malformed")
    if thinking not in AGENT_THINKING:
        raise HelperError("invalid", "thinkingLevel is not a known level")
    provider = clean_agent_provider(args.get("provider"))
    label = clean_agent_label(args.get("label"))
    home = os.path.expanduser("~")
    if agent_session_info(home, sid) is None and not absent(os.path.join(agent_dir(home, sid), "session.json")):
        raise unreadable_file("agent/" + sid + "/session.json")
    # 从核对执行器在不在到 run-info 落盘：持着它的共享锁，收尾删旧份的那位（拿排他锁）只能等 run-info 在了再看
    runner_hold = runner_lock(home, runner, shared=True)
    try:
        if not runner_ready(home, runner):
            raise HelperError("no-runner", "the runner is not on this computer")
        try:
            os.utime(os.path.join(runner_dir(home), runner))
        except OSError:
            pass
        real = os.path.realpath(directory)
        workspaces = read_workspaces(home)
        home_dir = workspace_of(real, [entry["dir"] for entry in workspaces])
        if home_dir is None or not os.path.isdir(real):
            raise HelperError("unknown-workspace", "dir is not inside any registered workspace")
        owning = next(entry for entry in workspaces if entry["dir"] == home_dir)
        by = require_identity(home, args)
        existing = agent_session_info(home, sid)
        # 日志那条路径在却不是能读的文件（悬空软链）：在改任何东西之前拒并点名，不经它在别处建一份
        if not os.path.exists(os.path.join(agent_dir(home, sid), "log.jsonl")) and not absent(os.path.join(agent_dir(home, sid), "log.jsonl")):
            raise unreadable_file("agent/" + sid + "/log.jsonl")
        if existing is None and session_used(home, sid, ""):
            raise HelperError("engine", "this session is run by Claude Code; it cannot continue with your own model")
        via = "agent" if args.get("via") == "agent" else None
        require_owner(home, sid, by["id"], existing is None, via)
        sdir = agent_dir(home, sid)
        runs = os.path.join(shared_dir(home), "runs", sid)
        locks = os.path.join(shared_dir(home), "locks")
        for path in (sdir, os.path.join(sdir, "pi"), os.path.join(sdir, "attachments"), runs, locks):
            ensure_dir0700(path)
        lock_path = os.path.join(locks, sid + ".lock")
        lock_fd = os.open(lock_path, os.O_RDWR | os.O_CREAT, 0o600)
        try:
            fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            holder = None
            try:
                with open(lock_path, "r", encoding="utf-8") as handle:
                    holder = sanitize_author(json.load(handle).get("by"), read_names(home))
            except (OSError, ValueError):
                pass
            os.close(lock_fd)
            return {"started": False, "busy": holder}
        turn_id = uuid.uuid4().hex[:12]
        os.ftruncate(lock_fd, 0)
        os.write(lock_fd, json.dumps({"by": by, "turnId": turn_id, "since": now_ms()}).encode("utf-8"))
        log = os.path.join(sdir, "log.jsonl")
        agent = {"provider": dict(label, id=provider["id"]), "modelId": model_id, "thinkingLevel": thinking}
        if existing is None:
            write_private_json(os.path.join(sdir, "session.json"), {
                "sessionId": sid, "dir": real, "title": " ".join(ref_tags_as_titles(prompt).split())[:80], "createdAt": now_ms(), "by": by,
                "agent": agent,
            })
        elif existing.get("agent") != agent:
            write_private_json(os.path.join(sdir, "session.json"), dict(existing, agent=agent))
        if not os.path.exists(log):
            with os.fdopen(open_private(log, True), "a", encoding="utf-8") as handle:
                handle.write(json.dumps(AGENT_LOG_HEADER) + "\n")
        started = now_ms()
        run_info = {"sessionId": sid, "turnId": turn_id, "dir": real, "title": ref_tags_as_titles(prompt)[:80], "by": by, "startedAt": started, "runner": runner}
        if via is not None:
            run_info["via"] = via
        if turn_request_id(args.get("requestId")) is not None:
            run_info["requestId"] = args["requestId"]
        write_private_json(os.path.join(runs, turn_id + ".json"), run_info)
    finally:
        os.close(runner_hold)
    turn = {
        "sessionId": sid, "turnId": turn_id, "text": prompt, "cwd": real,
        "attached": dirs_for_run(os.path.realpath(home_dir), real, owning["attached"]),
        "workspaceName": clean_str(owning.get("name"), MAX_NAME), "provider": provider, "modelId": model_id,
        "thinkingLevel": thinking, "piSessionDir": os.path.join(sdir, "pi"),
        "attachmentsDir": os.path.join(sdir, "attachments"), "logPath": log,
        "eventsPath": os.path.join(runs, turn_id + ".ndjson"), "protectedPaths": [sdir],
    }
    book = newest_pi_book(os.path.join(sdir, "pi"))
    if book is not None:
        turn["piSessionFile"] = book
    place = args.get("place")
    if isinstance(place, dict) and len(json.dumps(place)) <= 8192:
        turn["place"] = place
    sub = sub_offer(home, sid, args.get("subAgents"))
    if sub is not None:
        turn["sub"] = sub
    read_fd, write_fd = os.pipe()
    with os.fdopen(open_private(os.path.join(runs, turn_id + ".log"), True), "ab") as out:
        proc = subprocess.Popen(
            [sys.executable, os.path.abspath(__file__), "--run-agent", str(lock_fd), str(read_fd), sid, turn_id],
            stdin=subprocess.DEVNULL, stdout=out, stderr=out, start_new_session=True, pass_fds=(lock_fd, read_fd),
        )
    os.close(lock_fd)
    os.close(read_fd)
    note_wrapper(runs, turn_id, proc, {"pid": proc.pid, "pgid": proc.pid, "turnId": turn_id, "by": by, "startedAt": started, "runner": runner})
    pipe_deadline = time.time() + RUNNER_PIPE_DEADLINE_SEC
    try:
        write_to_pipe(write_fd, json.dumps(turn, ensure_ascii=False).encode("utf-8"), pipe_deadline)
    except OSError:
        # 读的一头全关了：包装进程正在退（或执行器已退、它在收尾），等它退了或报到了再回
        wrapper_gone_or_started(runs, turn_id, proc, pipe_deadline)
        raise
    finally:
        os.close(write_fd)
        turn = None
        provider = None
        forget_dead_wrapper(runs, turn_id, proc)
    return await_turn_start(runs, sid, turn_id, proc, AGENT_START_WAIT_SEC)


AGENT_START_WAIT_SEC = 3


def last_event_line(path):
    try:
        size = os.path.getsize(path)
        with open(path, "rb") as handle:
            handle.seek(max(0, size - 65536))
            lines = [line for line in handle.read().split(b"\n") if line.strip()]
    except OSError:
        return None
    try:
        return json.loads(lines[-1].decode("utf-8", "replace")) if lines else None
    except ValueError:
        return None


def runner_env(home):
    env = {"HOME": home, "PATH": path_with_system_dirs(os.environ.get("PATH", "/usr/bin:/bin"))}
    for key in ("LANG", "LC_ALL", "TMPDIR", "USER", "LOGNAME", "SHELL", "TZ"):
        if os.environ.get(key):
            env[key] = os.environ[key]
    return env


def cmd_run_agent(lock_fd_text, read_fd_text, sid, turn_id):
    lock_fd = int(lock_fd_text)
    read_fd = int(read_fd_text)
    home = os.path.expanduser("~")
    runs = os.path.join(shared_dir(home), "runs", sid)
    info = read_small_json(os.path.join(runs, turn_id + ".json"))[0]
    if not isinstance(info, dict) or not is_uuid(sid) or TURN_ID_RE.match(turn_id) is None:
        return 2
    events = os.path.join(runs, turn_id + ".ndjson")
    started = time.time()
    start_record = {"t": int(started * 1000), "sessionId": sid, "turnId": turn_id, "kind": "start", "by": info["by"],
                    "cwd": info["dir"], "title": info["title"]}
    if info.get("via") == "agent":
        start_record["via"] = "agent"
    if turn_request_id(info.get("requestId")) is not None:
        start_record["requestId"] = info["requestId"]
    append_ledger(home, start_record)
    stopping = {"flag": False}
    error_message = None
    code = None
    try:
        proc = subprocess.Popen([os.path.join(runner_dir(home), info["runner"])], stdin=read_fd,
                                stdout=sys.stdout, stderr=sys.stderr, cwd=info["dir"], env=runner_env(home))
    except OSError as error:
        proc = None
        error_message = "the runner could not start: " + str(error)[:160]
    os.close(read_fd)
    if proc is not None:
        def on_term(_signum, _frame):
            stopping["flag"] = True
        signal.signal(signal.SIGTERM, on_term)
        # agent-start 一见 .started 就回：事件文件与 pid 文件得先在，紧接着来的 tail 才不会把「模型还没开口」当成「没起来 / 已结束」
        os.close(open_private(events, True))
        write_private_json(os.path.join(runs, turn_id + ".pid"), {
            "pid": os.getpid(), "pgid": os.getpgid(0), "runnerPid": proc.pid, "turnId": turn_id, "by": info["by"],
            "startedAt": info["startedAt"], "runner": info["runner"],
        })
        os.close(open_private(os.path.join(runs, turn_id + ".started"), False))
        while True:
            try:
                code = proc.wait()
                break
            except InterruptedError:
                continue
        if code != 0 and not stopping["flag"]:
            error_message = ("the runner stopped unexpectedly (killed by signal " + str(-code) + ")") if code < 0 else (
                "the runner stopped unexpectedly (exit code " + str(code) + ")")
    last = last_event_line(events)
    finished = isinstance(last, dict) and last.get("type") == "result"
    if not finished:
        if error_message is None and stopping["flag"]:
            text = ""
        else:
            text = error_message or "the runner ended without finishing the turn"
        with os.fdopen(open_private(events, True), "a", encoding="utf-8") as handle:
            handle.write(json.dumps({"type": "result", "is_error": text != "", "result": "runner: " + text if text else ""}) + "\n")
        last = {"is_error": text != ""}
    write_private_json(os.path.join(agent_dir(home, sid), "last.json"), {"turnId": turn_id, "ok": last.get("is_error") is not True, "at": now_ms()})
    try:
        os.unlink(os.path.join(runs, turn_id + ".pid"))
    except OSError:
        pass
    append_ledger(home, {"t": now_ms(), "sessionId": sid, "turnId": turn_id, "kind": "turn", "by": info["by"], "cwd": info["dir"],
                         "title": info["title"], "exit": code, "error": error_message, "durationMs": int((time.time() - started) * 1000)})
    _ = lock_fd
    return 0


# 改名与删除：只给开会话的人（owners.json 里记着的主人），镜像、别人的、未署名的都拒。
#   titles.json   {"titles": [{"sessionId", "title", "by", "at"}]}：改过名的会话，list 拿它盖住自动的标题。
#                 Claude Code 与 Orbita 的会话同一份，命令行智能体的文件与 agent/<sid>/session.json 都不动
#   deleted/<sid>.<毫秒>/  删掉的会话：它的文件原样挪进来，deleted.json 记着各自从哪来、谁删的、何时删的；
#                 DELETED_KEEP_MS 之后由随便哪一次助手调用顺手删掉（没有常驻进程）。deleted-list 列，session-restore 挪回去
# 老助手不读 titles.json、不看 deleted/：老客户端看到的是自动的标题；删掉的会话的文件已经不在原处，老助手也列不出来
DELETED_KEEP_MS = 30 * 24 * 3600 * 1000
DELETED_MANIFEST = "deleted.json"
DELETED_NAME_RE = re.compile(r"^([0-9a-fA-F-]{36})\.([0-9]{1,16})$")


def deleted_root(home):
    return os.path.join(shared_dir(home), "deleted")


def session_titles(home):
    out = {}
    for entry in read_entries_raw(home, "titles"):
        sid = entry.get("sessionId")
        title = entry.get("title")
        if is_uuid(sid) and isinstance(title, str) and title.strip():
            out[sid] = clean_str(title, MAX_TITLE)
    return out


def clean_title(value):
    if not isinstance(value, str):
        raise HelperError("invalid", "title must be a string")
    text = " ".join("".join(ch for ch in value if ch.isspace() or (ord(ch) >= 32 and ord(ch) != 127)).split())
    if len(text) > MAX_TITLE:
        raise HelperError("invalid", "title is over " + str(MAX_TITLE) + " characters")
    return text


def claude_session_paths(home, sid):
    # 同一个 id 可能有几份（桌面应用分叉会复制历史）：全算这条会话的；旁边同名的文件夹是它的子智能体与工具结果
    # 列不出、某个目录里这一份在却看不清（悬空软链、没权限）、或在那里的不是普通文件：失败并点名，不当成没有这条（据它删、改名、回 not-found）。
    # projects/ 下零散的普通文件不是目录，跳过；会话文件本身是软链的不认（不经它挪别处的东西）
    projects = os.path.join(home, ".claude", "projects")
    found = []
    for project in sorted(names_in(projects, "~/.claude/projects")):
        folder = os.path.join(projects, project)
        path = os.path.join(folder, sid + ".jsonl")
        try:
            mode = os.lstat(path).st_mode
        except OSError:
            if absent(path) or plain_file(folder):
                continue
            raise unreadable_file(claude_shown(home, path))
        if not stat.S_ISREG(mode):
            raise unreadable_file(claude_shown(home, path))
        found.append(path)
    return found


def claude_shown(home, path):
    return "~/" + os.path.relpath(path, home)


def plain_file(path):
    try:
        return stat.S_ISREG(os.lstat(path).st_mode)
    except OSError:
        return False


def own_session(home, sid, identity_id):
    # 回 (kind, 要挪走的路径们, 会话文件)；不在任何登记的工作区里的不认（不替别处的会话做主）
    if not is_uuid(sid):
        raise HelperError("invalid", "sessionId must be a UUID")
    registered = [entry["dir"] for entry in read_workspaces(home)]
    # 是不是 Orbita 自己的会话看不清：拒并点名，不当成没有、也不去别处找
    agent = agent_session_seen(home, sid)
    if agent is not None:
        info, log = agent
        if workspace_of(info["dir"], registered) is None:
            raise HelperError("not-found", "session is not inside any registered workspace")
        require_owner(home, sid, identity_id, False)
        return "agent", [agent_dir(home, sid)], log
    paths = claude_session_paths(home, sid)
    inside_any = None
    # 在却读不出的那几份：看不清它在不在共享工作区里。没有一份读得出、在里面时据它拒并点名，不回 not-found
    unclear = []
    for path in paths:
        try:
            head_objs, _tail = read_windows(path, os.path.getsize(path))
        except OSError:
            if not absent(path):
                unclear.append(path)
            continue
        cwd = pick_cwd(head_objs)
        if cwd is not None and workspace_of(cwd, registered) is not None:
            inside_any = path
            break
    if inside_any is None and unclear:
        raise unreadable_file(claude_shown(home, unclear[0]))
    if inside_any is None:
        raise HelperError("not-found", "no session with this id in a shared workspace")
    require_owner(home, sid, identity_id, False)
    moved = []
    for path in paths:
        moved.append(path)
        side = path[:-len(".jsonl")]
        if os.path.isdir(side) and not os.path.islink(side):
            moved.append(side)
    return "claude", moved, inside_any


def session_running(home, sid, kind, transcript):
    if live_turn(home, sid) is not None:
        return True
    if kind != "claude":
        return False
    # 有人在终端里直接跑 claude：会话文件两分钟内动过、停在用户行或工具调用上
    try:
        size = os.path.getsize(transcript)
        mtime = os.stat(transcript).st_mtime
        head_objs, tail_objs = read_windows(transcript, size)
    except OSError:
        return False
    return classify_state(last_message_line(tail_objs, head_objs), mtime, time.time()) == "running"


def cmd_session_rename(args):
    sid = args.get("sessionId")
    title = clean_title(args.get("title"))
    home = os.path.expanduser("~")
    by = require_identity(home, args)
    own_session(home, sid, by["id"])

    def mutate(entries):
        kept = [entry for entry in entries if entry.get("sessionId") != sid]
        if title:
            kept.append({"sessionId": sid, "title": title, "by": by["id"], "at": now_ms()})
        return kept, {"title": title or None}

    return mutate_entries(home, "titles", mutate)


def move_path(source, target):
    try:
        os.rename(source, target)
    except OSError:
        shutil.move(source, target)


def cmd_session_delete(args):
    sid = args.get("sessionId")
    home = os.path.expanduser("~")
    by = require_identity(home, args)
    kind, paths, transcript = own_session(home, sid, by["id"])
    # 子会话都是智能体开的（via=agent）：那几条要按读得出的 subs.json 认，有一份读不出就不知道它是不是谁的子会话，拒
    if sub_parent_of(home, sid, strict=sid in agent_sessions(home)) is not None:
        raise HelperError("invalid", "this is a sub-session of another session; it is deleted together with that session")
    locks = os.path.join(shared_dir(home), "locks")
    ensure_dir0700(locks)
    sub_locks = []
    # 回合的锁拿得到 = 此刻没有回合在跑，也挡住删到一半有人起回合（start / agent-start 拿不到锁回 busy）
    lock_fd = os.open(os.path.join(locks, sid + ".lock"), os.O_RDWR | os.O_CREAT, 0o600)
    try:
        try:
            fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            raise HelperError("running", "a turn of this session is running; stop it first")
        if session_running(home, sid, kind, transcript):
            raise HelperError("running", "a turn of this session is running; stop it first")
        runs = os.path.join(shared_dir(home), "runs", sid)
        if os.path.isdir(runs) and not os.path.islink(runs):
            paths = paths + [runs]
        refs = refs_dir(home, sid.lower())
        if os.path.isdir(refs) and not os.path.islink(refs):
            paths = paths + [refs]
        if kind == "agent":
            sub_locks = lock_subs_for_delete(home, sid, locks)
            paths = paths + subs_paths_for_delete(home, sid)
        at = now_ms()
        titles = session_titles(home)
        ensure_dir0700(deleted_root(home))
        folder = os.path.join(deleted_root(home), sid + "." + str(at))
        os.mkdir(folder, 0o700)
        moves = [{"from": path, "name": str(index) + "-" + os.path.basename(path)} for index, path in enumerate(paths)]
        manifest = {"sessionId": sid, "kind": kind, "by": by["id"], "deletedAt": at, "moves": moves,
                    "dir": "", "title": titles.get(sid, "")}
        if kind == "agent":
            info = agent_session_info(home, sid) or {}
            manifest["dir"] = clean_str(info.get("dir"), 512)
            manifest["title"] = manifest["title"] or clean_str(info.get("title"), MAX_TITLE)
        else:
            try:
                head_objs, tail_objs = read_windows(transcript, os.path.getsize(transcript))
                manifest["dir"] = pick_cwd(head_objs) or ""
                manifest["title"] = manifest["title"] or pick_title(head_objs, tail_objs)
            except OSError:
                pass
        write_private_json(os.path.join(folder, DELETED_MANIFEST), manifest)
        for move in moves:
            move_path(move["from"], os.path.join(folder, move["name"]))
    finally:
        for fd in sub_locks:
            os.close(fd)
        os.close(lock_fd)
    return {"deleted": sid, "purgeAt": at + DELETED_KEEP_MS}


def deleted_entries(home):
    try:
        names = sorted(os.listdir(deleted_root(home)))
    except OSError:
        return []
    out = []
    for name in names:
        match = DELETED_NAME_RE.match(name)
        folder = os.path.join(deleted_root(home), name)
        if match is None or not is_uuid(match.group(1)) or os.path.islink(folder) or not os.path.isdir(folder):
            continue
        manifest = read_small_json(os.path.join(folder, DELETED_MANIFEST))[0]
        at = manifest.get("deletedAt") if isinstance(manifest, dict) else None
        if not isinstance(at, int) or isinstance(at, bool) or at <= 0:
            try:
                at = int(os.stat(folder).st_mtime * 1000)
            except OSError:
                continue
        out.append({"folder": folder, "sessionId": match.group(1), "deletedAt": at,
                    "manifest": manifest if isinstance(manifest, dict) else None})
    return out


def sweep_deleted(home, now=None):
    # 满三十天的真删，连同它改过的名字（别处再没有这条时）。别处有没有看不清（agent/、~/.claude/projects 读不出）：这一份先不删，读得出了再删
    now = now_ms() if now is None else now
    gone = []
    for entry in deleted_entries(home):
        if now - entry["deletedAt"] < DELETED_KEEP_MS:
            continue
        nowhere = session_nowhere(home, entry["sessionId"])
        if nowhere is None:
            continue
        shutil.rmtree(entry["folder"], ignore_errors=True)
        if nowhere:
            gone.append(entry["sessionId"])
    if not gone:
        return
    left = set(entry["sessionId"] for entry in deleted_entries(home))
    doomed = set(sid for sid in gone if sid not in left)
    if not doomed:
        return
    titles = read_entries_raw(home, "titles")
    if any(entry.get("sessionId") in doomed for entry in titles):
        mutate_entries(home, "titles", lambda entries: ([entry for entry in entries if entry.get("sessionId") not in doomed], None))


def session_nowhere(home, sid):
    # True = 两处都确实没有它；False = 有；None = 看不清
    try:
        if not absent(os.path.join(agent_dir(home, sid), "session.json")):
            agent_names(home)
            return False if agent_session_info(home, sid) is not None else None
        return not claude_session_paths(home, sid)
    except HelperError:
        return None


def cmd_deleted_list(args):
    home = os.path.expanduser("~")
    require_identity(home, args)
    names = read_names(home)
    out = []
    for entry in deleted_entries(home):
        manifest = entry["manifest"] or {}
        out.append({
            "sessionId": entry["sessionId"],
            "deletedAt": entry["deletedAt"],
            "purgeAt": entry["deletedAt"] + DELETED_KEEP_MS,
            "title": clean_str(manifest.get("title"), MAX_TITLE),
            "dir": clean_str(manifest.get("dir"), 512),
            "by": me_of(names, manifest.get("by")),
        })
    out.sort(key=lambda item: item["deletedAt"], reverse=True)
    return {"deleted": out}


def restore_target_ok(home, path):
    if not isinstance(path, str) or not path.startswith("/") or "\x00" in path:
        return False
    real_parent = os.path.realpath(os.path.dirname(path))
    roots = [os.path.realpath(os.path.join(home, ".claude", "projects")),
             os.path.realpath(os.path.join(shared_dir(home), "agent")),
             os.path.realpath(os.path.join(shared_dir(home), "runs")),
             os.path.realpath(os.path.join(shared_dir(home), "refs"))]
    return any(real_parent == root or real_parent.startswith(root + "/") for root in roots)


def cmd_session_restore(args):
    sid = args.get("sessionId")
    if not is_uuid(sid):
        raise HelperError("invalid", "sessionId must be a UUID")
    home = os.path.expanduser("~")
    by = require_identity(home, args)
    candidates = [entry for entry in deleted_entries(home) if entry["sessionId"] == sid and entry["manifest"] is not None]
    if not candidates:
        raise HelperError("not-found", "nothing deleted with this id")
    entry = max(candidates, key=lambda item: item["deletedAt"])
    owner = session_owners(home, read_names(home)).get(sid)
    if owner is None or owner["id"] != by["id"]:
        raise HelperError("not-owner", "only the person who started this session can restore it")
    moves = entry["manifest"].get("moves")
    if not isinstance(moves, list):
        raise HelperError("invalid", "the record of this deletion is damaged")
    plan = []
    for move in moves:
        name = clean_str(move.get("name") if isinstance(move, dict) else None, 300)
        source = os.path.join(entry["folder"], name)
        target = move.get("from") if isinstance(move, dict) else None
        if name in ("", ".", "..", DELETED_MANIFEST) or not restore_target_ok(home, target) or os.path.dirname(source) != entry["folder"] or not os.path.lexists(source):
            raise HelperError("invalid", "the record of this deletion is damaged")
        if os.path.lexists(target):
            raise HelperError("exists", "something is already at " + target[:160])
        plan.append((source, target))
    for source, target in plan:
        os.makedirs(os.path.dirname(target), exist_ok=True)
        move_path(source, target)
    shutil.rmtree(entry["folder"], ignore_errors=True)
    return {"restored": sid}


# 会话引用（契约在客户端 src/shared/task-ref.ts 与 src/main/remote/linked-refs.ts）：互联电脑上的会话里拖进来的别的会话，
# 交给这里的智能体读。同一台上的就地指给它（ref-locate 只回路径，不复制）；别的由客户端写成文字副本：
#
#   refs/<会话 id>/<key>.txt        一条引用的全文（只读的文字，不含图片、附件与文件快照），属于这条会话
#   refs/<会话 id>/<key>.txt.part   上传到一半（只追加，last 时改名）
#
# 这条会话删掉时 session-delete 把整个 refs/<会话 id>/ 同它的文件一起挪进 deleted/，恢复时一起回来。

REF_KEY_RE = re.compile(r"^[0-9a-f]{16}$")
REF_TEXT_MAX = 256 * 1024 * 1024
REF_TAG_TITLE_RE = re.compile(r"<referenced_(?:task|session)\b[^>]*?\btitle=\"([^\"]*)\"[^>]*?/>")


def ref_tags_as_titles(text):
    def title_of(match):
        value = match.group(1).replace("&quot;", "\"").replace("&gt;", ">").replace("&lt;", "<").replace("&amp;", "&")
        return value or "Untitled"
    return REF_TAG_TITLE_RE.sub(title_of, text)


def refs_dir(home, sid):
    return os.path.join(shared_dir(home), "refs", sid)


def require_ref_session(args):
    sid = args.get("sessionId")
    if not is_uuid(sid):
        raise HelperError("invalid", "sessionId must be a UUID")
    return sid.lower()


def require_ref_key(raw):
    if not isinstance(raw, str) or REF_KEY_RE.match(raw) is None:
        raise HelperError("invalid", "key must be 16 lowercase hex characters")
    return raw


def cmd_ref_put(args, body):
    home = os.path.expanduser("~")
    require_identity(home, args)
    sid = require_ref_session(args)
    key = require_ref_key(args.get("key"))
    offset = args.get("offset")
    if not is_count(offset):
        raise HelperError("invalid", "offset must be a non-negative integer")
    if offset + len(body) > REF_TEXT_MAX:
        raise HelperError("too-large", "a reference copy is at most " + str(REF_TEXT_MAX) + " bytes")
    directory = refs_dir(home, sid)
    ensure_dir0700(os.path.join(shared_dir(home), "refs"))
    ensure_dir0700(directory)
    part = os.path.join(directory, key + ".txt.part")
    fd = open_record(part, os.O_WRONLY | (os.O_TRUNC if offset == 0 else 0), "refs/" + sid + "/" + key + ".txt.part")
    try:
        size = os.fstat(fd).st_size
        if size != offset:
            raise HelperError("conflict", "the copy so far is " + str(size) + " bytes, not " + str(offset))
        os.lseek(fd, offset, os.SEEK_SET)
        write_all(fd, body)
        os.fsync(fd)
    finally:
        os.close(fd)
    path = os.path.join(directory, key + ".txt")
    if args.get("last") is True:
        os.replace(part, path)
    return {"path": path, "bytes": offset + len(body)}


def cmd_ref_locate(args):
    home = os.path.expanduser("~")
    require_identity(home, args)
    if args.get("mirror") is not None:
        link_id, ws_id, sid = require_mirror_ref(args)
        _link, sessions_dir, meta = mirror_locate(home, link_id, ws_id, sid)
        path = os.path.join(sessions_dir, sid + ".g" + str(meta["generation"]) + ".jsonl")
    else:
        sid = args.get("sessionId")
        if not is_uuid(sid):
            raise HelperError("invalid", "sessionId must be a UUID")
        path, _cwd = find_session_file(home, sid, [entry["dir"] for entry in read_workspaces(home)])
    if path is None or not os.path.isfile(path):
        raise HelperError("not-found", "that session is not on this computer")
    return {"path": os.path.realpath(path)}


def cmd_ref_drop(args):
    home = os.path.expanduser("~")
    require_identity(home, args)
    sid = require_ref_session(args)
    directory = refs_dir(home, sid)
    keys = args.get("keys")
    if keys is None:
        shutil.rmtree(directory, ignore_errors=True)
        return {"dropped": True}
    if not isinstance(keys, list) or len(keys) > 64:
        raise HelperError("invalid", "keys must be a list of at most 64 keys")
    for raw in keys:
        key = require_ref_key(raw)
        for name in (key + ".txt", key + ".txt.part"):
            try:
                os.unlink(os.path.join(directory, name))
            except OSError:
                pass
    try:
        os.rmdir(directory)
    except OSError:
        pass
    return {"dropped": True}


# 子会话（shared/linked-sub.ts）：Orbita 在这台电脑上跑的一轮，经执行器把一段活交给同一账号下的命令行智能体。
#   agent/<发起会话>/subs.json   {"subs": [{sessionId, agent, model?, effort?, title, at, turnId, stopped?, reported?}]}，在 subs.lock 下改
# 子会话本身是一条普通的 Claude Code 会话：start 起，在发起会话的文件夹里跑，署发起会话主人的名、via=agent，只是多记在这里。
# stopped = 被停的那一轮的 turnId；reported = 结果已经交回发起会话的那一轮的 turnId（之后开轮不再提它）。

SUB_AGENTS = ("claude-code",)
SUB_MAX_RUNNING = 10
SUB_MAX_KEPT = 100
SUB_RESULT_MAX = 60000
SUB_EARLIER_TEXT = 4000
SUB_RESULT_READ = 1048576
SUB_AGENTS_MAX_JSON = 16384


def subs_path(home, parent):
    return os.path.join(agent_dir(home, parent), "subs.json")


def sub_entry_ok(entry):
    return isinstance(entry, dict) and is_uuid(entry.get("sessionId")) and entry.get("agent") in SUB_AGENTS and isinstance(entry.get("turnId"), str)


def subs_shown(parent):
    return "agent/" + parent + "/subs.json"


def load_subs(home, parent):
    # 读它的都走这里：在却读不出、解不开就整条失败，不当空（当成空写回去这条发起会话的子会话就全丢了）
    raw = read_entries_at(subs_path(home, parent), "subs", subs_shown(parent))
    return [] if raw is None else [entry for entry in raw["subs"] if sub_entry_ok(entry)]


def subs_lock(home, parent):
    ensure_dir0700(agent_dir(home, parent))
    fd = os.open(os.path.join(agent_dir(home, parent), "subs.lock"), os.O_RDWR | os.O_CREAT, 0o600)
    fcntl.flock(fd, fcntl.LOCK_EX)
    return fd


def rewrite_subs(home, parent, change):
    # 调用方持着 subs.lock。change(认得的条目) 回 (新条目或 None, 结果)；认不出的条目与顶层别的键原样留着
    def mutate(entries):
        new_entries, result = change(entries)
        return (None if new_entries is None else subs_trim(home, new_entries)), result

    return rewrite_entries(subs_path(home, parent), "subs", subs_shown(parent), mutate, understood=sub_entry_ok, indent=None)


def subs_trim(home, entries):
    # 上限只裁已经结束的（最早的先走）：裁掉还在跑的，等它的工具与右栏就再也找不到它。在跑的超过上限就都留着，
    # 在跑的条数本来就由 SUB_MAX_RUNNING 挡着。刚起的那条也算在跑：包装进程从 start 返回之前就持着回合锁
    kept = entries
    if len(entries) > SUB_MAX_KEPT:
        running = set(entry["sessionId"] for entry in entries
                      if sub_outcome(home, entry)[0] == "running")
        spare = max(0, SUB_MAX_KEPT - len(running))
        finished = [entry["sessionId"] for entry in entries if entry["sessionId"] not in running]
        keep_finished = set(finished[len(finished) - spare:]) if spare > 0 else set()
        kept = [entry for entry in entries if entry["sessionId"] in running or entry["sessionId"] in keep_finished]
    return kept


def change_sub(home, parent, sid, change):
    def mutate(entries):
        for entry in entries:
            if entry["sessionId"] == sid:
                change(entry)
        return entries, None

    fd = subs_lock(home, parent)
    try:
        rewrite_subs(home, parent, mutate)
    finally:
        os.close(fd)


def sub_index(home, strict=False, unreadable=None):
    # strict：有一份 subs.json 在却读不出（或 agent/ 列不出）就整条失败（unreadable-file），不当成没有子会话
    found = {}
    try:
        parents = agent_names(home)
    except HelperError:
        if strict:
            raise
        # 列不出就不知道谁有子会话：照样回，但说出来（名单里记成 "agent/" 这一项，老客户端只数条数）
        if unreadable is not None:
            unreadable.append("agent/")
        return found
    for parent in parents:
        if not is_uuid(parent):
            continue
        try:
            entries = load_subs(home, parent)
        except HelperError:
            if strict:
                raise
            if unreadable is not None:
                unreadable.append(parent)
            entries = []
        for entry in entries:
            found[entry["sessionId"]] = (parent, entry)
    return found


def last_result_of(path):
    # 回合输出里最后一条 result（Claude Code 的 stream-json）；被停过再续的会先吐一个空的，取最后一条
    try:
        size = os.path.getsize(path)
        with open(path, "rb") as handle:
            handle.seek(max(0, size - SUB_RESULT_READ))
            data = handle.read()
    except OSError:
        return None
    for raw in reversed(data.split(b"\n")):
        if b'"result"' not in raw:
            continue
        try:
            obj = json.loads(raw.decode("utf-8", "replace"))
        except ValueError:
            continue
        if isinstance(obj, dict) and obj.get("type") == "result":
            return obj
    return None


def turn_lock_held(home, sid):
    # 包装进程整个回合持着这把锁；pid 文件在回合刚起的一瞬可能还没写出来
    path = os.path.join(shared_dir(home), "locks", sid + ".lock")
    try:
        fd = os.open(path, os.O_RDONLY)
    except OSError:
        return False
    try:
        fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
    except OSError:
        return True
    finally:
        os.close(fd)
    return False


def sub_outcome(home, entry):
    sid = entry["sessionId"]
    turn_id = entry["turnId"]
    if TURN_ID_RE.match(turn_id) is None:
        return "failed", "the turn id is malformed"
    runs = os.path.join(shared_dir(home), "runs", sid)
    try:
        with open(os.path.join(runs, turn_id + ".pid"), "r", encoding="utf-8") as handle:
            if pid_alive(int(json.load(handle).get("pid"))):
                return "running", ""
    except (OSError, ValueError, TypeError):
        pass
    if entry.get("stopped") == turn_id:
        return "stopped", ""
    last = last_result_of(os.path.join(runs, turn_id + ".ndjson"))
    if last is None:
        if turn_lock_held(home, sid):
            return "running", ""
        try:
            with open(os.path.join(runs, turn_id + ".err"), "r", encoding="utf-8") as handle:
                return "failed", handle.read()[:300]
        except OSError:
            return "failed", "it ended without an answer"
    text = last.get("result") if isinstance(last.get("result"), str) else ""
    if last.get("is_error") is True:
        return "failed", text or "it ended with an error"
    return "done", text


def sub_view(parent, entry, state, text):
    view = {"parent": parent, "agent": entry["agent"], "state": state}
    for key in ("model", "effort"):
        if isinstance(entry.get(key), str) and entry[key]:
            view[key] = entry[key]
    line = next((part.strip() for part in text.split("\n") if part.strip()), "")
    if line:
        view["lastLine"] = line[:300]
    return view


def mark_subs(home, by_dir, unreadable=None):
    # 列表里子会话那一笔：发起会话右栏那一栏从它画；侧栏按它不列成行（老客户端不认这个键，照 byAgent 列）。
    # unreadable 给了就记下名单在却读不出的发起会话：列表照样出，只是说出来，不当成它们没有子会话
    index = sub_index(home, unreadable=unreadable)
    if not index:
        return
    for sessions in by_dir.values():
        for item in sessions:
            found = index.get(item.get("id"))
            if found is None:
                continue
            state, text = sub_outcome(home, found[1])
            item["sub"] = sub_view(found[0], found[1], state, text)


def sub_parent_of(home, sid, strict=False):
    found = sub_index(home, strict).get(sid)
    return None if found is None else found[0]


def mark_sub_stopped(home, sid, turn_id):
    parent = sub_parent_of(home, sid)
    if parent is None:
        return

    def change(entry):
        if entry.get("turnId") == turn_id:
            entry["stopped"] = turn_id

    try:
        change_sub(home, parent, sid, change)
    except HelperError:
        pass


def lock_subs_for_delete(home, parent, locks):
    # 删发起会话：拿住它每一条子会话的回合锁；有一条拿不到 = 还在跑，拒（先停）。拿住了删到一半也没人能接着聊它
    fds = []
    try:
        for entry in load_subs(home, parent):
            fd = os.open(os.path.join(locks, entry["sessionId"] + ".lock"), os.O_RDWR | os.O_CREAT, 0o600)
            fds.append(fd)
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError:
                raise HelperError("running", "a sub-session of this session is running; stop it first")
    except BaseException:
        for fd in fds:
            os.close(fd)
        raise
    return fds


def subs_paths_for_delete(home, parent):
    # 子会话跟发起会话一起进 deleted/：会话文件（连同旁边的文件夹）、回合文件、引用副本；记录 subs.json 在发起会话的文件夹里一起走
    out = []
    for entry in load_subs(home, parent):
        ssid = entry["sessionId"]
        for path in claude_session_paths(home, ssid):
            out.append(path)
            side = path[:-len(".jsonl")]
            if os.path.isdir(side) and not os.path.islink(side):
                out.append(side)
        for extra in (os.path.join(shared_dir(home), "runs", ssid), refs_dir(home, ssid.lower())):
            if os.path.isdir(extra) and not os.path.islink(extra):
                out.append(extra)
    return out


def follow_sub_turn(home, sid, turn_id, args):
    # 子会话的主人亲手接着聊：那一栏跟着这一轮走（经 sub-start 起的由它自己在锁里记）
    if args.get("subStart") is True:
        return
    parent = sub_parent_of(home, sid)
    if parent is None:
        return

    def change(entry):
        entry["turnId"] = turn_id
        entry.pop("stopped", None)

    try:
        change_sub(home, parent, sid, change)
    except HelperError:
        pass


def stop_subs_of(home, parent, identity_id):
    # 停发起会话的这一轮 = 停它名下还在跑的子会话（执行器收到中止也会停，这里不靠它来得及）。
    # 在 subs.lock 下读：在飞的 sub-start 要么已经记下（这里看得见、停它），要么还没记（它记完在锁里看见 .stopping、自己停回去）
    # 回 None；subs.json 在却读不出时回那一句（调用方照样停这一轮，只是说子会话没停）
    if agent_session_info(home, parent) is None:
        return None
    fd = subs_lock(home, parent)
    try:
        entries = load_subs(home, parent)
    except HelperError as error:
        return error.message
    finally:
        os.close(fd)
    for entry in entries:
        live = live_turn(home, entry["sessionId"])
        if live is None:
            continue
        try:
            cmd_stop({"sessionId": entry["sessionId"], "turnId": clean_str(live.get("turnId"), 40), "identityId": identity_id})
        except HelperError:
            pass
    return None


def sub_earlier(home, parent):
    # 开发起会话的下一轮时说一声：还在跑的每一轮都说；上一轮之后才结束、结果没交回它的说一次（带最后的回答）
    # 读不出名单回 None：调用方告诉执行器「读不出」，不说成一条都没有
    out = []
    reported = []
    try:
        entries = load_subs(home, parent)
    except HelperError:
        return None
    for entry in entries:
        state, text = sub_outcome(home, entry)
        if state != "running" and entry.get("reported") == entry["turnId"]:
            continue
        item = {"sessionId": entry["sessionId"], "agent": entry["agent"], "title": clean_str(entry.get("title"), 120), "state": state}
        if isinstance(entry.get("model"), str) and entry["model"]:
            item["model"] = entry["model"]
        if text:
            item["text"] = text[:SUB_EARLIER_TEXT]
        out.append(item)
        if state != "running":
            reported.append(entry["sessionId"])
    if reported:
        def mark(entries):
            for entry in entries:
                if entry["sessionId"] in reported:
                    entry["reported"] = entry["turnId"]
            return entries, None

        fd = subs_lock(home, parent)
        try:
            rewrite_subs(home, parent, mark)
        except HelperError:
            pass
        finally:
            os.close(fd)
    return out[-20:]


def sub_offer(home, parent, raw_agents):
    # 应用说了哪些智能体能接活（新应用才说）才交给执行器；连同助手自己的路径，执行器经它起、查、停子会话
    if not isinstance(raw_agents, list) or len(json.dumps(raw_agents)) > SUB_AGENTS_MAX_JSON:
        return None
    python = sys.executable if sys.executable and os.path.isabs(sys.executable) else (shutil.which("python3") or "")
    if not python:
        return None
    earlier = sub_earlier(home, parent)
    offer = {"python": python, "helper": os.path.abspath(__file__), "agents": raw_agents, "earlier": earlier or []}
    if earlier is None:
        offer["earlierUnreadable"] = True
    return offer


def require_parent(home, args):
    parent = args.get("parentId")
    if not is_uuid(parent):
        raise HelperError("invalid", "parentId must be a UUID")
    if agent_session_info(home, parent) is None:
        raise HelperError("not-found", "the parent is not a session Orbita runs on this computer")
    return parent


def parent_owner(home, parent):
    owner = session_owners(home, read_names(home)).get(parent)
    if owner is None:
        raise HelperError("not-owner", "the parent session has no signed owner; nobody can start its sub-sessions")
    return owner["id"]


def require_sub(home, parent, args):
    sid = args.get("sessionId")
    turn_id = clean_str(args.get("turnId"), 40)
    if not is_uuid(sid) or TURN_ID_RE.match(turn_id) is None:
        raise HelperError("invalid", "sessionId or turnId is malformed")
    entry = next((each for each in load_subs(home, parent) if each["sessionId"] == sid), None)
    if entry is None:
        raise HelperError("not-found", "no sub-session with that id was started by this session")
    return sid, turn_id, entry


def cmd_sub_start(args):
    home = os.path.expanduser("~")
    parent = require_parent(home, args)
    info = agent_session_info(home, parent)
    parent_turn = live_turn(home, parent)
    if parent_turn is None:
        raise HelperError("not-running", "a sub-session starts only from a running turn of the session that gives it")
    agent = args.get("agent")
    if agent not in SUB_AGENTS:
        raise HelperError("invalid", "agent is not one that takes sub-sessions")
    task = args.get("task")
    if not isinstance(task, str) or not task.strip() or len(task) > MAX_PROMPT:
        raise HelperError("invalid", "task is empty or over 64KB")
    owner_id = parent_owner(home, parent)
    config_dir = clean_str(args.get("claudeConfigDir"), 512)
    login = config_dir if config_dir.startswith("/") else os.path.join(home, ".claude")
    if login_dir_state(login, now_ms())["state"] == "expired":
        raise HelperError("no-login", "Claude Code's sign-in on this computer has expired; nothing was started")
    cont = args.get("continue")
    if cont is not None and not is_uuid(cont):
        raise HelperError("invalid", "continue must be the id of a sub-session")
    def mutate(entries):
        running = [entry for entry in entries if sub_outcome(home, entry)[0] == "running"]
        previous = None
        if cont is not None:
            previous = next((entry for entry in entries if entry["sessionId"] == cont), None)
            if previous is None:
                raise HelperError("not-found", "no sub-session with that id was started by this session")
            if previous["agent"] != agent:
                raise HelperError("invalid", "that sub-session is run by another agent")
            if previous in running:
                raise HelperError("busy", "that sub-session is still running; wait until its turn ends")
            if previous.get("stopped") == previous["turnId"]:
                raise HelperError("stopped", "the user stopped that sub-session, so you cannot continue it; tell the user (they can continue it themselves)")
        if len(running) >= SUB_MAX_RUNNING:
            raise HelperError("limit", str(SUB_MAX_RUNNING) + " sub-sessions of this session are already running (the team shares one subscription); "
                              "wait until one ends, then try again")
        sid = cont if cont is not None else str(uuid.uuid4())
        started = cmd_start({
            "dir": info["dir"], "sessionId": sid, "prompt": task, "resume": cont is not None,
            "model": args.get("model"), "effort": args.get("effort"),
            "claudePath": args.get("claudePath"), "claudeConfigDir": config_dir,
            "identityId": owner_id, "via": "agent", "subStart": True,
        })
        if started.get("started") is not True:
            raise HelperError("busy", "that sub-session is busy")
        entry = previous if previous is not None else {"sessionId": sid, "agent": agent, "title": " ".join(task.split())[:80], "at": now_ms()}
        entry["turnId"] = started["turnId"]
        for key in ("model", "effort"):
            if isinstance(args.get(key), str) and args[key]:
                entry[key] = args[key]
            else:
                entry.pop(key, None)
        if previous is None:
            entries.append(entry)
        gone = not parent_turn_goes_on(home, parent, parent_turn)
        if gone:
            entry["stopped"] = started["turnId"]
        return entries, (sid, started, gone)

    fd = subs_lock(home, parent)
    try:
        sid, started, parent_gone = rewrite_subs(home, parent, mutate)
    finally:
        os.close(fd)
    if parent_gone:
        stop_started_sub(home, sid, started["turnId"], owner_id)
        raise HelperError("parent-stopped", "the turn that asked for this sub-session was stopped while it started, so the sub-session was stopped too")
    return {"started": True, "sessionId": sid, "turnId": started["turnId"]}


def parent_turn_goes_on(home, parent, before):
    # 调用方持着 subs.lock。cmd_stop 先落 .stopping、再在这把锁下读 subs.json：这里看不见它，停的那边就看得见刚记下的这条
    turn_id = clean_str(before.get("turnId"), 40)
    if TURN_ID_RE.match(turn_id) is None:
        return live_turn(home, parent) is not None
    if os.path.exists(os.path.join(shared_dir(home), "runs", parent, turn_id + ".stopping")):
        return False
    now = live_turn(home, parent)
    return now is not None and now.get("turnId") == before.get("turnId")


def stop_started_sub(home, sid, turn_id, owner_id):
    # start 一见 .started 就回，pid 文件可能还差一瞬
    pid_path = os.path.join(shared_dir(home), "runs", sid, turn_id + ".pid")
    deadline = time.time() + 2
    while time.time() < deadline and not os.path.exists(pid_path):
        time.sleep(0.05)
    try:
        cmd_stop({"sessionId": sid, "turnId": turn_id, "identityId": owner_id})
    except HelperError:
        pass


def cmd_sub_state(args):
    home = os.path.expanduser("~")
    parent = require_parent(home, args)
    sid, turn_id, entry = require_sub(home, parent, args)
    if entry["turnId"] != turn_id:
        raise HelperError("invalid", "that is not the sub-session's latest turn")
    state, text = sub_outcome(home, entry)
    if state == "running":
        return {"done": False}

    def change(item):
        item["reported"] = turn_id

    change_sub(home, parent, sid, change)
    return {"done": True, "state": state, "text": text[:SUB_RESULT_MAX]}


def cmd_sub_stop(args):
    home = os.path.expanduser("~")
    parent = require_parent(home, args)
    sid, turn_id, _entry = require_sub(home, parent, args)
    return cmd_stop({"sessionId": sid, "turnId": turn_id, "identityId": parent_owner(home, parent)})


def main():
    if len(sys.argv) >= 2 and sys.argv[1] == "--enrol":
        # authorized_keys 里临时钥那一行的固定命令（argv 只有本助手写进去的 id）；stdin 是一行公钥，回一行 JSON
        if len(sys.argv) != 3:
            emit_fail("bad-invocation", "expected --enrol <invitation id>")
        try:
            sweep_invites(os.path.expanduser("~"))
        except Exception:
            pass
        try:
            emit_ok(cmd_enrol(sys.argv[2], sys.stdin.buffer))
        except HelperError as error:
            emit_fail(error.code, error.message, error.extra)
        except Exception as error:
            emit_fail("internal", type(error).__name__)
        return
    if len(sys.argv) == 6 and sys.argv[1] == "--run-agent":
        sys.exit(cmd_run_agent(sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5]))
    if len(sys.argv) >= 2 and sys.argv[1] == "--run":
        # 回合包装进程：不进 JSON 协议，退出码即结果
        if len(sys.argv) != 4:
            sys.exit(2)
        sys.exit(cmd_run(sys.argv[2], sys.argv[3]))
    if sys.argv[1:] != ["--stdin"]:
        # 请求只认 stdin：命令行对同机所有账号可见（ps），请求里有人写的字（提示词、留言、名字）
        emit_fail("bad-invocation", "expected --stdin; the request comes on stdin, never on the command line")
    harden_permissions(os.path.expanduser("~"))
    try:
        sweep_invites(os.path.expanduser("~"))
    except Exception:
        pass  # 收拾不成不挡这一次的请求，下次再收拾
    try:
        sweep_deleted(os.path.expanduser("~"))
    except Exception:
        pass
    # 第一行是请求；之后的字节是数据体（mirror-push），留在 sys.stdin.buffer 里给它读
    line = sys.stdin.buffer.readline(MAX_REQUEST_LINE + 1)
    if not line.endswith(b"\n"):
        emit_fail("bad-invocation", "stdin must start with one request line (at most " + str(MAX_REQUEST_LINE) + " bytes)")
    try:
        request = json.loads(line.decode("utf-8"))
    except (ValueError, UnicodeDecodeError):
        emit_fail("bad-invocation", "request line is not JSON")
    if not isinstance(request, dict):
        emit_fail("bad-invocation", "request is not an object")
    cmd = request.get("cmd")
    args = request.get("args")
    if not isinstance(args, dict):
        args = {}
    if cmd == "follow":
        run_follow(args)
    commands = {
        "whoami": cmd_whoami,
        "name-set": cmd_name_set,
        "mark-set": cmd_mark_set,
        "person-remove": cmd_person_remove,
        "picture-set": cmd_picture_set,
        "picture-remove": cmd_picture_remove,
        "picture-get": cmd_picture_get,
        "list": cmd_list,
        "workspace-add": cmd_workspace_add,
        "workspace-create": cmd_workspace_create,
        "workspace-remove": cmd_workspace_remove,
        "workspace-attach": cmd_workspace_attach,
        "workspace-detach": cmd_workspace_detach,
        "dirs": cmd_dirs,
        "probe": cmd_probe,
        "start": cmd_start,
        "stop": cmd_stop,
        "tail": cmd_tail,
        "transcript": cmd_transcript,
        "turn-starts": cmd_turn_starts,
        "mirror-link": cmd_mirror_link,
        "mirror-state": cmd_mirror_state,
        "mirror-remove": cmd_mirror_remove,
        "mirror-unlink": cmd_mirror_unlink,
        "mirror-files-set": cmd_mirror_files_set,
        "files": cmd_files,
        "file-read": cmd_file_read,
        "tree-list": cmd_tree_list,
        "tree-read": cmd_tree_read,
        "note-post": cmd_note_post,
        "note-mark": cmd_note_mark,
        "note-retract": cmd_note_retract,
        "comment-post": cmd_comment_post,
        "thread-mark": cmd_thread_mark,
        "comment-import": cmd_comment_import,
        "comment-restore": cmd_comment_restore,
        "comment-collect": cmd_comment_collect,
        "authorize-key": cmd_authorize_key,
        "host-keys": cmd_host_keys,
        "route-set": cmd_route_set,
        "line-add": cmd_line_add,
        "line-report": cmd_line_report,
        "line-remove": cmd_line_remove,
        "relay-key": cmd_relay_key,
        "relay-tunnel-install": cmd_relay_tunnel_install,
        "relay-tunnel-status": cmd_relay_tunnel_status,
        "relay-tunnel-remove": cmd_relay_tunnel_remove,
        "relay-auth": cmd_relay_auth,
        "invite-create": cmd_invite_create,
        "invite-withdraw": cmd_invite_withdraw,
        "review-state": cmd_review_state,
        "review-diff": cmd_review_diff,
        "team-get": cmd_team_get,
        "team-put": cmd_team_put,
        "team-edit": cmd_team_edit,
        "runner-state": cmd_runner_state,
        "runner-commit": cmd_runner_commit,
        "agent-start": cmd_agent_start,
        "agent-run": cmd_agent_run,
        "agent-read": cmd_agent_read,
        "sign-in-start": cmd_sign_in_start,
        "claude-models": cmd_claude_models,
        "session-rename": cmd_session_rename,
        "session-delete": cmd_session_delete,
        "session-restore": cmd_session_restore,
        "deleted-list": cmd_deleted_list,
        "ref-locate": cmd_ref_locate,
        "ref-drop": cmd_ref_drop,
        "sub-start": cmd_sub_start,
        "sub-state": cmd_sub_state,
        "sub-stop": cmd_sub_stop,
    }
    if cmd == "mirror-push":
        data = sys.stdin.buffer.read(MIRROR_MAX_STDIN + 1)
        if len(data) > MIRROR_MAX_STDIN:
            emit_fail("invalid", "stdin over " + str(MIRROR_MAX_STDIN) + " bytes")
        commands["mirror-push"] = lambda push_args: cmd_mirror_push(push_args, data)
    if cmd == "runner-put":
        chunk = sys.stdin.buffer.read(MIRROR_MAX_STDIN + 1)
        if len(chunk) > MIRROR_MAX_STDIN:
            emit_fail("invalid", "stdin over " + str(MIRROR_MAX_STDIN) + " bytes")
        commands["runner-put"] = lambda put_args: cmd_runner_put(put_args, chunk)
    if cmd == "mirror-file-put":
        body = sys.stdin.buffer.read(MIRROR_MAX_STDIN + 1)
        if len(body) > MIRROR_MAX_STDIN:
            emit_fail("invalid", "stdin over " + str(MIRROR_MAX_STDIN) + " bytes")
        commands["mirror-file-put"] = lambda put_args: cmd_mirror_file_put(put_args, body)
    if cmd == "ref-put":
        ref_body = sys.stdin.buffer.read(MIRROR_MAX_STDIN + 1)
        if len(ref_body) > MIRROR_MAX_STDIN:
            emit_fail("invalid", "stdin over " + str(MIRROR_MAX_STDIN) + " bytes")
        commands["ref-put"] = lambda ref_args: cmd_ref_put(ref_args, ref_body)
    if cmd == "agent-write":
        content = sys.stdin.buffer.read(AGENT_WRITE_MAX + 1)
        commands["agent-write"] = lambda write_args: cmd_agent_write(write_args, content)
    handler = commands.get(cmd)
    if handler is None:
        emit_fail("unknown-command", "unknown cmd: " + clean_str(cmd, 40))
    try:
        emit_ok(handler(args))
    except HelperError as error:
        emit_fail(error.code, error.message)
    except Exception as error:  # 没想到的：别吐 traceback 给客户端，留一句人话
        emit_fail("internal", type(error).__name__ + ": " + str(error)[:200])


if __name__ == "__main__":
    main()
`;
