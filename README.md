# Claude Codex Cockpit

A small window that stays on top of your other windows and shows what Claude
Code and Codex are up to: how much of your usage limits you've spent, what
each session is doing, and a way to approve or deny tool requests without
switching to the terminal. It can put the same things on a Stream Deck.

<p>
  <img src="docs/screenshots/panel.png" width="360" alt="The window: usage bars for Claude and Codex, and two sessions, one working and one waiting for you">
  <img src="docs/screenshots/approval.png" width="360" alt="A permission request from Claude Code, with Approve and Deny buttons">
</p>

I made it to sit on a second monitor while I work in VS Code's terminal. It
runs on Windows and macOS. Everything stays on your computer except the short
summaries of your sessions, which Claude Haiku writes through your own Claude
Code (see **Orchestrator** below).

## What it shows

**Usage.** Your 5-hour and weekly limits for Claude Code (Pro and Max plans)
and for Codex. The color follows your pace, not just the number: 60% of the
week used on day 6 is fine, 40% on day 1 is not. The thin line on each bar
marks how much of the window has passed. If you're on track to run out before
it resets, a small note tells you roughly when.

**Sessions.** One row per project folder, with each open session and its last
few messages. A symbol shows where it stands:

| | |
| --- | --- |
| `●` working | `✓` your turn |
| `!` needs approval | `?` needs your input |
| `■` interrupted | `○` quiet for a while |

**Approvals.** When Claude Code or Codex asks for permission, the request
opens in that session's row, showing the exact command, and you get
**Approve** and **Deny** buttons. The window pulses so you notice it from
across the desk. **Always** approves and stops asking. For Claude Code, that
saves the rule its own "don't ask again" would save. For a Codex command, the
cockpit remembers the exact command in that folder.

**Orchestrator.** Claude Haiku reads what each open session last said and
sums it up at the top of the window: one line on everything that doesn't need
you, **Needs you** (up to three things only you can do, such as a question a
session asked you), **Put together** (up to three things that only show when
the sessions are read side by side, such as two sessions doing the same job)
and a short line under each session. It runs `claude -p` on your own Claude
Code sign-in, with no tools, settings or MCP servers, so it can only write
text back. It runs only while the window is open or Session keys are on a
Stream Deck, once the sessions settle, at most once a minute. The refresh
button at the top runs it at once.

The box at the bottom, **Tell every window something**, sends your words
unchanged to every open Claude Code session. Codex sessions don't get it.

Each run counts toward your Claude usage like any other Claude Code request.
To turn the summaries and the box off, put `"orchestrator": { "enabled": false }`
in `~/.claude-codex-cockpit/config.json`.

**Stream Deck.** Laid out for a Stream Deck Mini, in two profiles:

- **Six keys:** the Claude and Codex usage bars, the request that's waiting,
  and **Allow**, **Always** and **Deny** for it.
- **Top row only:** the usage bars and the waiting request, with the bottom
  row free for your own keys. The usage key of the tool whose request is next
  glows yellow, and pressing it allows that request once. Requests are taken
  one at a time, oldest first.

Two more keys are on no profile, for you to drag onto free ones. Both follow
the session you last typed into, Claude Code or Codex:

- **Evidence folder** shows the `evidence` folder that session's tools last
  touched, or the one named after a ticket you typed (`/func PROJ-480`) or in
  the session's name, with its screenshot count. Press it to open the folder
  with the newest screenshot selected; hold it to open that screenshot.
- **Bug report** opens every bug report of that session's latest output in a
  new Sublime Text window (VS Code when Sublime isn't installed): the
  `BUG-*.md` files of the last turn that wrote one or whose reply named one, in
  the order the reply lists them, so a report written a turn earlier and
  summed up in the last reply comes too. Reports a tool only read, or that you
  typed, don't count. With no such turn, it opens the report the session named
  last, or the newest beside its evidence folder. Hold it to show the first
  file in Explorer.
- **Copy for Jira** checks that report against the rules its Jira ticket
  follows: numbered steps starting with the log-in line, no full stop ending
  a sentence, no em dash or Markdown, a title of 70 characters at most. It
  shows *ready*, or what to fix. Press it to copy the Steps to reproduce,
  Actual result and Expected result exactly as the ticket reads them; hold it
  to copy the title. A report that breaks a rule copies nothing.

When that session's latest output is test cases rather than a bug report (it
wrote `TC<n>_*.csv` files, or named its `Create-Jira-Tests-<STORY>.cmd`, after
the last `BUG-*.md`), all three keys switch to them:

- **Evidence folder** shows the case folder and its case count, and opens it.
- **Bug report** opens every case file at once in a new Sublime Text window
  (VS Code when Sublime isn't installed), ready to copy from:
  `XRAY-IMPORT.md` first, for the titles and descriptions the CSVs don't hold,
  then `TC1`, `TC2` ... in number order.
- **Copy for Jira** runs `Create-Jira-Tests-<STORY>.cmd` in its own window
  (hold: show the file). The cmd checks Jira read-only first and creates
  nothing until you type `CREATE` and the count; run again, it creates only
  the cases still missing. Once jira-bulk has proved every case is in Jira,
  the key turns to **JIRA** and a press opens their Tests in a new Chrome
  window, TC1's first, to sit beside the files. Proof is the tool's own
  record, in the folder the cmd names: a Test it created and read back
  (`VerifiedCreatedAndLinked` in an execution journal) or one its last dry run
  found already linked to the story (`AlreadyLinked`). Until then the key
  shows how many of the cases are in Jira.

**Session** keys show your open sessions, one per key: the ticket key in the
session's name (or the name itself), where it stands in a few words, and its
status with how long it has been in it. A session waiting on you is framed.
Put it on as many keys as you like. They fill left to right, top to bottom,
in the panel's order (waiting on you, then working, then the rest), and a
session keeps its key while it stays among the first ones. The few words come
from the orchestrator's summaries (see above), which also run while a session
key is on screen with the window closed. Without them
a key shows what the session waits for, or its last words. A press does
nothing.

Reading cases, as a `/func` run does, doesn't switch them.

## Install

Download the latest version from the
[Releases page](https://github.com/paulwagnero/claude-codex-cockpit/releases):

- **Windows:** `Claude-Codex-Cockpit-Setup-<version>.exe`, or the `.zip` if
  you'd rather not install.
- **macOS:** `Claude-Codex-Cockpit-<version>-mac-universal.dmg`. It works on
  both Apple Silicon and Intel.

The builds aren't code-signed yet, so the first launch needs one extra click:

- **Windows:** you'll see "Windows protected your PC". Click **More info**,
  then **Run anyway**. If Smart App Control is turned on, Windows may refuse
  unsigned apps altogether; running from source works instead.
- **macOS:** open **System Settings → Privacy & Security** and click
  **Open Anyway**.

To run it from source instead, you need Node.js 20 or newer:

```
git clone https://github.com/paulwagnero/claude-codex-cockpit
cd claude-codex-cockpit
npm install
npm start
```

## Set it up

Click the **gear** at the top of the window and press **connect** next to
Claude Code and Codex. The first time you open the app, this screen shows up
on its own.

Here's what connecting does, so there are no surprises:

- It adds a status line and a permission hook to `~/.claude/settings.json`,
  and a permission hook to `~/.codex/hooks.json`.
- It leaves everything else in those files alone, and saves a backup copy
  next to each file before changing it.
- If you already have your own status line, it keeps showing.
- **disconnect** takes it all back out.

Codex asks you to confirm new hooks: start `codex`, type `/hooks`, and trust
the Claude Codex Cockpit entry. Codex usage itself needs no setup.

**Stream Deck:** press **connect** next to Stream Deck, then quit Stream Deck
from its tray icon and start it again. A Stream Deck Mini switches to the
cockpit keys once; Stream Deck asks you first. After that the keys work
whenever Stream Deck runs, with or without the window open: if the app isn't
running, the plugin starts the cockpit in the background.

To use the top-row layout instead, pick **Claude Codex Cockpit (top row)** in
Stream Deck's profile list. If it isn't there, open
`profiles/Cockpit Mini Top Row.streamDeckProfile` in the plugin folder
(`streamdeck/` in the app) and Stream Deck imports it. On another model, drag
the cockpit's actions onto keys yourself:

| Six keys | | |
| --- | --- | --- |
| Claude usage | Codex usage | Waiting request |
| Allow once | Allow always | Deny |

| Top row | | |
| --- | --- | --- |
| Claude usage, press to allow | Codex usage, press to allow | Waiting request |
| *yours* | *yours* | *yours* |

## Good to know

- **Nothing gets approved without your click,** or a rule you saved with
  **Always**. If you don't answer, or nothing is showing the request (no
  window open and no cockpit keys in view on a Stream Deck), Claude Code and
  Codex simply ask you in the terminal as usual.
- **The two tools wait differently.** Claude Code keeps its own prompt open
  in the terminal while the app waits, so you can answer in either place.
  Codex waits for the app first, for up to 60 seconds, before it shows its
  prompt. Click **answer in terminal** to skip the wait.
- **Claude's numbers** only exist on Pro and Max plans, and they update each
  time Claude Code gets a response.
- **The "out in …" note is an estimate** based on your recent pace, not a
  promise.
- **It stays local, apart from the summaries.** The app only listens on
  127.0.0.1 and makes no network requests of its own. It reads files that
  Claude Code and Codex already write. For the summaries, what your sessions
  last said goes to Claude Haiku through your own Claude Code, the same way
  your sessions themselves talk to Claude.
- **The summaries can be wrong.** A small model writes them, so when one
  disagrees with a session's own row, trust the row.

## If something's off

- **No Claude numbers?** Check that it's connected (gear icon), then send one
  message in Claude Code.
- **No Codex approvals?** Make sure you trusted the hook with `/hooks` in
  Codex.
- **Stream Deck keys say "cockpit off"?** The plugin couldn't start the
  cockpit; `~/.claude-codex-cockpit/server.log` says why. Keys showing only
  their pictures mean Stream Deck hasn't loaded the plugin: restart Stream
  Deck. The plugin's log is `~/.claude-codex-cockpit/streamdeck.log`.
- **Anything else?** The log is at `~/.claude-codex-cockpit/server.log`.

More detail, such as how approvals behave in each tool, the safety rules,
settings and how to build it, is in [docs/details.md](docs/details.md). How
each tool's behavior was checked is in
[docs/verified-behavior.md](docs/verified-behavior.md).

## License

MIT. This is a personal project, not affiliated with Anthropic or OpenAI.
