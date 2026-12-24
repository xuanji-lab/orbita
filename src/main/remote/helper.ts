/**
 * 服务器端助手脚本（python3，只用标准库）的源码，内嵌成字符串常量。
 *
 * 为什么内嵌而不是随包带 .py 文件：electron-builder 只把 `out/**` 与显式 extraResources 打进产物，
 * 带文件就要动打包配置、还要处理 asar 内外的路径分支（macOS 打包本机未实测，不添这个险）；
 * 内嵌后开发 / 打包 / `node --test` 三条路完全一致——测试把字符串写到临时目录、拿真 python3 跑，
 * 与生产里「上传到服务器再跑」是同一份字节。代价是这份 python 不能含反引号与 `${`（JS 模板字符串
 * 的边界），python 本来也用不到它们；helper.test.ts 会真跑这份源码，写坏了当场红。
 *
 * 上传与调用见 helper-client.ts：按内容哈希传到 `~/.orbita-shared/bin/helper-<sha12>.py`，
 * 命令行只有 `--stdin`，请求 JSON 是 stdin 的第一行（后面跟数据体），输出恒为一行 JSON。
 *
 * 安全口径（任务书原话）：所有入参当不可信——会话 id 必须是 UUID、目录必须是绝对路径；
 * 绝不拼 shell 字符串、绝不 eval。~/.ssh 下只碰 authorized_keys 一个文件：邀请同事只追加（authorize-key，2026-12-21）；
 * 移除一个人时删掉名册里只记在他名下的那几把钥的行，其余逐字节不动、先留一份备份（person-remove，2026-12-24）。
 * 不读私钥；不碰 ~/.claude 里除 sessions 外的任何文件。
 * 各台主机的登录用户 / 家目录可以不同：所有远端路径都在这里用 os.path.expanduser("~") 展开，
 * 客户端从不传绝对的家目录假设。
 */

/** 助手源码。改它 = 改哈希 = 服务器上会多一个新文件，旧的留着不碍事 */
export const HELPER_SOURCE: string = String.raw`#!/usr/bin/env python3
# Orbita shared-workspace helper. Stdlib only. Invoked as:
#   python3 helper-<sha>.py --stdin
# stdin: one line of JSON {cmd, args}, then (mirror-push only) the data body.
# The request never comes on the command line: argv is visible to every account on the server (ps).
# Always prints exactly one JSON line: {"ok": true, "data": ...} or
# {"ok": false, "error": {"code": ..., "message": ...}} (exit 1).

import base64
import binascii
import fcntl  # POSIX only：助手只跑在服务器（Linux / macOS）上，Windows 客户端不跑它
import hashlib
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
MAX_TITLE = 300
MAX_NAME = 80
MAX_PERSON_NAME = 40
MAX_PROMPT = 65536
MAX_TAIL_READ = 262144
MAX_TRANSCRIPT_READ = 2097152
MAX_TURNS_RETURNED = 200
MAX_DIRS_LISTED = 200
# stdin 第一行（请求 JSON）的上限：提示词上限 65536 字符，utf-8 加 JSON 转义也远小于此
MAX_REQUEST_LINE = 1048576
TURN_ID_RE = re.compile(r"^[0-9a-f]{12}$")
# 这一轮的模型与思考档（进 claude 的 argv）：与客户端契约同一个形状 / 同一份档位；不给 = 互联电脑的默认
MODEL_RE = re.compile(r"^[a-z0-9][a-z0-9.\-\[\]]{0,63}$")
EFFORTS = ("low", "medium", "high", "xhigh", "max")
UUID_RE = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")
PERSON_ID_RE = re.compile(r"^[0-9a-f]{32}$")


class HelperError(Exception):
    # 业务错误：main 接住转成 {"ok": false}；没接住的意外异常归 internal
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code
        self.message = message


def emit_ok(data):
    print(json.dumps({"ok": True, "data": data}))


def emit_fail(code, message):
    print(json.dumps({"ok": False, "error": {"code": code, "message": str(message)[:300]}}))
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
    # 这棵树里的文件一律 0600（提示词与对话内容，同机其他人不该读到）；
    # open() 默认 666 &~ umask 会落成 664，显式 os.open 把窗口关死在创建那一刻
    flags = os.O_WRONLY | os.O_CREAT | (os.O_APPEND if append else os.O_TRUNC)
    return os.open(path, flags, 0o600)


def harden_permissions(home):
    # 这棵树里是两个人的提示词与对话内容（账本 / 回合输出 / payload）：一律 0700 目录、
    # 0600 文件。每次调用都收紧一次——老版本建宽了的（775 / 664）就地收回来。
    # 只 chmod 自己这棵树、不跟软链；树不存在就什么都不做
    # mirrors/ 不往下走：那里的文件与目录全部由本脚本以 0600 / 0700 直接创建（open_private / ensure_dir0700 /
    # write_private_json），没有老版本建宽了的存量；而它的文件数随共享的会话线性增长，每次调用都 walk 一遍
    # 是白花的。2026-12-19 在一台 Linux 开发机上量过一次 whoami 的总耗时：mirrors 下 2 万个文件时不跳过 94ms、
    # 跳过 26ms；10 万个时 350ms 对 30ms（跳过之后与文件数无关）。mirrors 目录本身照常收紧
    base = shared_dir(home)
    if not os.path.isdir(base):
        return
    for root, dirs, files in os.walk(base):
        for name in dirs + files:
            path = os.path.join(root, name)
            if os.path.islink(path):
                continue
            try:
                os.chmod(path, 0o700 if os.path.isdir(path) else 0o600)
            except OSError:
                pass
        if root == base and "mirrors" in dirs:
            dirs.remove("mirrors")
    try:
        os.chmod(base, 0o700)
    except OSError:
        pass


# ---- 身份：每台互联电脑一份名册（2026-12-18） ----
#
# ~/.orbita-shared/people.json = {"people": [{"id", "name", "createdAt", "updatedAt"}]}。
# id 由客户端随机生成（32 位十六进制），名字由本人起；同一台互联电脑上名字不重（去首尾空白、NFKC、
# 去掉不可见的格式字符、折叠空白、不分大小写之后比）。账本 / 回合锁 / pid 文件里只记 {"id"}，名字读的时候按名册现查：
# 改名之后这个人过去的会话全部换成新名字。不在名册里的 id（含改版前的旧条目：Tailscale 登录名、
# claimed:<名字>）一律不署名——旧条目只出现在没发布过的测试数据里，不迁移。
# 不再按连接来源查 Tailscale、不再拿主机名兜底：没起名就是没起名。


# 改写文字方向的控制符（LRE/RLE/PDF/LRO/RLO、LRI/RLI/FSI/PDI）：会把名字周围的界面文字倒过来显示，整名拒收
BIDI_CONTROLS = frozenset(chr(code) for code in list(range(0x202A, 0x202F)) + list(range(0x2066, 0x206A)))


def name_key(name):
    # 比较口径（与客户端 shared/remote-setup.ts 的 personNameKey 同一条）：NFKC（全角 / 兼容字符归一）+ 去掉格式字符
    # （Cf：零宽空格 / 连接符、BOM、方向记号、软连字符……看不见，不该造出一个「看着一样」的新名字）+ 去掉所有空白
    # （2026-12-20 用户定：「小林」「小 林」「小　林」、「Sam Lee」「samlee」是同一个名字；str.split() 认全部 Unicode
    # 空白，含 U+3000 与不换行空格）+ casefold（比 lower 更彻底的不分大小写）。形近的跨文种字母（拉丁 A 与西里尔 А）不管。
    # 只用于查重；存的名字保留本人写的空格。名册里已经同时有的旧变体不动（不迁移，两条都照常用）
    visible = "".join(ch for ch in unicodedata.normalize("NFKC", name) if unicodedata.category(ch) != "Cf")
    return "".join(visible.split()).casefold()


def clean_person_name(value):
    # 存的样子：NFC + 去首尾空白，格式字符原样保留（零宽连接符是 emoji 序列与一些文字的正当组成，删了会改变显示）；
    # 1–40 个字符、不含控制字符 / 落单的代理项（写不成 UTF-8）/ 改写方向的控制符，去掉格式字符与空白后得有看得见的字，
    # 否则 None（与客户端 personNameProblem 同一条）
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
    # 名册：id → 名字。逐条校验，坏条目跳过；文件没有 / 坏了 = 空名册
    path = os.path.join(shared_dir(home), "people.json")
    try:
        with open(path, "r", encoding="utf-8") as handle:
            raw = json.load(handle)
    except (OSError, ValueError):
        return {}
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
    # 写路径（起回合、登记工作区）必须有名字：名册里没有这个 id 就拒，不拿任何东西兜底
    identity_id = args.get("identityId")
    if me_of(read_people(home), identity_id) is None:
        raise HelperError("no-identity", "no name chosen on this linked computer yet")
    return {"id": identity_id}


# ---- 名册上的标记：管理员、可以邀请（2026-12-24） ----
#
# 名册里每条可以带 "manager": true、"invite": true。只是显示上的区分（管理员的卡上有维护用的东西，有「可以邀请」的成员
# 看得到「邀请同事」），不是权限：除了把它们记在这里，助手不因为谁有没有标记拦任何事。两个标记互不牵连。每台互联电脑至少一位管理员：
# - 第一个起名的人是管理员（name-set 在同一把锁里补上）；
# - 改版前就有人、没记过管理员的名册（或记着的管理员那条已经坏了 / 不在了）：选起名最早的那一个——createdAt 最小，
#   一样早或没记 createdAt 的按名册里的先后（没记的排在记了的后面）。读的时候（probe / whoami）发现没有就写回去，
#   只定一次：之后各台客户端读到的都是写下的那一个，不会各算各的。写不进去（权限之类）时照同一条规矩现算，不报错；
# - 取消最后一位管理员拒（last-manager）。
# 老版本助手的 name-set 原样保留条目里不认识的键（它只改 name / updatedAt、追加新条目），所以老客户端改名、起名不会抹掉
# 标记与记着的公钥（"keys"）；它追加的新条目没有标记 = 成员，正是对的。workspaces.json 等别的名单不碰。
#
# 每条还可以带 "keys": ["<类型> <本体>", ...]：这个人的 Orbita 连上时报来的本机公钥里、这个账号 authorized_keys 里确实有的那几把
# （record_keys）。只存公钥（类型 + 本体，不存注释），每人至多 MAX_PERSON_KEYS 把；不回给客户端，只回 hasKey。
# 移除一个人时据此删 authorized_keys 里的行（person-remove）。


MAX_PERSON_KEYS = 8


def roster_valid(entries):
    # 名册里有效的条目（与 read_people 同一条口径：id 合法、名字合法、同一个 id 只认第一条），保持名册里的先后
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
    # 没记过管理员时选谁：起名最早的（createdAt 最小）；一样早 / 没记的按名册里的先后
    def order(item):
        index, entry = item
        created = entry.get("createdAt")
        return (0, created, index) if is_count(created) else (1, 0, index)

    return min(enumerate(valid), key=order)[1] if valid else None


def assign_manager_if_none(entries):
    # 名册里有人却没有一位管理员：补上一位（改的是 entries 里那一条）。补了回 True
    valid = roster_valid(entries)
    if not valid or any(entry.get("manager") is True for entry in valid):
        return False
    first_manager(valid)["manager"] = True
    return True


def require_manager(entries, caller_id):
    # 设标记、移除一个人只听管理员的（在名册锁里、补记管理员之后查）。不是权限边界（大家共用一个账号），
    # 防的是过期的界面：在另一台电脑上被取消了管理员，这边还显示成管理员、点了移除。回调用者那一条
    caller = next((entry for entry in roster_valid(entries) if entry["id"] == caller_id), None)
    if caller is None:
        raise HelperError("no-identity", "no name chosen on this linked computer yet")
    if caller.get("manager") is not True:
        raise HelperError("not-manager", "you are no longer a manager on this linked computer")
    return caller


def entry_keys(entry):
    # 一条名册记着的公钥：(类型, 本体) 的集合；记坏了的跳过
    raw = entry.get("keys") if isinstance(entry, dict) else None
    keys = set()
    for item in raw if isinstance(raw, list) else []:
        parsed = clean_public_key(item) if isinstance(item, str) else None
        if parsed is not None:
            keys.add((parsed[0], parsed[1]))
    return keys


def members_of(entries):
    # 回给客户端的名册：带两个标记与「记没记着公钥」，按名字排序（同 people_list）。没记过管理员时按 first_manager 现算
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
    return sorted(members, key=lambda item: (name_key(item["name"]), item["id"]))


def authorized_keys_path(home):
    return os.path.join(home, ".ssh", "authorized_keys")


def read_authorized_keys(home):
    # 只读：authorized_keys 的内容（bytes）；不在是 b""，读不了 / 太大 / 不是普通文件抛 OSError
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
    # 客户端报来的本机公钥（args.keys）里、这个账号 authorized_keys 里确实有的那几把：(类型, 本体) 的集合。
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
    # 把 keys 记进这一条（已记着的在前、新的按排序追加，至多 MAX_PERSON_KEYS 把）。记进了新的回 True
    have = entry_keys(entry)
    fresh = sorted(keys - have)
    if not fresh:
        return False
    old = [item for item in entry.get("keys", []) if isinstance(item, str)] if isinstance(entry.get("keys"), list) else []
    lines = old + [key_type + " " + body for key_type, body in fresh]
    entry["keys"] = lines[:MAX_PERSON_KEYS]
    return entry_keys(entry) != have


def read_members(home, identity_id=None, keys=frozenset()):
    # 读名册（probe / whoami 用）。顺手写回两样（锁里再查一遍：别的客户端可能刚写过）：
    # 有人却没记过管理员时补一位；identity_id 在名册里、报来的 keys 里有还没记在他名下的，记上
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
    # 我（按客户端记着的 id 查）+ 名册全体（「这是我」认领用，带标记）。认领成功的人报来的公钥顺手记上；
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
    # 设上 / 去掉一个标记（manager / invite）：只改那一条的这一个标记。点的人要在名册里有名字、而且此刻是管理员
    # （require_manager：防过期的界面，不是权限边界）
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
    # 起名 / 改名：名册里没有这个 id 就新建一条，有就改名字。查重与写入在同一把锁里——
    # 两个客户端同时抢同一个空着的名字，只有一个成功，另一个拿到 name-taken。
    # 被移除过的 id 不能再起名（removed）：客户端换一个新 id 重来，重新邀请的人是一个新身份。报来的公钥同 whoami 记上
    identity_id = args.get("identityId")
    if not isinstance(identity_id, str) or PERSON_ID_RE.match(identity_id) is None:
        raise HelperError("invalid", "identityId must be 32 lowercase hex characters")
    name = clean_person_name(args.get("name"))
    if name is None:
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


# ---- 移除一个人（2026-12-24） ----
#
# 管理员在成员名单里点「移除」：在名册的锁里
# 1. 这一条从 people.json 里删掉——新老助手都不再列他、「这是我」认领不到他、他的名字空出来（老客户端也一样：
#    老助手只认 people.json）；
# 2. 他的 id 与名字记进 removed.json（{"removed": [{id, name, removedAt}]}，至多 MAX_FORMER 条，最新的在后）：
#    新助手按它给他过去的会话、副本、留言署名（read_names），name-set 拒绝这个 id 再起名。老助手不读它：老客户端上
#    他过去的会话显示成未署名，老客户端用他的旧 id 改名会把他重新加回名册——都只在混用老版本时出现；
# 3. authorized_keys 里删掉的行 = 钥匙本体等于记在他名下的某一把、且这一把没记在任何还留着的人名下（共享的钥不删）。
#    点移除的人这次报来的本机公钥（args.keys）里 authorized_keys 确实有的，先记在他自己名下（同连上时）再算——
#    点的人正在用的钥匙永远不删，哪怕之前没记过、或因为两台装机共用一份钥匙文件而记在了被移除的人名下。
#    authorized_keys 是符号链接时改它指向的那个文件，链接本身不动，备份放在那个文件旁边。
#    按 (类型, 本体) 比，不看注释；带选项前缀（command="…"、from="…"）的行照样认得出。别的行逐字节原样、顺序不变、
#    空行与注释行都留着；文件权限不变；先把原内容整份写到 authorized_keys.orbita-backup（0600，每次移除覆盖上一份），
#    再写临时文件、原子替换。钥匙那一半出了错不回滚名字：结果里照实说「他的电脑还连得上」（failed + 原话）。
# 不能移除自己（self）、不能移除最后一位管理员（last-manager）；点的人此刻不是管理员（not-manager）也不做。

MAX_FORMER = 500


def read_former(home):
    # 被移除的人：id → 名字（只用于署名；不算名册里的人）
    names = {}
    for entry in read_entries_raw(home, "removed"):
        pid = entry.get("id")
        name = clean_person_name(entry.get("name"))
        if isinstance(pid, str) and PERSON_ID_RE.match(pid) is not None and name is not None:
            names[pid] = name
    return names


def read_names(home):
    # 署名用的名字：名册里的人 + 被移除的人（名册里的优先）
    names = read_former(home)
    names.update(read_people(home))
    return names


def authorized_line_key(line):
    # authorized_keys 的一行（bytes，可带行尾）→ (类型, 本体)；空行、注释行、认不出的行回 None。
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
    # 删掉 authorized_keys 里钥匙在 doomed 里的行，回 (删了几行, 钥匙在 spared 里、留着的有几行)；读不了 / 写不进去抛 OSError。
    # 没有要删的行就不写
    # 是符号链接就改它指向的那个文件（链接本身不动，备份与临时文件都在那个文件旁边）；指向的不是普通文件就不碰
    path = os.path.realpath(authorized_keys_path(home))
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)  # 只读开就能加锁；文件本身只读（0400）也照样能整份替换
    except FileNotFoundError:
        return 0, 0
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            raise OSError("~/.ssh/authorized_keys is not a regular file")
        fcntl.flock(fd, fcntl.LOCK_EX)  # 与 authorize-key 的追加串行（它拿到锁后会核对文件还是不是这一个）
        info = os.fstat(fd)
        if info.st_size > MAX_AUTHORIZED_KEYS_BYTES:
            raise OSError("~/.ssh/authorized_keys is too large")
        content = os.pread(fd, info.st_size, 0) if info.st_size > 0 else b""
        lines = content.splitlines(True)
        kept = [line for line in lines if authorized_line_key(line) not in doomed]
        removed = len(lines) - len(kept)
        left = sum(1 for line in kept if authorized_line_key(line) in spared)
        if removed == 0:
            return 0, left
        mode = stat.S_IMODE(info.st_mode)
        backup = path + ".orbita-backup"
        write_bytes_atomic(backup, content, 0o600)
        write_bytes_atomic(path, b"".join(kept), mode)
        return removed, left
    finally:
        os.close(fd)


def write_bytes_atomic(path, data, mode):
    temp = path + ".tmp-" + str(os.getpid())
    out = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        write_all(out, data)
        os.fchmod(out, mode)
        os.fsync(out)
    except BaseException:
        os.close(out)
        try:
            os.unlink(temp)
        except OSError:
            pass
        raise
    os.close(out)
    os.replace(temp, path)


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
        # 点的人正在用的钥匙记到他自己名下（同连上时），下面算「还有人在用」时就算进去，永远不删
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
                    # 他的钥匙里有留下的人（或点移除的人自己）也在用、此刻还在 authorized_keys 里的：没删，他的电脑可能还连得上
                    keys = {"state": "shared", "count": count}
                else:
                    keys = {"state": "deleted", "count": count} if count > 0 else {"state": "none-found"}
            except OSError as error:
                keys = {"state": "failed", "detail": str(error)[:300]}
        drop_picture_file(home, person_id)
        return remaining, {"people": members_of(remaining), "keys": keys}

    return mutate_entries(home, "people", mutate)


# ---- 头像图 ----
#
# 一个人一张图：字节存在 ~/.orbita-shared/pictures/<id>（0600，原子写），名册里他那一条记 "picture": <字节 sha256 的前 16 位>。
# 写、删都在名册那把锁里，与改名同一条口径：只能改请求里那个 identityId 自己的、而且它得在名册里。
# 只收 PNG / JPEG / WebP（按文件头认）、至多 MAX_PICTURE_BYTES。list 的名册每条带上 picture，客户端看它变了才来 picture-get 取字节。
# 老版本助手不认 "picture"：它读名册时跳过这个键，改名（name-set）原样留着它；老助手的 person-remove 会留下一个没人指的文件，
# picture-get 只给名册里记着版本号的人，那种文件不会被取走，下一次有人换图时顺手删掉。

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


def decode_picture(raw):
    # 客户端传来的图（base64）：解得开、不空、不超上限、文件头认得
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
        write_bytes_atomic(os.path.join(directory, identity_id), data, 0o600)
        mine["picture"] = mark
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
    # 只读：要的那几个人里，名册记着版本号、文件在、文件过得了检查的，回字节（base64）与版本号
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


def sanitize_author(raw, people):
    # 记录里的署名只认 id，名字按名册现查；不在名册里的 = 不署名
    if not isinstance(raw, dict):
        return None
    return me_of(people, raw.get("id"))


def read_workspaces(home):
    # 服务器上的共享工作区名单（~/.orbita-shared/workspaces.json）：两个人连同一台机器看到同一份。
    # 逐条校验，坏条目跳过；文件没有 / 坏了 = 空名单
    path = os.path.join(shared_dir(home), "workspaces.json")
    try:
        with open(path, "r", encoding="utf-8") as handle:
            raw = json.load(handle)
    except (OSError, ValueError):
        return []
    entries = raw.get("workspaces") if isinstance(raw, dict) else None
    if not isinstance(entries, list):
        return []
    workspaces = []
    seen_dirs = set()
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        ws_id = clean_str(entry.get("id"), 40)
        directory = clean_str(entry.get("dir"), 512)
        name = clean_str(entry.get("name"), MAX_NAME)
        if not ws_id or not directory.startswith("/") or not name:
            continue
        if directory in seen_dirs:
            continue
        seen_dirs.add(directory)
        workspaces.append({"id": ws_id, "dir": directory, "name": name})
    return workspaces


def ledger_owner_ids(home, people):
    # 账本（~/.orbita-shared/ledger.jsonl，第二层 start/stop 追加）里每条会话第一个 start 的 by（谁开的，只认名册里有的 id）。
    # 账本大了只读尾 4MB——它只是 owners.json 的来源之一（老版本助手只记账、不登记会话的主人），不直接当署名用：
    # 每次 session_owners 看到这里有、owners.json 没有的，就补进 owners.json，此后账本再长也丢不了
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
    # owners.json 的条目 → 会话 id → 主人 id；坏条目跳过，同一会话以先登记的为准
    owners = {}
    for entry in entries:
        sid = entry.get("sessionId")
        pid = entry.get("id")
        if is_uuid(sid) and isinstance(pid, str) and PERSON_ID_RE.match(pid) is not None and sid not in owners:
            owners[sid] = pid
    return owners


def session_used(home, sid, claude_config_dir):
    # 这个会话 id 在这台机器上用过没有：有对话记录（~/.claude/projects 或客户端指定的配置目录下），或助手为它起过回合（runs/<sid>）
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
    # 会话的主人（2026-12-19）：~/.orbita-shared/owners.json = {"owners": [{"sessionId", "id", "at"}]}，只增不改、先登记的为准。
    # 列表的署名与「谁能接着聊 / 停」（require_owner）都只看这一份，界面与拒绝对不上的情况不存在。
    # 来源两处，都在 owners.lock 下写：
    # - 账本尾窗里的第一个 start（老版本助手开的会话）：看到 owners.json 还没有就补上。改版后第一次跑时第一个 start 已经出了尾窗的，
    #   补不回来，一直未署名（谁都只能看）；
    # - 新开（claim = (会话 id, 我的 id)，调用方已确认这个 id 在本机没用过）：还没有主人才记我；两个人同时新开同一个 id，锁里只有一个记上。
    # 回 会话 id → {"id", "name"}，名字按名册现查；主人不在名册里的不回（= 未署名）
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
                # 智能体交给互联电脑的（交接）：主人照旧是这个人，另记一笔 via，列表据此标「智能体交来的」。
                # 老助手读写 owners.json 时整条照抄（read_entries_raw 保留全部字段），这一笔不会丢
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
    # owners.json 里登记时带 via=agent 的会话（智能体交给互联电脑的）；读不出 / 老条目都当人开的
    found = set()
    for entry in read_entries_raw(home, "owners"):
        sid = entry.get("sessionId")
        if entry.get("via") == "agent" and is_uuid(sid):
            found.add(sid)
    return found


def require_owner(home, sid, identity_id, claim, via=None):
    # 只有开会话的人能接着聊、能停：客户端的主进程按快照先拒一次，这里是第二道。主人是别人的、没有主人的一律拒。
    # claim = 新开、且这个 id 在本机没用过：还没有主人就记我。用过却没有主人的（命令行 / 别的工具开的、改版前出了账本尾窗的）
    # 不认领——同列表里「未署名、谁都只能看」一致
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
    # 活着的 Orbita 回合：runs/<sid>/<turnId>.pid 里的进程还在。pid 文件由第二层的
    # start 写；没有 runs 目录（还没起过回合）就是 None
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
    # 用户写的原文：message.content 是字符串，或第一个 text 块。isMeta / 工具结果不算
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
                first_prompt = text[:80]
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
    # 口径（任务书）：合成的 API 错误收尾 → failed；用户行 / 工具结果 / 带 tool_use 的
    # assistant 且 2 分钟内动过 → running；其余（一轮正常说完、或回合死在中途）→ waiting。
    # waiting 超过 24 小时由主进程降成 idle（helper 不管时长策略）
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


def scan_session(path, sid, now, home, authors, dirs, agent_sids=frozenset()):
    try:
        stat = os.stat(path)
    except OSError:
        return None
    try:
        head_objs, tail_objs = read_windows(path, stat.st_size)
    except OSError:
        return None
    cwd = pick_cwd(head_objs)
    if cwd is None:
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
    # 名单在服务器上（第二层 workspace-add 写）：一次调用回这台机器的全部共享工作区 +
    # 各自的会话摘要 + 名册里的我（按客户端记着的 identityId 查，没起名是 null）。
    # 目录已经不在的工作区照样回，带 missing 标记，不悄悄吞掉
    now = time.time()
    home = os.path.expanduser("~")
    people = read_people(home)
    # 署名连被移除的人一起查（他过去的会话照样署他的名字）；「我」与名册只认还在名册里的
    names = read_names(home)
    authors = session_owners(home, names)
    agent_sids = agent_sessions(home)
    workspaces = read_workspaces(home)
    dirs = [entry["dir"] for entry in workspaces]
    by_dir = {entry["dir"]: [] for entry in workspaces}
    projects = os.path.join(home, ".claude", "projects")
    if dirs and os.path.isdir(projects):
        for project in sorted(os.listdir(projects)):
            project_dir = os.path.join(projects, project)
            if not os.path.isdir(project_dir):
                continue
            for name in sorted(os.listdir(project_dir)):
                if not name.endswith(".jsonl"):
                    continue
                sid = name[:-len(".jsonl")]
                if not is_uuid(sid):
                    continue  # 不是会话文件（Claude Code 的会话 id 恒为 UUID）
                info = scan_session(os.path.join(project_dir, name), sid, now, home, authors, dirs, agent_sids)
                if info is None:
                    continue
                bucket = by_dir[info["dir"]]
                if len(bucket) < MAX_SESSIONS_PER_WORKSPACE:
                    bucket.append(info)
    result = []
    for entry in workspaces:
        sessions = by_dir[entry["dir"]]
        sessions.sort(key=lambda item: item["lastActiveAt"], reverse=True)
        result.append(
            {
                "id": entry["id"],
                "dir": entry["dir"],
                "name": entry["name"],
                "missing": not os.path.isdir(entry["dir"]),
                "sessions": sessions,
            }
        )
    # 本机会话的只读副本（mirrors/）：只读 link.json 与 meta，按共享工作区的 id 归组；now 是互联电脑的钟（客户端据此判断主人在不在线、
    # 换算「多久前同步」）
    now_cloud = now_ms()
    mirrors = list_mirrors(home, [entry["id"] for entry in workspaces], names, now_cloud)
    for item in result:
        item["mirrors"] = mirrors.get(item["id"], [])
    # 留言跟着同一次 list 走（不另轮询）：客户端带上次的指纹（notesSig），没变只多一次 stat、回一个 unchanged；
    # 名册每次都回（很小）：留言里只有 id，名字由客户端现查，改名不必等留言文件变
    notes = list_notes(home, args.get("notesSig"), set(entry["id"] for entry in workspaces))
    marks = picture_marks(read_entries_raw(home, "people"))
    return {"workspaces": result, "me": me_of(people, args.get("identityId")), "now": now_cloud,
            "people": with_picture_marks(people_list(people), marks),
            "former": people_list(dict((pid, name) for pid, name in names.items() if pid not in people)), "notes": notes}


# ---- 以下是第二层（写路径）：名单管理 + 起 / 停 / 读回合 ----


def read_entries_raw(home, stem):
    # 写路径用的读（<stem>.json 的顶层键 <stem>）：保留全部字段，只挡掉明显不是对象的条目
    try:
        with open(os.path.join(shared_dir(home), stem + ".json"), "r", encoding="utf-8") as handle:
            raw = json.load(handle)
    except (OSError, ValueError):
        return []
    entries = raw.get(stem) if isinstance(raw, dict) else None
    if not isinstance(entries, list):
        return []
    return [entry for entry in entries if isinstance(entry, dict)]


def mutate_entries(home, stem, mutate):
    # 共享名单（workspaces.json / people.json）的读改写：文件锁 + 原子写。两个客户端同时改不互相踩；
    # 写到一半被 kill 也不留半截 JSON。mutate 抛 HelperError = 不写（with 退出时关 fd，锁随之释放）
    ensure_dir0700(shared_dir(home))
    path = os.path.join(shared_dir(home), stem + ".json")
    lockpath = os.path.join(shared_dir(home), stem + ".lock")
    with os.fdopen(os.open(lockpath, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600), "a", encoding="utf-8") as lock:
        fcntl.flock(lock.fileno(), fcntl.LOCK_EX)
        entries = read_entries_raw(home, stem)
        new_entries, result = mutate(entries)
        temp = path + ".tmp-" + str(os.getpid())
        with os.fdopen(os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w", encoding="utf-8") as handle:
            json.dump({stem: new_entries}, handle, ensure_ascii=False, indent=2)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temp, path)
        fcntl.flock(lock.fileno(), fcntl.LOCK_UN)
    return result


def cmd_workspace_add(args):
    directory = clean_str(args.get("dir"), 512)
    name = clean_str(args.get("name"), MAX_NAME)
    if not directory.startswith("/"):
        raise HelperError("invalid", "dir must be an absolute path")
    if not name:
        raise HelperError("invalid", "name must not be empty")
    real = os.path.realpath(directory)
    if not os.path.isdir(real):
        raise HelperError("missing", "directory does not exist: " + directory[:120])
    home = os.path.expanduser("~")
    created_by = require_identity(home, args)

    def mutate(entries):
        for entry in entries:
            existing = clean_str(entry.get("dir"), 512)
            if existing and os.path.realpath(existing) == real:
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


def cmd_workspace_remove(args):
    # 只删名单里的条目，绝不碰目录本身
    # 按 id，或按目录（界面只知道快照里的 host + dir；realpath 比，与登记口径一致）
    ws_id = clean_str(args.get("id"), 40)
    by_dir = clean_str(args.get("dir"), 512)
    if not ws_id and not by_dir.startswith("/"):
        raise HelperError("invalid", "id or absolute dir required")
    real_dir = os.path.realpath(by_dir) if by_dir else None

    def matches(entry):
        if ws_id:
            return clean_str(entry.get("id"), 40) == ws_id
        existing = clean_str(entry.get("dir"), 512)
        return existing == by_dir or (existing != "" and os.path.realpath(existing) == real_dir)

    def mutate(entries):
        kept = [entry for entry in entries if not matches(entry)]
        if len(kept) == len(entries):
            raise HelperError("not-found", "no such id in the registry")
        return kept, {"removed": ws_id or by_dir}

    return mutate_entries(os.path.expanduser("~"), "workspaces", mutate)


def cmd_dirs(args):
    # 给新建流程的选目录用：只列子目录名，不跟软链跳出，隐藏目录是噪音不列，条数封顶
    home = os.path.expanduser("~")
    path = clean_str(args.get("path"), 512) if args.get("path") is not None else home
    if not path.startswith("/"):
        raise HelperError("invalid", "path must be an absolute path")
    if not os.path.isdir(path):
        raise HelperError("missing", "directory does not exist: " + path[:120])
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
    return {"path": path, "dirs": names, "entries": entries, "truncated": truncated}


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
    # 任务书口径：目录必须等于某个已登记的共享工作区或在其之下（不能只验存在——
    # 不然任何路径都能被起回合）。登记的是 realpath，这里也用 realpath 比
    registered = [entry["dir"] for entry in read_workspaces(home)]
    if workspace_of(real, registered) is None:
        raise HelperError("unknown-workspace", "dir is not inside any registered workspace")
    directory = real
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
    # via=agent：这一轮是我的 Orbita 智能体交来的（交接）。别的值一律当没有
    via = "agent" if args.get("via") == "agent" else None
    # 不是我的会话不起回合（在拿锁之前：别人的会话正在跑时回 not-owner，不回 busy）。新开的在这里登记主人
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
        # 同一会话已有回合在跑：锁文件里写着正在让它干活的人
        holder = None
        try:
            with open(lock_path, "r", encoding="utf-8") as handle:
                holder = sanitize_author(json.load(handle).get("by"), read_names(home))
        except (OSError, ValueError):
            pass
        os.close(lock_fd)
        return {"started": False, "busy": holder}
    # 拿到锁：写上持有者。start 进程退出后，包装进程靠继承的 fd 继续持锁（锁跟着
    # 打开文件描述走，不走进程）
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
    }
    if via is not None:
        payload["via"] = via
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
    # 等包装进程写出 pid 文件（= claude 真的起来了）再回，最多 2 秒
    pid_path = os.path.join(runs, turn_id + ".pid")
    err_path = os.path.join(runs, turn_id + ".err")
    deadline = time.time() + 2
    while time.time() < deadline:
        if os.path.exists(pid_path) or os.path.exists(os.path.join(runs, turn_id + ".started")):
            return {"started": True, "turnId": turn_id}
        if os.path.exists(err_path):
            try:
                with open(err_path, "r", encoding="utf-8") as handle:
                    raise HelperError("start-failed", handle.read()[:200])
            except OSError:
                break
        if proc.poll() is not None:
            if os.path.exists(os.path.join(runs, turn_id + ".started")):
                return {"started": True, "turnId": turn_id}
            break
        time.sleep(0.05)
    raise HelperError("start-failed", "turn failed to start (see runs/" + sid[:8] + ".../" + turn_id + ".log")


def cmd_run(payload_path, lock_fd_text):
    # 回合包装进程：整个回合期间持有会话锁（继承来的 fd，进程退出即释放）。
    # 返回码只给日志看；结果记在账本与 ndjson 里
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
        "by": payload["by"], "cwd": payload["dir"], "title": payload["prompt"][:80],
    }
    # 智能体交来的这一轮在账本里也记一笔（老助手读账本只认它认识的键）
    if payload.get("via") == "agent":
        start_record["via"] = "agent"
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
        # --include-partial-messages：stream-json 里多出 stream_event（逐字增量），follow 拿它给界面
        # 逐字显示。只在 -p --output-format stream-json 下生效（官方文档 code.claude.com/docs/en/headless
        # 「Stream responses」一节；事件形状见 cmd_follow 上方的注释）
        argv += ["--output-format", "stream-json", "--verbose", "--include-partial-messages",
                 "--permission-mode", "bypassPermissions"]
        # 模型 / 思考档：start 校验过形状；这里再认一遍（payload 文件在 0700 目录里，只防自己写坏）。
        # 官方说明 code.claude.com/docs/en/cli-reference「CLI flags」：--model 收别名或完整型号名，
        # --effort 设这一个会话的档位
        if MODEL_RE.fullmatch(payload.get("model") or "") is not None:
            argv += ["--model", payload["model"]]
        if payload.get("effort") in EFFORTS:
            argv += ["--effort", payload["effort"]]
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
                # 「起来过」的标记：pid 文件回合一结束就删，claude 秒退（如登录失效）时 start 可能来不及
                # 看见 pid 文件就误报 start-failed；这个标记不删，start 认它
                os.close(open_private(os.path.join(runs, turn_id + ".started"), False))
                with os.fdopen(open_private(os.path.join(runs, turn_id + ".pid"), False), "w", encoding="utf-8") as handle:
                    json.dump({
                        "pid": os.getpid(), "pgid": os.getpgid(0), "claudePid": proc.pid,
                        "turnId": turn_id, "by": payload["by"], "startedAt": int(started * 1000),
                    }, handle)
                try:
                    # 提示词走 stdin（claude -p 没有位置参数时从 stdin 读），不进 ps
                    proc.communicate(input=payload["prompt"].encode("utf-8"))
                    exit_code = proc.returncode
                except BaseException:
                    proc.kill()
                    raise
        except OSError as error:
            error_message = str(error)[:200]
    try:
        os.unlink(os.path.join(runs, turn_id + ".pid"))
    except OSError:
        pass
    append_ledger(home, {
        "t": int(time.time() * 1000), "sessionId": sid, "turnId": turn_id, "kind": "turn",
        "by": payload["by"], "cwd": payload["dir"], "title": payload["prompt"][:80],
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
    try:
        os.unlink(pid_path)
    except OSError:
        pass
    append_ledger(home, {
        "t": int(time.time() * 1000), "sessionId": sid, "turnId": turn_id, "kind": "stop",
        # 停的人：就是会话的主人（require_owner 过了）；照旧按名册记 id
        "by": sanitize_author({"id": args.get("identityId")}, read_people(home)), "cwd": "", "title": "",
    })
    return {"stopped": True}


def find_session_file(home, sid, registered_dirs):
    # 按文件名（<uuid>.jsonl）在 projects 下找；可能有多份（桌面应用分叉会复制历史），
    # 优先回 cwd 落在已登记工作区里的那份；一份都没有可登记的 = None（调用方拒）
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
    # 这条会话的账本回合（kind=start，带 by / t / 提示词前 80 字），给主进程把回合对用户消息上。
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
    # 只读：回从 offset 起的完整行（不切半行）、新偏移、文件大小、活着的回合、账本回合。
    # 会话文件必须属于某个已登记的共享工作区（按记录里的 cwd 归属，与 list 同一口径）。
    # 带 mirror 的是本机会话的只读副本：走 cmd_mirror_transcript，不碰 ~/.claude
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
        # 刚发话的新会话：claude 起来了但还没写出会话文件（窗口通常几百毫秒）。
        # 账本里有它 60 秒内的 start 记录就回空记录 + 活回合，让界面直接看到「在跑」，
        # 而不是闪一下「读不出来」；超过窗口或没有账本记录才是真没有
        turns = ledger_turns(home, sid)
        latest = turns[-1] if turns else None
        if offset == 0 and latest is not None and time.time() * 1000 - latest["t"] < 60_000:
            live = live_turn(home, sid)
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
    try:
        size = os.path.getsize(path)
    except OSError:
        raise HelperError("not-found", "no output for this turn")
    if offset > size:
        offset = size
    with open(path, "rb") as handle:
        handle.seek(offset)
        data = handle.read(MAX_TAIL_READ)
    # done = 回合结束了（pid 文件没了，或里面的进程死了——被 SIGKILL 的包装进程来不及删 pid 文件）
    done = True
    try:
        with open(os.path.join(runs, turn_id + ".pid"), "r", encoding="utf-8") as handle:
            done = not pid_alive(int(json.load(handle).get("pid")))
    except (OSError, ValueError, TypeError):
        done = True
    return {"data": data.decode("utf-8", "replace"), "offset": offset + len(data), "done": done, "size": size}


# ---- follow：保持一条 ssh 连接，跟一条会话（长驻，一行一个 JSON 事件） ----
#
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
# 回合输出里的逐字事件（claude -p --output-format stream-json --verbose --include-partial-messages）：
#   {"type":"stream_event","event":{...},"parent_tool_use_id":null,"session_id","uuid"}
#   event 是 Anthropic 流式 API 的原始事件：message_start（message.id）/ content_block_start
#   （content_block.type = text | thinking | tool_use）/ content_block_delta（delta.type = text_delta 带
#   text、thinking_delta 带 thinking、input_json_delta 带 partial_json）/ content_block_stop /
#   message_delta / message_stop。出处：code.claude.com/docs/en/agent-sdk/streaming-output
#   （「StreamEvent reference」「Message flow」两节，2026-12-05 读）与 docs/en/headless 的
#   「Stream responses」。子智能体的逐字增量不转发（文档原话），parent_tool_use_id 非空的一律跳过。
#   解析是宽容的：不认识的事件、坏行一律跳过，绝不因形状不对中断跟随。
#
# 回合结束只认回合进程退出（live_turn 变成 None）：被 stop 过的会话再 --resume，一次运行会先吐一个
# num_turns=0 的空 result、再跑真正的提示词吐第二个 result，拿第一个 result 当结束是错的。
#
# 不留孤儿：ssh 没有 TTY 时远端进程收不到 SIGHUP。这里把「睡」换成 select 等 stdin——客户端断开
# （本机 kill ssh、网络断、Orbita 崩溃）sshd 关掉通道，stdin 立刻读到 EOF，当场退出；stdout 写不进去
# （EPIPE）也退出；心跳保证最迟 15 秒内会写一次。另有空闲上限（默认 30 分钟毫无变化）正常退出。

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
    # 等 timeout 秒；顺带看 stdin：读到 EOF = 客户端断了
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
    # 从 offset 读完整行，一批最多约 512KB；单行超过批量就一直读到它的换行（上限 32MB，
    # 超了当坏行跳过——不然偏移永远卡在它前面）。回 (lines, new_offset)，半行留给下次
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
    # 回合输出的完整行 → 逐字增量（同一块的连续片段并成一条，重放整轮时行数少很多）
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
    # 读回合输出的新完整行，回逐字增量列表；文件还没有（刚起）就什么都不做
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
        # 与 transcript 同一口径：会话必须属于已登记的共享工作区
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
            offset = size  # 与 transcript 同：文件只追加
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
        # 1. 会话文件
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
        # 2. 账本（谁发的话）与名册（叫什么）：文件变了才重读
        sig = follow_ledger_sig(home)
        if sig != ledger_sig:
            ledger_sig = sig
            turns = ledger_turns(home, sid)
            if turns != turns_now:
                turns_now = turns
                follow_emit({"kind": "ledger", "turns": turns})
                emitted = True
                last_change = now
        # 3. 回合：结束（进程没了或换了一轮）→ 读完剩下的输出再报结束；开始 → 从头重放它的输出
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
        # 4. 心跳 / 空闲上限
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
    # follow 不走一行 JSON 的协议：出错也是一个事件行；对端断了安静退出（不写 traceback）。
    # 带 mirror 的跟一条本机会话的只读副本（cmd_mirror_follow）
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



# ---- 本机会话的只读副本：mirrors/（2026-12-19） ----
#
# 主人把本地工作区共享到这台互联电脑上的一个共享工作区，主人的 Orbita 把那个工作区里的会话记录（逐行改写过）传上来。
# 布局与读者的规矩在客户端 src/shared/cloud-mirror.ts 的文件头，这里是写的一半：
#
#   mirrors/.trash/<linkId>-<随机>/          正在删的关联
#   mirrors/<linkId>/link.json               {linkId, cloudWorkspaceId, ownerId, client, createdAt, aliveAt, running}
#   mirrors/<linkId>/link.lock               写这个关联下的任何东西都持它（flock）；读者不拿锁
#   mirrors/<linkId>/sessions/<sid>.meta.json         提交点
#   mirrors/<linkId>/sessions/<sid>.g<generation>.jsonl   只追加；超出 meta.bytes 的部分视为未提交
#   mirrors/<linkId>/sessions/<sid>.part              换代上传的暂存
#
# 提交协议：记录先写进日志并 fsync，再原子替换 meta——替换那一刻即提交。meta 里同时记云端字节数 bytes 与主人本地的
# 续传游标 source（同一次替换落下）：一次推送在这里提交了、回执却没回到客户端，客户端重来时带着旧的 expect，拿到
# conflict 与新的 meta，从新的 source.bytes 往后算——已经上来的不会再上一遍，也不会乱序。提交前崩溃留在日志末尾的
# 半截，下一次 append 先截到 meta.bytes 再写；读者也从不读过 bytes。
#
# 一个关联只有一个写者（主人的那台 Orbita，客户端自己串行），所以锁按关联一把（link.lock），不按会话分：
# 少一批锁文件，也没有「删锁文件时另一个进程正拿着它」的竞态。助手从不解析记录内容：只做字节追加、长度与 sha256 校验。
# 写入要求名册里有这个人（require_identity，同起回合 / 登记工作区）；删副本、删关联不要求（删自己的东西不该被名册拦住），
# 但关联必须是这个 id 的（防手误碰了别人的关联——能登录这台互联电脑的人本来就能改这些文件，这不是安全边界）。

# 一次推送的数据体上限。客户端一批至多约 12 MiB（4 MiB 凑批 + 一步：≤2 MiB 的整行或单独一行；一行改写后不超过 8 MiB，
# 超了换占位行——main/remote/mirror-transform.ts），所以正常客户端永远碰不到它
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
    # 原子替换（临时文件 0600 + fsync + os.replace）：读者要么看到旧的完整 JSON，要么看到新的
    temp = path + ".tmp-" + str(os.getpid())
    with os.fdopen(os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w", encoding="utf-8") as handle:
        json.dump(obj, handle, ensure_ascii=False)
        handle.write("\n")
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(temp, path)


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


def owned_link(home, link_id, owner_id):
    directory = link_dir(home, link_id)
    link = read_json_object(os.path.join(directory, "link.json"))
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
    # 这条副本除 meta 外的全部文件（各代日志、暂存、残留的临时 meta）；keep = 留下的那一个文件名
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
    # 换代 +1；新建的副本从互联电脑钟的毫秒数起——删了又传的同一条会话不会复用旧的代号（读者据此知道不是同一份的延续）
    if meta is not None:
        return meta["generation"] + 1
    return max(1, now_ms())


def with_archived(meta, archived):
    # 归档标记（2026-12-19）：只有 true 才写，缺席 = 没归档（老客户端写的副本都缺席）。日志不动，只改 meta
    updated = dict(meta)
    updated.pop("archived", None)
    if archived:
        updated["archived"] = True
    return updated


def mirror_meta(item, generation, nbytes, changed_at, now):
    source = item["source"]
    return with_archived({
        "sessionId": item["sessionId"],
        "format": MIRROR_FORMAT,
        "title": item["title"],
        "createdAt": item["createdAt"],
        "generation": generation,
        "bytes": nbytes,
        "source": {"bytes": source["bytes"], "anchor": source["anchor"]},
        "changedAt": changed_at,
        "syncedAt": now,
    }, item["archived"])


def parse_mirror_item(raw):
    # 推送里的一条：形状不对整批拒（invalid），什么都不写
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
        fd = os.open(log, os.O_WRONLY | os.O_CREAT, 0o600)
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
        updated = with_archived(meta, item["archived"])
        updated["title"] = item["title"]
        updated["syncedAt"] = now
        write_private_json(meta_path, updated)
        return {"sessionId": sid, "ok": True, "meta": updated}
    if op == "stage":
        offset = expect["partBytes"]
        if offset > part_size:
            return conflict()
        fd = os.open(part, os.O_WRONLY | os.O_CREAT, 0o600)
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
    # 建关联（共享）：目标共享工作区必须在名单里；同一个 linkId 已在且是同一个人、同一个目标 = 幂等成功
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
        existing = read_json_object(os.path.join(directory, "link.json"))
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
    # 关联与它下面每条副本的 meta（不读日志）；targetMissing = 目标共享工作区已不在名单里
    home = os.path.expanduser("~")
    link_id = require_link_id(args)
    sweep_mirror_trash(home)
    directory = link_dir(home, link_id)
    link = read_json_object(os.path.join(directory, "link.json"))
    if link is None:
        raise HelperError("not-found", "no such link")
    sessions = []
    try:
        names = sorted(os.listdir(os.path.join(directory, "sessions")))
    except OSError:
        names = []
    for name in names:
        if not name.endswith(".meta.json"):
            continue
        sid = name[: -len(".meta.json")]
        if LOWER_UUID_RE.match(sid) is None:
            continue
        meta = read_session_meta(directory, sid)
        if meta is not None:
            sessions.append(meta)
    return {
        "link": link,
        "targetMissing": link.get("cloudWorkspaceId") not in cloud_workspace_ids(home),
        "sessions": sessions,
        "now": now_ms(),
    }


def cmd_mirror_push(args, data):
    # 一批推送：先整批校验（形状、总长、逐段 sha256），有一处不对整批拒、什么都不写；再持 link.lock 逐条落盘，
    # 最后盖 link.json 的 aliveAt 与 running。items 为空 = 心跳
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
        link = read_json_object(os.path.join(directory, "link.json"))
        if link is None:
            raise HelperError("not-found", "no such link")
        now = now_ms()
        for item, chunk in zip(items, slices):
            results.append(mirror_apply(directory, item, chunk, now))
        link["aliveAt"] = now
        link["running"] = running[:MIRROR_MAX_RUNNING]
        write_private_json(os.path.join(directory, "link.json"), link)
    return {"results": results, "now": now}


def cmd_mirror_remove(args):
    # 删几条副本：先删 meta（对读者立刻消失）再删日志与暂存；不在算成功
    home = os.path.expanduser("~")
    link_id = require_link_id(args)
    owner = require_person_id(args)
    sids = args.get("sessionIds")
    if not isinstance(sids, list) or len(sids) > MIRROR_MAX_ITEMS or any(not isinstance(s, str) or LOWER_UUID_RE.match(s) is None for s in sids):
        raise HelperError("invalid", "sessionIds must be a list of lowercase UUIDs")
    sweep_mirror_trash(home)
    try:
        directory, _link = owned_link(home, link_id, owner)
    except HelperError as error:
        if error.code == "not-found":
            return {"removed": [], "linkMissing": True}
        raise
    with LinkLock(directory):
        for sid in sids:
            try:
                os.unlink(session_path(directory, sid, ".meta.json"))
            except OSError:
                pass
            remove_session_files(directory, sid)
    return {"removed": sids, "linkMissing": False}


def cmd_mirror_unlink(args):
    # 删整个关联（停止共享）：持 link.lock 把目录整个改名进 .trash（读者立刻看不到），再递归删。不在算成功
    home = os.path.expanduser("~")
    link_id = require_link_id(args)
    owner = require_person_id(args)
    sweep_mirror_trash(home)
    directory = link_dir(home, link_id)
    if not os.path.isdir(directory):
        return {"deleted": True, "existed": False}
    link = read_json_object(os.path.join(directory, "link.json"))
    if link is not None and link.get("ownerId") != owner:
        raise HelperError("refused", "this link belongs to someone else")
    trash = os.path.join(mirrors_root(home), ".trash")
    ensure_dir0700(trash)
    doomed = os.path.join(trash, link_id + "-" + uuid.uuid4().hex[:8])
    with LinkLock(directory):
        os.replace(directory, doomed)
    shutil.rmtree(doomed, ignore_errors=True)
    return {"deleted": True, "existed": True}


# ---- 副本的读的一半：list 的 mirrors、transcript / follow 的 mirror 分支（2026-12-19） ----
#
# 读者的规矩照 src/shared/cloud-mirror.ts 的文件头：只信 meta；读那一代日志的前 meta.bytes 字节；日志打不开（ENOENT）=
# 读 meta 与打开之间换了代或删了，回去重读 meta，至多 5 次，仍不成按「暂时读不到」处理；meta 不在 = 副本不在；
# link.json 不在 = 关联不在。读者不拿锁、从不写这棵树。
#
# mirrors/ 能登录这台互联电脑的人谁都能写（没有 ACL），所以这里读到的一切都当不可信：
# - 路径只由校验过的 linkId / 小写 UUID / 整数代号拼出来，不用文件里的任何字符串拼路径；
# - 目录用 lstat 确认是真目录（不是软链），文件用 O_NOFOLLOW | O_NONBLOCK 打开、fstat 确认是普通文件——
#   软链出不了 mirrors/，FIFO / 设备文件不会把助手卡死；
# - link.json / meta 有大小上限，字段逐个校验，不对就当这条不在（列表里不出现；打开时回 unreadable）；
# - 一次 list 扫的关联数、每个共享工作区扫的 meta 数有上限；一条副本的总字节数有上限（超了不读，回 too-large）；
# - 助手从不解析日志内容，只按 meta.bytes 截、按换行切；内容由客户端当不可信数据校验（main/remote/mirror-read.ts）。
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
    # 真目录（lstat：软链不算）
    try:
        return stat.S_ISDIR(os.lstat(path).st_mode)
    except OSError:
        return False


def open_regular(path):
    # 只读打开一个普通文件：不跟软链、不在 FIFO 上卡住。回 (fd, None) 或 (None, "missing" | "bad")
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
    # link.json / meta：普通文件、不超过 MIRROR_MAX_JSON、是一个 JSON 对象。回 (obj, None) 或 (None, "missing" | "bad")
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
    # 变没变的签名（lstat：不跟软链）；不在是 None
    try:
        st = os.lstat(path)
    except OSError:
        return None
    return (st.st_ino, st.st_size, st.st_mtime_ns)


def reader_link(home, link_id):
    # 一个关联的 link.json（读者口径，同 cloud-mirror.ts 的 parseMirrorLink）。回 (link, None) 或 (None, "missing" | "bad")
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
    # 一条副本的 meta（读者用得着的字段，同 parseMirrorSessionMeta 的口径，source 不看）。回 (meta, None) 或 (None, "missing" | "bad")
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
    }, None


def mirror_format_ok(meta, accept):
    # 客户端说自己认得哪种格式（name + 最高 version）；不认得的不传内容
    if not isinstance(accept, dict):
        return True
    return meta["format"]["name"] == accept.get("name") and is_count(accept.get("version")) and meta["format"]["version"] <= accept["version"]


def list_mirrors(home, ws_ids, people, now):
    # 每个登记着的共享工作区的副本摘要（只读 link.json 与 meta，不打开日志）。回 {ws_id: [摘要…]}，各自封顶
    # MAX_SESSIONS_PER_WORKSPACE 条：没归档的在前（新→旧），归档的在后（新→旧）——封顶只会挤掉最旧的归档副本，
    # 不会因为归档的多就把没归档的挤出去。被挤掉的归档副本还在互联电脑上，只是这次不列（侧栏「已归档 · N」也不数它）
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
            continue  # .trash、临时文件、乱放的东西
        links += 1
        if links > MIRROR_MAX_LINKS_SCANNED:
            break
        link, _problem = reader_link(home, link_id)
        if link is None or link["cloudWorkspaceId"] not in out:
            continue  # 坏的关联、或目标共享工作区已不在名单里：不给人看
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
            })
    for ws_id in out:
        out[ws_id].sort(key=lambda item: (item["archived"], -item["changedAt"]))
        del out[ws_id][MAX_SESSIONS_PER_WORKSPACE:]
    return out


def require_mirror_ref(args):
    # transcript / follow 的 mirror 分支的入参：{mirror: {linkId, cloudWorkspaceId}, sessionId（小写 UUID）}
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
    # 关联与这条副本的 meta（打开前的校验）：目标共享工作区还在名单里、关联确实指向它、meta 在且像样。
    # 不在回 not-found（界面说「不再共享」），坏了回 unreadable；返回 (link, sessions_dir, meta)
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
    # 读者规矩第 1–2 步：读 meta → 打开那一代的日志；ENOENT 回去重读 meta，至多 5 次。
    # 回 (link, meta, fd)；fd 为 None = 这一阵一直在换代（暂时读不到，下次再读）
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
    # 第 3 步：从已打开的句柄读 [offset, end) 里的完整行，一批至多 batch 字节（单行超过就一直读到它的换行，至多
    # MIRROR_MAX_LINE，再长的当坏行跳过）。回 (lines, new_offset, short)；short = 文件比 meta.bytes 短（不该发生）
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
            # 疯掉的单行：跳到它的换行之后（或读到 end 为止）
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
    # transcript 的 mirror 分支：回 [offset, meta.bytes) 里的完整行（一次至多约 2 MiB）。
    # 客户端带着上次的 generation；代号变了（主人那边整份换过）从 0 读，回 reset。不认得的格式不传内容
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
            # 关联 / 副本 / 名单变了：按读者规矩重读（不在了 = not-found，跟随结束）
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
                        dirty = True  # 还有没读完的（一批放不下）：下一拍接着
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
    # 只看路径存在且可执行，绝不运行它（连 --version 也不跑：今天一次裸跑清空过一份凭据）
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
    # 只读出「有没有非空的令牌、过期时间」：令牌本身绝不出这个函数（不回传、不写日志）。
    # .credentials.json 形如 {"claudeAiOauth": {"accessToken", "refreshToken", "expiresAt"}}；
    # expiresAt 是访问令牌的到期时刻（一小时级），有刷新令牌时 claude 会自己续。三态（契约 CloudLoginState）：
    # - usable：有刷新令牌（到期时刻看不出，null），或访问令牌没到期；
    # - expired：只有访问令牌、且已过到期时刻——文件明确说过期了；
    # - unknown：没有文件 / 读不了 / 没有 claudeAiOauth / 令牌被清空 / 看不出到期。登录不一定在这个文件里：
    #   macOS 存在钥匙串，也可以是 ANTHROPIC_API_KEY、ANTHROPIC_AUTH_TOKEN、apiKeyHelper 等
    #   （code.claude.com/docs/en/iam「Credential management」「Authentication precedence」），看不出不等于没登录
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
    # Claude Code 的会话保留天数：登录目录 settings.json 里的 cleanupPeriodDays。只读。
    # 正整数 = 写明的天数；"default" = 文件或键不在（Claude Code 默认 30 天）；
    # "unknown" = 读不了 / 太大 / 不是合法 JSON / 顶层不是对象 / 值不是正整数（布尔不算整数）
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


# ---- 这台机器跑什么系统（2026-12-24，只用来显示列表行上的系统图标，不拿它分支任何行为） ----
#
# 只认看得准的：platform.system()（uname 的系统名）与 sys.platform；鸿蒙另认 /etc/os-release 的 ID（openharmony / harmonyos），
# 以及系统名本身叫 HarmonyOS / OpenHarmony / OHOS 的。都对不上就是 unknown，不猜。
# 客户端只认 linux / macos / windows / harmony / unknown 五个值，别的一律当 unknown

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
    # 「测试连接」：名册里的我与全体（带标记）、家目录、claude 在不在、可用的 Claude Code 登录目录候选。不跑 claude；
    # 只读，例外是名册上补记（read_members）：没记过管理员的补一位、我报来的公钥还没记在我名下的记上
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
    # 推荐顺序：usable → unknown → expired。同为 usable 时到期晚的在前（看不出到期 = 有刷新令牌，排最前）；
    # 同为 unknown 时 ~/.claude 在前：不设 CLAUDE_CONFIG_DIR 的 claude 就用它（钥匙串的默认条目、它 settings.json 里的
    # apiKeyHelper 都跟着它）；其余保持候选顺序（配置的 → Orca 的 profile → ~/.claude）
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
    }


# ---- 邀请同事：把同事的公钥追加到这个账号的 authorized_keys（2026-12-21） ----
#
# 客户端（renderer 与主进程）已经按 parsePublicKey 校验过、交来规范的一行；这里再按同一条校验一遍（过了 ssh 边界都当不可信）：
# 认的类型、标准 base64 且解出来的字段数与类型对得上、注释只含安全字符；带选项前缀、私钥、多行、控制字符一律拒。
# 写法：~/.ssh 不在就建（700），authorized_keys 不在就建（600）；在的不改权限。只追加、不重写不重排，flock 串行；
# 已经有这把钥（按「类型 本体」比，不管注释、不管前面的选项；# 开头的注释行不算）就什么都不写，回 added=false。
# 末尾没有换行先补一个，免得新钥接在上一把的行尾。只用默认的 ~/.ssh/authorized_keys（sshd 的 AuthorizedKeysFile 改过的不管）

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
    # 规范的一行「类型 本体[ 注释]」，单个空格隔开；不合格回 None，合格回 (类型, 本体, 原行)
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
    home = os.path.expanduser("~")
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
            fd = os.open(path, os.O_RDWR | os.O_APPEND)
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
            return {"added": False}
        prefix = b"\n" if content and not content.endswith(b"\n") else b""
        write_all(fd, prefix + (line + "\n").encode("ascii"))
        return {"added": True}
    finally:
        os.close(fd)


# ---- 这台互联电脑自己的主机密钥指纹（邀请消息里给同事核对，2026-12-21） ----
#
# 读 sshd 的主机公钥（/etc/ssh/ssh_host_*_key.pub，本来就是谁都能读的），算出与 ssh 显示的同一种 SHA256 指纹。
# 按新客户端第一次连时 OpenSSH 默认会选的顺序排：ed25519 → ecdsa（256 / 384 / 521）→ rsa。
# sshd_config 里 HostKey 指到别处的不管（读不到就是空，邀请消息里不写指纹）。只读，不经网络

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
        found[parsed[0]] = "SHA256:" + digest
    return {"keys": [{"type": key_type, "fingerprint": found[key_type]} for key_type in HOST_KEY_ORDER if key_type in found]}


# ---- 线路：同事怎么连到这台（~/.orbita-shared/route.json） ----
#
# {"route": {"kind": "direct" | "tailscale" | "relay", "address": "<同事用的 ssh 地址>",
#            "relay": {"host", "port", "account"}（只有 relay）, "setBy": "<id>", "updatedAt": ms}}。
# 单独一个文件：名册怎么改都碰不到它。只有管理员能定（require_manager，同 mark-set 的口径）。这些值会被拼进给人复制的命令，
# 读写两头都按同一份白名单收（与客户端 shared/remote-setup.ts 一致），读到不合格的当没定。
# 中转站的地址由这里拼：<这个账号的登录名>@<中转站>:<端口>——同事连中转站的那个端口，登录的还是这个账号。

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
    # 一条线路（读自磁盘）：合格的回 {"kind", "address"[, "relay"]}，其余 None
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


def cmd_route_set(args):
    # 定线路：点的人要在名册里、而且此刻是管理员。direct / tailscale 带同事用的地址；relay 带中转站三样，地址在这里拼
    home = os.path.expanduser("~")
    me = require_identity(home, args)
    raw = args.get("route")
    if not isinstance(raw, dict) or raw.get("kind") not in ROUTE_KINDS:
        raise HelperError("invalid", "route.kind must be direct, tailscale or relay")
    if raw["kind"] == "relay":
        relay = clean_relay(raw.get("relay"))
        if relay is None:
            raise HelperError("invalid", "relay needs a host, a port 1-65535 and an account name")
        user = login_name()
        if LOGIN_NAME_RE.match(user) is None:
            raise HelperError("invalid", "this account's login name cannot be written into an address")
        route = {"kind": "relay", "address": user + "@" + relay["host"] + ":" + str(relay["port"]), "relay": relay}
    else:
        if not is_ssh_address(raw.get("address")):
            raise HelperError("invalid", "address must be host, user@host or user@host:port")
        route = {"kind": raw["kind"], "address": raw["address"]}
    entries = read_entries_raw(home, "people")
    assign_manager_if_none(entries)
    require_manager(entries, me["id"])
    ensure_dir0700(shared_dir(home))
    lockpath = os.path.join(shared_dir(home), "route.lock")
    with os.fdopen(os.open(lockpath, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600), "a", encoding="utf-8") as lock:
        fcntl.flock(lock.fileno(), fcntl.LOCK_EX)
        stored = dict(route)
        stored["setBy"] = me["id"]
        stored["updatedAt"] = int(time.time() * 1000)
        path = route_path(home)
        temp = path + ".tmp-" + str(os.getpid())
        with os.fdopen(os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w", encoding="utf-8") as handle:
            json.dump({"route": stored}, handle, ensure_ascii=False, indent=2)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temp, path)
        fcntl.flock(lock.fileno(), fcntl.LOCK_UN)
    return {"route": route}


# ---- 留言（2026-12-19）：~/.orbita-shared/notes.jsonl ----
#
# 只追加、一行一条记录，在 notes.lock 下写（flock）。0600。写之前若文件末尾不是换行（上一次写到一半被 kill），
# 先补一个换行：半截行自成一行、读的时候当坏行跳过，不会把下一条粘坏。四种记录：
#   {"v":1,"kind":"note","id":<16 位十六进制>,"ws":<共享工作区 id>,"from":<身份 id>,"to":<身份 id 或 "everyone">,
#    "text":<去过首尾空白的正文>,"about":<会话 UUID 或 null>,"at":<ms>}
#   {"v":1,"kind":"state","note":<id>,"state":"open"|"done","by":<身份 id>,"at":<ms>}
#   {"v":1,"kind":"retract","note":<id>,"by":<身份 id>,"at":<ms>}
#   {"v":1,"kind":"compacted","at":<ms>}：压缩后文件的第一行，说明更早的已经丢了
# 意见：note 记录多一个可选的 "anchor":{"turn","role","text","before","after"}（锚在 about 那条会话的一段原文上）。
#   只在写给那条会话的主人、about 不为空时收；老助手读到这个字段不认得，照旧当成一条关于那条会话的普通留言。
#   读的时候锚不合格（手改过文件）只丢锚、不丢留言。
# 读（fold_notes）：只读文件最后 NOTES_READ_BYTES，坏行跳过；状态与撤回按同一条权限规矩再核一次（手写进文件的越权记录不生效），
# 撤回的整条不回；最多回最近的 NOTES_MAX_RETURNED 条（整台互联电脑）。读不全（文件更大 / 压缩过 / 超过条数）标 truncated。
# 界：追加之后文件超过 NOTES_COMPACT_BYTES 就在锁里改写成最后 NOTES_READ_BYTES（compacted 行打头，临时文件 + rename）——
# 读者本来就只读最后那一段，看到的不变。撤回只是不再显示：原文留在文件里，直到被压缩掉。
# 记录里只有身份 id，没有名字：客户端按 list 回的名册现查（改名即变、被移除的人不署名）。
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
    # 与客户端 noteTextProblem 同一条：去首尾空白后 1–2000 个码点；换行、制表符以外的控制字符（含回车）、
    # 落单的代理项、改写方向的控制符一律拒。不合格回 None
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
    return note


def fold_notes(home):
    # 回 (新 → 旧的留言列表, truncated)。文件没有 = 没人留过言
    try:
        with open(notes_path(home), "rb") as handle:
            size = os.fstat(handle.fileno()).st_size
            start = max(0, size - NOTES_READ_BYTES)
            # 从窗口前一个字节读起：它是换行，窗口恰好从行首开始，不多丢一行
            handle.seek(max(0, start - 1))
            data = handle.read(size - max(0, start - 1))
    except OSError:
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
        target = notes.get(obj.get("note")) if isinstance(obj.get("note"), str) else None
        by = obj.get("by")
        at = obj.get("at")
        if target is None or not is_person_id(by) or not is_count(at):
            continue
        if kind == "retract" and note_may(target, by, "retract"):
            del notes[target["id"]]
        elif kind == "state" and obj.get("state") in ("open", "done") and note_may(target, by, "state"):
            done = obj.get("state") == "done"
            target["state"] = obj.get("state")
            target["doneBy"] = by if done else None
            target["doneAt"] = at if done else None
    items = sorted(notes.values(), key=lambda item: item["at"], reverse=True)
    if len(items) > NOTES_MAX_RETURNED:
        items = items[:NOTES_MAX_RETURNED]
        truncated = True
    return items, truncated


def list_notes(home, known_sig, ws_ids):
    # list 的留言部分：指纹没变回 unchanged（客户端沿用上一份），变了回这些共享工作区的全部留言
    sig = notes_sig(home)
    if known_sig == sig:
        return {"sig": sig, "unchanged": True}
    items, truncated = fold_notes(home)
    return {"sig": sig, "items": [item for item in items if item["ws"] in ws_ids], "truncated": truncated}


def compact_notes(home):
    # 在 notes.lock 里调：改写成最后 NOTES_READ_BYTES 的整行（compacted 行打头），读者看到的不变
    path = notes_path(home)
    with open(path, "rb") as handle:
        size = os.fstat(handle.fileno()).st_size
        handle.seek(max(0, size - NOTES_READ_BYTES - 1))
        data = handle.read()
    cut = data.find(b"\n")
    keep = data[cut + 1:] if cut >= 0 else b""
    header = (json.dumps({"v": 1, "kind": "compacted", "at": now_ms()}) + "\n").encode("utf-8")
    temp = path + ".tmp-" + str(os.getpid())
    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        write_all(fd, header + keep)
        os.fsync(fd)
    finally:
        os.close(fd)
    os.replace(temp, path)


def append_note_record(home, build):
    # build(当前折叠结果 id → 留言) → 要追加的记录（None = 不用写）；在锁里调，权限按锁里那一刻的折叠结果判——
    # 两个人同时撤回 / 标记，后到的看得见先到的。整行一次 write（锁里，不会与别的客户端交错）+ fsync
    ensure_dir0700(shared_dir(home))
    path = notes_path(home)
    lockpath = os.path.join(shared_dir(home), "notes.lock")
    with os.fdopen(os.open(lockpath, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600), "a", encoding="utf-8") as lock:
        fcntl.flock(lock.fileno(), fcntl.LOCK_EX)
        items, _ = fold_notes(home)
        record = build({item["id"]: item for item in items})
        if record is not None:
            line = (json.dumps(record, ensure_ascii=False) + "\n").encode("utf-8")
            fd = open_private(path, True)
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
        fcntl.flock(lock.fileno(), fcntl.LOCK_UN)
    return record


def require_note_id(args):
    nid = args.get("noteId")
    if not isinstance(nid, str) or NOTE_ID_RE.match(nid) is None:
        raise HelperError("invalid", "noteId must be 16 lowercase hex characters")
    return nid


def cmd_note_post(args):
    # 作者是调用方的身份（名册里没有 = 没起名，不能留言）；收件人得在名册里、不是自己；工作区得在名单里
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
    anchor = None
    if args.get("anchor") is not None:
        anchor = clean_note_anchor(args.get("anchor"))
        if anchor is None:
            raise HelperError("invalid", "anchor must be {turn, role, text, before, after} within the limits")
        if about is None or to == "everyone":
            raise HelperError("invalid", "a comment must be about a session and addressed to one person")
        # 主人以 owners.json 为准（同 require_owner），不信客户端快照
        owner = session_owners(home, people).get(about)
        if owner is None or owner["id"] != to:
            raise HelperError("unaddressable", "a comment must be addressed to the person who started the session")

    def build(_notes):
        record = {"v": 1, "kind": "note", "id": uuid.uuid4().hex[:16], "ws": ws, "from": me, "to": to, "text": text, "about": about, "at": now_ms()}
        if anchor is not None:
            record["anchor"] = anchor
        return record

    record = append_note_record(home, build)
    return {"id": record["id"], "at": record["at"]}


def change_note(args, action, record_of):
    # 标记 / 撤回共用：留言得在（折叠窗口里、没被撤回），调用方得有权（note_may）。refusal：not-found / not-allowed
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
    # 已经是这个状态：不追加（幂等），也不算错
    return change_note(args, "state", lambda note, me: None if note["state"] == state else {"v": 1, "kind": "state", "note": note["id"], "state": state, "by": me, "at": now_ms()})


def cmd_note_retract(args):
    return change_note(args, "retract", lambda note, me: {"v": 1, "kind": "retract", "note": note["id"], "by": me, "at": now_ms()})


def main():
    if len(sys.argv) >= 2 and sys.argv[1] == "--run":
        # 回合包装进程（start 派生的脱离终端的子进程）：不进 JSON 协议，退出码即结果
        if len(sys.argv) != 4:
            sys.exit(2)
        sys.exit(cmd_run(sys.argv[2], sys.argv[3]))
    if sys.argv[1:] != ["--stdin"]:
        # 请求只认 stdin：命令行对同机所有账号可见（ps），请求里有人写的字（提示词、留言、名字）
        emit_fail("bad-invocation", "expected --stdin; the request comes on stdin, never on the command line")
    harden_permissions(os.path.expanduser("~"))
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
        run_follow(args)  # 长驻、按事件行输出，自己 os._exit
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
        "workspace-remove": cmd_workspace_remove,
        "dirs": cmd_dirs,
        "probe": cmd_probe,
        "start": cmd_start,
        "stop": cmd_stop,
        "tail": cmd_tail,
        "transcript": cmd_transcript,
        "mirror-link": cmd_mirror_link,
        "mirror-state": cmd_mirror_state,
        "mirror-remove": cmd_mirror_remove,
        "mirror-unlink": cmd_mirror_unlink,
        "note-post": cmd_note_post,
        "note-mark": cmd_note_mark,
        "note-retract": cmd_note_retract,
        "authorize-key": cmd_authorize_key,
        "host-keys": cmd_host_keys,
        "route-set": cmd_route_set,
    }
    if cmd == "mirror-push":
        # 数据体是 stdin 里请求那一行之后的全部字节；超上限整批拒
        data = sys.stdin.buffer.read(MIRROR_MAX_STDIN + 1)
        if len(data) > MIRROR_MAX_STDIN:
            emit_fail("invalid", "stdin over " + str(MIRROR_MAX_STDIN) + " bytes")
        commands["mirror-push"] = lambda push_args: cmd_mirror_push(push_args, data)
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
