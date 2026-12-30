---
name: interconnect
description: How to act on the user's linked computers (互联电脑) with linked_computers, linked_run, linked_read_file and linked_write_file, and when to hand work over with handoff_to_cloud instead. Read it BEFORE the first linked_* call in a conversation. Use when the user asks you to check, fix, install or look at something on a linked computer, a team server or a GPU box they set up in Settings › Interconnect (互联 / 那台电脑上 / 服务器上 / 装一下 / 看看日志), or when a card says a link is not in place. Not for this computer (use bash) and not for reading sessions (read_task / read_others).
---

# Interconnect — acting on a linked computer

Orbita already holds everything needed to reach the user's linked computers: which ones, the team account on each, the line that works, the key. The four tools use exactly that connection. Nothing to configure, and never ask for an ssh address or a key.

## Pick the right tool

| Need | Tool |
| --- | --- |
| Which computers, their team, system, line, and which of the five links is not in place | `linked_computers` |
| A short direct action: check a version, look at a log, install a tool into the account's home, move a file | `linked_run` |
| Read a text file | `linked_read_file` |
| Write a whole text file (config, script) — no shell quoting | `linked_write_file` |
| Long unattended work: training, big test suites, data jobs | `handoff_to_cloud` |
| A session there (the user's own or a teammate's) | `read_task` / `read_others` |

Start with `linked_computers` when you don't know the name yet. When two computers share a name, add `team`.

## How `linked_run` behaves

- Runs as the team account with `/bin/sh -c`, in its home folder unless `cwd` names a shared workspace or a path.
- No terminal and no input: stdin is empty, so anything that prompts gets end-of-file and ends. Never try to drive an interactive program (a login, an editor, `passwd`, a REPL).
- Stopped at the timeout (default 60 s, at most 600 s) together with everything it started; background processes it leaves behind are stopped when it exits. Unattended work goes to `handoff_to_cloud`.
- To leave a small service running on purpose, start it detached in its own session: `setsid cmd >log 2>&1 </dev/null &` on Linux (plain `nohup … &` stays in the command's group and is stopped with it), a tmux session, or a user service (`systemd --user`, launchd on macOS). Then tell the user what is running, where its log is, and how to stop it.
- Output comes back capped: head and tail kept, the cut marked. Narrow it yourself (`| tail -50`, `grep`) rather than printing megabytes.

## The team account has no sudo

It never gets a password, from you or from the user. When a fix needs sudo, a password or an interactive login:

1. Do not try.
2. Say what is needed and why, in one sentence.
3. Give the exact command, and tell the user to run it in Orbita's terminal (the 「在终端里…」 buttons on the computer's card in Settings › Interconnect open one, already connected).

## Claude Code missing for the team account

You may install it into the account's home with `linked_run`:

```
{ orbita_t=$(mktemp /tmp/orbita-install.XXXXXX) && curl -fsSL https://claude.ai/install.sh -o $orbita_t && bash $orbita_t; orbita_s=$?; [ -z $orbita_t ] || rm -f $orbita_t; [ $orbita_s -eq 0 ]; }
```

It downloads the installer to a temporary file first so a failed download fails the command. That needs no sudo and lands in `~/.local/bin/claude`. Do **not** start `claude` or its login through `linked_run` — signing in needs a browser click only the user can do. Then tell the user to press 「在终端里装 Claude Code」 on the card (it opens claude in a terminal) or to run `claude` in Orbita's terminal and type `/login`. To check whether it is installed, look at the file (`ls -l ~/.local/bin/claude`) rather than running `claude`.

## What these tools do not touch

`~/.orbita-shared` (Orbita's own records: the team file, session ledgers, runner files), Claude Code's session records (`~/.claude*/projects`) and `~/.ssh` are refused for reading and writing, and commands that name them are refused. Teammates' sessions stay read-only; read them with `read_task` / `read_others`. Writes go only inside the account's home folder or a shared workspace.

## Report what you did

Say which computer, what you ran or changed, and what came out — the user sees each call as a row they can open, but your reply is where it makes sense.
